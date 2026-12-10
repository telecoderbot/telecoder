/**
 * /loop, /loops: a prompt run again and again in this chat, as Claude Code's
 * own /loop runs one in the terminal.
 *
 * Claude Code's /loop schedules with CronCreate and ScheduleWakeup, which fire
 * inside the `claude` process; the bot blocks both, since a fire there dies
 * with the idle reaper or a restart and isn't relayed as a turn of the chat.
 * So /loop is the bot's, on its own scheduler (which the agent's
 * telecoder_loop tool shares), and takes Claude Code's input:
 *
 *   /loop 5m <prompt>              interval first (Claude Code's rule 1)
 *   /loop <prompt> every 20m       a trailing every clause (rule 2)
 *
 * and, like it, runs the prompt once at once rather than waiting out the
 * first interval. On top of those it takes times of day and raw cron
 * (`/loop daily 9am …`), which run only when due.
 *
 * Claude Code's rule 3, a /loop without an interval, is Claude Code's own:
 * Claude runs the prompt and picks when to run it again with ScheduleWakeup.
 * That goes to Claude Code as typed. The wake-up fires inside claude, and
 * the monitor relay brings the turn it starts to the chat (watchForWakeup).
 */
import type { Context } from 'grammy';
import { Cron } from 'croner';
import { sessionManager } from '../../claude/session-manager.js';
import { scheduler, HARD_LIMITS, type ScheduleSpec, type Schedule } from '../../claude/scheduler.js';
import { getSessionKeyFromCtx } from '../../utils/session-key.js';
import { EntityText, joinMessages, type EntityMessage } from '../../telegram/entities.js';
import { replyFormatted, editCallbackMessage } from '../../telegram/send.js';
import { deliverToClaudeCode } from './message.handler.js';

/** Text with `inline code` spans and nothing else — the parser errors below are written that way. */
function withCode(text: string): EntityMessage {
  const b = new EntityText();
  text.split(/(`[^`]+`)/).forEach((part, i) => (i % 2 === 1 ? b.code(part.slice(1, -1)) : b.add(part)));
  return b.build();
}

const EXAMPLES = [
  '/loop 5m check the dev server',
  '/loop summarize the git log every 1h',
  '/loop daily 9am give me my morning standup',
  '/loop weekdays 14:00 ping team about standups',
  '/loop mon,wed,fri 10:30 review open PRs',
];

const USAGE: EntityMessage = (() => {
  const b = new EntityText().bold('Usage:').add(' ').code('/loop <interval> <prompt>').newline(2);
  b.bold('Examples:').newline();
  for (const example of EXAMPLES) b.code(example).newline();
  b.code('/loop 0 9 * * * morning summary').add(' (raw cron)').newline(2);
  b.add('An interval runs the prompt once now, then every interval; a time of day waits for it.').newline(2);
  b.code('/loop <prompt>').add(' with no interval is Claude Code\'s own: Claude runs it and picks when to run it again.').newline(2);
  b.bold('Options').add(' (append at the end):').newline();
  b.code('--max-runs N').add(' cap total runs (default 50, max 500)').newline();
  b.code('--label "..."').add(' short title shown in the run header').newline(2);
  b.add(`Hard limits: max ${HARD_LIMITS.MAX_PER_SESSION} active loops per chat, `
    + `${HARD_LIMITS.MIN_INTERVAL_MS / 1000}s minimum interval, `
    + `${HARD_LIMITS.DEFAULT_MAX_RUNS} runs by default.`);
  return b.build();
})();

type ParsedWhen =
  | { kind: 'interval'; intervalMs: number; humanDescription: string }
  | { kind: 'cron'; cronExpr: string; humanDescription: string };

const INTERVAL_UNITS: Record<string, number> = {
  s: 1000,
  sec: 1000,
  m: 60_000,
  min: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  d: 86_400_000,
};

const DAY_OF_WEEK: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

function parseTimeOfDay(raw: string): { hour: number; minute: number } | null {
  // `9am`, `9:30am`, `14:00`, `9pm`, `12:30`
  const ampmMatch = raw.match(/^(\d{1,2})(?::(\d{2}))?(am|pm)$/i);
  if (ampmMatch) {
    let hour = parseInt(ampmMatch[1], 10);
    const minute = ampmMatch[2] ? parseInt(ampmMatch[2], 10) : 0;
    const ampm = ampmMatch[3].toLowerCase();
    if (hour < 1 || hour > 12 || minute < 0 || minute > 59) return null;
    if (ampm === 'pm' && hour !== 12) hour += 12;
    if (ampm === 'am' && hour === 12) hour = 0;
    return { hour, minute };
  }
  const hhmmMatch = raw.match(/^(\d{1,2}):(\d{2})$/);
  if (hhmmMatch) {
    const hour = parseInt(hhmmMatch[1], 10);
    const minute = parseInt(hhmmMatch[2], 10);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return { hour, minute };
  }
  return null;
}

/**
 * Pull `--max-runs N` and `--label "..."` out of the prompt. Mutates the
 * returned `prompt` to drop the consumed flag pairs. Quoting on `--label`
 * is required when the value spans multiple words.
 */
function extractOptions(prompt: string): { prompt: string; maxRuns?: number; label?: string } {
  let working = prompt;
  let maxRuns: number | undefined;
  let label: string | undefined;

  const maxRunsMatch = working.match(/(?:^|\s)--max-runs\s+(\d+)\b/);
  if (maxRunsMatch) {
    maxRuns = parseInt(maxRunsMatch[1], 10);
    working = (working.slice(0, maxRunsMatch.index ?? 0) + working.slice((maxRunsMatch.index ?? 0) + maxRunsMatch[0].length)).trim();
  }

  const labelMatch = working.match(/(?:^|\s)--label\s+(?:"([^"]+)"|(\S+))/);
  if (labelMatch) {
    label = labelMatch[1] ?? labelMatch[2];
    working = (working.slice(0, labelMatch.index ?? 0) + working.slice((labelMatch.index ?? 0) + labelMatch[0].length)).trim();
  }

  return { prompt: working, maxRuns, label };
}

/**
 * Parse a schedule at the start of /loop's input. Tries
 * (in order): raw 5-field cron, `every <N><unit>`, day-keyword + time-of-day,
 * a bare `<N><unit>`.
 * Returns the consumed token count so the caller can slice the prompt off.
 */
function parseWhen(tokens: string[]): { parsed: ParsedWhen; consumed: number } | { error: string } {
  if (tokens.length === 0) return { error: 'Missing schedule specification.' };

  // Raw 5-field cron: m h dom mon dow
  if (tokens.length >= 5) {
    const candidate = tokens.slice(0, 5).join(' ');
    const looksLikeCron = /^[\d\*\-,\/\?]+(\s+[\d\*\-,\/\?A-Za-z]+){4}$/.test(candidate);
    if (looksLikeCron) {
      try {
        const job = new Cron(candidate);
        const next = job.nextRun();
        job.stop();
        if (next) {
          return {
            parsed: { kind: 'cron', cronExpr: candidate, humanDescription: candidate },
            consumed: 5,
          };
        }
      } catch { /* fall through to NL parsing */ }
    }
  }

  const first = tokens[0].toLowerCase();
  const second = tokens[1]?.toLowerCase();

  if (first === 'every') {
    if (!second) return { error: 'Missing interval after `every`.' };
    const intervalMatch = second.match(/^(\d+)([a-z]+)$/);
    if (!intervalMatch) return { error: `Unrecognized interval \`${second}\`. Try \`every 5m\`, \`every 1h\`.` };
    const amount = parseInt(intervalMatch[1], 10);
    const unitKey = intervalMatch[2];
    const unitMs = INTERVAL_UNITS[unitKey];
    if (!unitMs) return { error: `Unknown unit \`${unitKey}\`. Use s/m/h/d.` };
    const intervalMs = amount * unitMs;
    if (intervalMs < HARD_LIMITS.MIN_INTERVAL_MS) {
      return { error: `Interval must be at least ${HARD_LIMITS.MIN_INTERVAL_MS / 1000}s.` };
    }
    return {
      parsed: { kind: 'interval', intervalMs, humanDescription: `every ${amount}${unitKey}` },
      consumed: 2,
    };
  }

  // Day-of-week keywords / lists → cron with time-of-day
  let dowField: string | null = null;
  let dowLabel = first;
  if (first === 'daily') dowField = '*';
  else if (first === 'weekdays') { dowField = '1-5'; dowLabel = 'weekdays'; }
  else if (first === 'weekends') { dowField = '0,6'; dowLabel = 'weekends'; }
  else {
    // Comma-separated list of day names like `mon,wed,fri`
    const parts = first.split(',').map((p) => p.trim());
    if (parts.length > 0 && parts.every((p) => p in DAY_OF_WEEK)) {
      dowField = parts.map((p) => String(DAY_OF_WEEK[p])).join(',');
      dowLabel = parts.join(',');
    }
  }

  if (dowField !== null) {
    if (!second) return { error: 'Missing time of day. Try `daily 9am`, `weekdays 14:00`.' };
    const time = parseTimeOfDay(second);
    if (!time) return { error: `Unrecognized time \`${second}\`. Try \`9am\`, \`14:00\`, \`9:30pm\`.` };
    const cronExpr = `${time.minute} ${time.hour} * * ${dowField}`;
    return {
      parsed: {
        kind: 'cron',
        cronExpr,
        humanDescription: `${dowLabel} at ${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`,
      },
      consumed: 2,
    };
  }

  // Claude Code's own leading interval: `/loop 5m <prompt>`.
  const bare = parseInterval(first);
  if (bare) {
    if ('error' in bare) return bare;
    return { parsed: bare.parsed, consumed: 1 };
  }

  return { error: `Couldn't parse schedule. Type \`/loop\` with no args to see examples.` };
}

/** `5m`, `2h`, `30s`, `1d` as an interval, or null when the token isn't one. */
function parseInterval(token: string): { parsed: ParsedWhen } | { error: string } | null {
  const match = token.toLowerCase().match(/^(\d+)([smhd])$/);
  if (!match) return null;
  return intervalOf(parseInt(match[1], 10), match[2]);
}

function intervalOf(amount: number, unitKey: string): { parsed: ParsedWhen } | { error: string } {
  const unitMs = INTERVAL_UNITS[unitKey];
  if (!unitMs) return { error: `Unknown unit \`${unitKey}\`. Use s/m/h/d.` };
  const intervalMs = amount * unitMs;
  if (intervalMs < HARD_LIMITS.MIN_INTERVAL_MS) {
    return { error: `Interval must be at least ${HARD_LIMITS.MIN_INTERVAL_MS / 1000}s.` };
  }
  return { parsed: { kind: 'interval', intervalMs, humanDescription: `every ${amount}${unitKey}` } };
}

/** Unit words a trailing every clause may spell out, as Claude Code's /loop reads them. */
const UNIT_WORDS: Record<string, string> = {
  s: 's', sec: 's', secs: 's', second: 's', seconds: 's',
  m: 'm', min: 'm', mins: 'm', minute: 'm', minutes: 'm',
  h: 'h', hr: 'h', hrs: 'h', hour: 'h', hours: 'h',
  d: 'd', day: 'd', days: 'd',
};

/**
 * Claude Code's rule 2: a prompt ending in `every 20m` or `every 5 minutes`.
 * Only a time follows the every; "check every PR" is a prompt with no interval.
 */
export function parseTrailingEvery(input: string): { parsed: ParsedWhen; prompt: string } | { error: string } | null {
  const match = input.match(/^(.*?)\s*\bevery\s+(\d+)\s*([a-z]+)\s*$/i);
  if (!match) return null;
  const unit = UNIT_WORDS[match[3].toLowerCase()];
  if (!unit) return null;
  const interval = intervalOf(parseInt(match[2], 10), unit);
  if ('error' in interval) return interval;
  return { parsed: interval.parsed, prompt: match[1].trim() };
}

/**
 * What /loop's input asks for: when, the prompt, and whether it runs at once,
 * which an interval does (as in Claude Code) and a time of day doesn't.
 */
export function parseLoop(input: string):
  | { parsed: ParsedWhen; prompt: string; runNow: boolean }
  | { error: string }
  | { noInterval: true } {
  // Split off `--` first if present: everything before it is the schedule.
  const sepIdx = input.indexOf(' -- ');
  const tokens = (sepIdx >= 0 ? input.slice(0, sepIdx) : input).split(/\s+/).filter(Boolean);
  const leading = parseWhen(tokens);
  if (!('error' in leading)) {
    const prompt = sepIdx >= 0 ? input.slice(sepIdx + 4).trim() : tokens.slice(leading.consumed).join(' ').trim();
    if (!prompt) return { error: 'Missing prompt. After the interval, add the prompt to run each time.' };
    return { parsed: leading.parsed, prompt, runNow: leading.parsed.kind === 'interval' };
  }
  // A leading spec that is one but is wrong (`every 10x`, `daily 25:00`, `20s`) says so.
  if (sepIdx >= 0 || looksLikeSpec(tokens[0] ?? '')) return leading;

  const trailing = parseTrailingEvery(input);
  if (trailing) {
    if ('error' in trailing) return trailing;
    if (!trailing.prompt) return { error: 'Missing prompt. Before the every, add the prompt to run each time.' };
    return { parsed: trailing.parsed, prompt: trailing.prompt, runNow: true };
  }
  return { noInterval: true };
}

/** Whether a first word starts a schedule, so an error in it is about the schedule. */
function looksLikeSpec(first: string): boolean {
  const word = first.toLowerCase();
  return word === 'every' || word === 'daily' || word === 'weekdays' || word === 'weekends'
    || /^\d+[smhd]?$/.test(word) || word.split(',').every((p) => p in DAY_OF_WEEK);
}

function formatSchedule(s: Schedule): EntityMessage {
  const status = s.disabled ? ' (disabled)' : '';
  const when = s.kind === 'interval'
    ? `every ${Math.round((s.intervalMs ?? 0) / 1000)}s`
    : (s.cronExpr ?? '?');
  const next = scheduler.nextFireAt(s.id);
  const nextLine = next ? `\nnext: ${new Date(next).toLocaleString()}` : '';
  const labelLine = s.label ? `\nlabel: ${s.label}` : '';
  const promptPreview = s.prompt.length > 80 ? s.prompt.slice(0, 77) + '...' : s.prompt;
  return new EntityText()
    .code(s.id)
    .add(`${status}\n${when}${labelLine}\nruns: ${s.runs}/${s.maxRuns}${nextLine}\nprompt: ${promptPreview}`)
    .build();
}

export async function handleLoop(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  if (!keyInfo) return;
  const { sessionKey } = keyInfo;

  const text = (ctx.message?.text ?? '').trim();
  const stripped = text.replace(/^\/\w+(?:@\w+)?\s*/, '');
  if (!stripped) {
    await replyFormatted(ctx, USAGE);
    return;
  }

  // Split off options first so they don't get eaten by the parser.
  const { prompt: input, maxRuns, label } = extractOptions(stripped);
  const result = parseLoop(input);
  if ('noInterval' in result) {
    // Claude Code's self-paced /loop: Claude picks when to run it again. It
    // goes in as a message would, so it starts a conversation where a message
    // would (a fresh chat on a home-project bot included).
    await deliverToClaudeCode(ctx, `/loop ${stripped}`);
    return;
  }
  if ('error' in result) {
    await replyFormatted(ctx, joinMessages([withCode(`❌ ${result.error}`), USAGE]));
    return;
  }

  // Session required so the loop can resume into a real project later.
  const session = sessionManager.getSession(sessionKey)
    ?? sessionManager.getOrRestoreSession(sessionKey).session;
  if (!session) {
    await replyFormatted(ctx, withCode('⚠️ No project set. Use `/dir` or `/resume` first, then start the loop.'));
    return;
  }
  const { parsed, prompt, runNow } = result;

  const spec: ScheduleSpec = {
    sessionKey,
    cwd: session.workingDirectory,
    claudeSessionId: session.claudeSessionId,
    prompt,
    label,
    maxRuns,
    ...(parsed.kind === 'interval'
      ? { kind: 'interval' as const, intervalMs: parsed.intervalMs }
      : { kind: 'cron' as const, cronExpr: parsed.cronExpr }),
  };

  let created: Schedule;
  try {
    created = scheduler.createSchedule(spec);
  } catch (err) {
    await replyFormatted(ctx, `❌ ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  const b = new EntityText()
    .add('✅ ').bold('Loop started').newline()
    .add(`when: ${parsed.humanDescription}\n`)
    .add(`max runs: ${created.maxRuns}`);
  const next = scheduler.nextFireAt(created.id);
  if (runNow) b.add('\nFirst run: now');
  else if (next) b.add('\nFirst run: ').code(new Date(next).toLocaleString());
  b.newline(2).code('/loops').add(' lists your loops and stops one.');
  await replyFormatted(ctx, b.build());

  // Not awaited: the run queues behind this chat's turn like any message, and
  // this command must not hold the chat while it does.
  if (runNow) void scheduler.fireNow(created.id);
}

const DELETE_PREFIX = 'loops:del:';

/** The /loops message: each loop, and a button per loop that stops it. */
function loopsMessage(sessionKey: string): { text: EntityMessage; keyboard: { text: string; callback_data: string }[][] } | null {
  const list = scheduler.listSchedules(sessionKey);
  if (list.length === 0) return null;
  const heading = new EntityText().add('📋 ').bold('Loops').add(` (${list.length})`).build();
  const keyboard = list.map((s) => {
    const name = s.label ?? s.prompt;
    const short = name.length > 40 ? name.slice(0, 39) + '…' : name;
    return [{ text: `🗑 ${short}`, callback_data: `${DELETE_PREFIX}${s.id}` }];
  });
  return { text: joinMessages([heading, ...list.map(formatSchedule)]), keyboard };
}

const NO_LOOPS = withCode('No loops running. Start one with `/loop <interval> <prompt>`.');

export async function handleLoops(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  if (!keyInfo) return;
  const message = loopsMessage(keyInfo.sessionKey);
  if (!message) {
    await replyFormatted(ctx, NO_LOOPS);
    return;
  }
  await replyFormatted(ctx, message.text, { reply_markup: { inline_keyboard: message.keyboard } });
}

/** A 🗑 under /loops: stop that loop, and show the list without it. */
export async function handleLoopsCallback(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  const data = ctx.callbackQuery?.data ?? '';
  if (!keyInfo || !data.startsWith(DELETE_PREFIX)) return;
  const id = data.slice(DELETE_PREFIX.length);
  const target = scheduler.getSchedule(id);
  if (!target || target.sessionKey !== keyInfo.sessionKey) {
    await ctx.answerCallbackQuery({ text: 'That loop is already gone.' }).catch(() => {});
  } else {
    scheduler.deleteSchedule(id);
    await ctx.answerCallbackQuery({ text: 'Loop stopped.' }).catch(() => {});
  }
  const message = loopsMessage(keyInfo.sessionKey);
  await editCallbackMessage(
    ctx,
    message?.text ?? NO_LOOPS,
    message ? { reply_markup: { inline_keyboard: message.keyboard } } : undefined,
  ).catch(() => { /* unchanged or deleted */ });
}
