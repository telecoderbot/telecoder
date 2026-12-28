/**
 * The plan that goes with Claude Code's plan-approval dialog.
 *
 * A plan comes up for approval as two blocks: the plan itself between two
 * dashed lines under "Ready to code?", then a rule, then the question and its
 * rows. The dialog relay (modal-relay.ts) reads a dialog from its last rule
 * down, so the chat got the question and the buttons and nothing of what they
 * were about. Reading further up the screen would not fix that for long: the
 * pty is forty rows tall, and a plan of any size has scrolled off the top by
 * the time the question is drawn.
 *
 * The plan is a file, though, and the dialog says which: its last line reads
 * `ctrl+g to edit in Vim · ~/.claude/plans/<name>.md`. So the file is read and
 * posted ahead of the buttons, whole, as the Markdown it is.
 *
 * The path is taken from the screen, and everything above the question on that
 * screen is the model's own text, so it is only followed where a plan can be:
 * Claude Code's plans folder, or the project, which is the one other place the
 * `plansDirectory` setting may point.
 *
 * Claude Code 2.1.345 changed both ends of that. The question is now a bare
 * "Would you like to proceed?", and the footer reads `ctrl+g to edit in Vim ·
 * …<name>.md · esc to cancel`, the path cut from the left to fit the line, so
 * all that is left of it is the end of the file's name. 2.1.352 cuts it in
 * the middle instead, after the `~` (`~…/<name>.md`). Either way, what
 * follows the `…` is the end of the path, and the plan is looked up by it.
 *
 * Measured against Claude Code 2.1.332, 2.1.345 and 2.1.352.
 */

import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { InputFile, type Context } from 'grammy';
import type { TuiModal } from './tui-modal.js';
import { noteQuestionPlan, notInFeed } from '../telegram/chat-feed.js';
import { sendMarkdown } from '../telegram/send.js';
import { parseSessionKey } from '../utils/session-key.js';
import { sanitizeError, sanitizePath } from '../utils/sanitize.js';

/** The question Claude Code puts over the rows that answer a plan, as a line of its own. */
const PLAN_APPROVAL = /^Claude has written up a plan\b.*\bproceed\?$/i;
/**
 * The question as 2.1.345 asks it. It says nothing about a plan, so it only
 * counts with a plan's own rows under it ({@link PLAN_ROW}). A permission
 * prompt asks "Do you want to proceed?", and has neither.
 */
const BARE_APPROVAL = /^Would you like to proceed\?$/i;
/** Rows only a plan's approval has. */
const PLAN_ROW = /^(?:Yes, manually approve edits|Tell Claude what to change)$/;
/** Where the footer cut out the part of the plan's path it had no room for. */
const ELIDED = '…';

/** A line that ends in the path of a Markdown file. */
const PLAN_FILE = /(?:^|\s)(\S+\.md)$/;
/** What the footer puts between its parts. */
const FOOTER_SEPARATOR = ' · ';
/** A path that says where it starts from, as Claude Code writes the plans folder's. */
const ROOTED = /^(?:~\/|\/)/;
/** How many screen lines one path is put back together from. */
const MAX_PATH_ROWS = 4;

/** A plan is a page or a few. Anything past this is not read at all. */
const MAX_PLAN_BYTES = 1024 * 1024;

/**
 * The longest plan posted as messages, about five of them. A longer one goes
 * out as its file, which says as much and doesn't bury the buttons.
 */
const MAX_INLINE_CHARS = 20_000;

/**
 * True when `dialog` is the one that asks whether to go ahead with a plan.
 *
 * The question is looked for in the heading and the prose only. A permission
 * prompt whose command happens to echo the sentence is not a plan.
 */
export function asksToApprovePlan(dialog: TuiModal): boolean {
  const prose = [dialog.title, ...dialog.parts.flatMap((part) => (part.kind === 'text' ? part.lines : []))]
    .map((line) => line.trim());
  if (prose.some((line) => PLAN_APPROVAL.test(line))) return true;
  return prose.some((line) => BARE_APPROVAL.test(line))
    && dialog.options.some((option) => PLAN_ROW.test(option.text));
}

/**
 * The plan file the approval dialog on `screenText` names, as it is drawn
 * there, or null when the screen names none.
 *
 * Only what is under the question is read: the plan's own text is above it and
 * can say anything. The name is the last thing in the dialog, so the lowest
 * line that ends in a `.md` path is it.
 *
 * The name carries the session's id and is often too long for the line the
 * hint is on. It then wraps onto a line of its own, and one longer than the
 * screen is wide is cut where the line ends, with no space to say so. So a
 * path that doesn't start at `~/` or `/` and has a line to itself is joined to
 * the lines above it until it does. One that never does is a path inside the
 * project, as a `plansDirectory` setting gives.
 */
export function planFileOn(screenText: string): string | null {
  const lines = screenText.split('\n').map((line) => line.trimEnd());
  let question = -1;
  lines.forEach((line, i) => {
    if (PLAN_APPROVAL.test(line.trim()) || BARE_APPROVAL.test(line.trim())) question = i;
  });
  if (question < 0) return null;
  for (let i = lines.length - 1; i > question; i--) {
    // The name is one part of the footer, and since 2.1.345 not the last.
    const parts = lines[i].split(FOOTER_SEPARATOR);
    for (let p = parts.length - 1; p >= 0; p--) {
      const match = PLAN_FILE.exec(parts[p].trimEnd());
      if (!match) continue;
      if (ROOTED.test(match[1]) || match[1].includes(ELIDED)) return match[1];
      // A path wrapped onto lines of its own has the line to itself.
      return (parts.length === 1 ? rejoined(lines, i, question) : null) ?? match[1];
    }
  }
  return null;
}

/** The rooted path that ends on line `end`, when the lines above `end` hold its start. */
function rejoined(lines: string[], end: number, floor: number): string | null {
  let joined = lines[end].trim();
  for (let i = end - 1; i > floor && end - i < MAX_PATH_ROWS && !/\s/.test(joined); i--) {
    joined = lines[i].trim() + joined;
    const path = /\S+$/.exec(joined)?.[0] ?? '';
    if (ROOTED.test(path)) return path;
  }
  return null;
}

/** Where a plan file can be: Claude Code's own plans folder, and the project. */
function planRoots(cwd: string): string[] {
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude');
  return [path.join(configDir, 'plans'), cwd];
}

async function realPathOrNull(target: string): Promise<string | null> {
  return fs.realpath(target).catch(() => null);
}

/**
 * Read the plan at `drawn`, a path as the dialog shows it: under `~`, absolute,
 * relative to the project, or cut short with a `…`. Null when there is nothing there to show, or the
 * path leads anywhere but one of `roots`, links followed.
 */
export async function readPlan(drawn: string, cwd: string, roots = planRoots(cwd)): Promise<string | null> {
  const expanded = drawn.includes(ELIDED)
    ? await elidedPlan(drawn.slice(drawn.lastIndexOf(ELIDED) + ELIDED.length), roots)
    : drawn.startsWith('~/') ? path.join(os.homedir(), drawn.slice(2)) : path.resolve(cwd, drawn);
  if (!expanded) return null;
  const real = await realPathOrNull(expanded);
  if (!real) return null;
  const allowed = await Promise.all(roots.map(realPathOrNull));
  if (!allowed.some((root) => root !== null && real.startsWith(root + path.sep))) return null;
  try {
    const stat = await fs.stat(real);
    if (!stat.isFile() || stat.size > MAX_PLAN_BYTES) return null;
    return (await fs.readFile(real, 'utf8')).trim() || null;
  } catch {
    return null;
  }
}

/**
 * The plan whose path ends in `tail`, the part of it a footer had room for.
 * Looked for in the top of each root only: Claude Code's plans folder is
 * flat, and the name carries the session's id, so one match is the rule.
 * Should there be more, the newest is the plan just written.
 */
async function elidedPlan(tail: string, roots: string[]): Promise<string | null> {
  if (!tail) return null;
  let best: { file: string; mtime: number } | null = null;
  for (const root of roots) {
    const names = await fs.readdir(root).catch(() => [] as string[]);
    for (const name of names) {
      const file = path.join(root, name);
      if (!file.endsWith(tail)) continue;
      const stat = await fs.stat(file).catch(() => null);
      if (stat?.isFile() && (!best || stat.mtimeMs > best.mtime)) best = { file, mtime: stat.mtimeMs };
    }
  }
  return best?.file ?? null;
}

/** Tells one plan from another. A plan that couldn't be read has one too, since the chat was told so. */
function digestOf(plan: string | null): string {
  return plan === null ? 'unreadable' : createHash('sha256').update(plan).digest('hex');
}

/**
 * Post the plan that the approval dialog on `screenText` is about, ahead of
 * the dialog itself. Once per plan: this gives a digest of the plan that is in
 * the chat now, and with the last one in `shown`, a dialog relayed again with
 * the same plan doesn't repeat it, and one that comes back changed does.
 *
 * A plan that can't be read is said to be missing, not passed over, since the
 * buttons under it approve it all the same. Nothing here throws: the dialog
 * and its buttons are owed to the chat whatever happens to the plan.
 */
export async function showPlan(
  ctx: Context, sessionKey: string, cwd: string, screenText: string, shown?: string,
): Promise<string | undefined> {
  const file = planFileOn(screenText);
  const plan = file ? await readPlan(file, cwd) : null;
  // The web app shows it with the question itself, every time that is asked.
  noteQuestionPlan(sessionKey, plan);
  const digest = digestOf(plan);
  if (digest === shown) return shown;

  const { chatId, threadId } = parseSessionKey(sessionKey);
  const thread = threadId !== undefined ? { message_thread_id: threadId } : {};
  try {
    if (plan === null) {
      await ctx.api.sendMessage(
        chatId,
        `📋 I couldn't read Claude's plan${file ? ` (${sanitizePath(file)})` : ''}, so it isn't shown here. `
        + 'The buttons below still answer it.',
        thread,
      );
    } else if (plan.length > MAX_INLINE_CHARS) {
      await notInFeed(() => ctx.api.sendDocument(
        chatId,
        new InputFile(Buffer.from(plan, 'utf8'), path.basename(file ?? 'plan.md')),
        { ...thread, caption: "📋 Claude's plan. It is too long to post as messages, so here is the file." },
      ));
    } else {
      await notInFeed(() => sendMarkdown(ctx.api, chatId, `📋 **Claude's plan**\n\n${plan}`, thread));
    }
    return digest;
  } catch (err) {
    console.warn(`[PlanText] ${sessionKey}: couldn't post the plan:`, sanitizeError(err));
    return shown;
  }
}
