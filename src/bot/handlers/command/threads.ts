/**
 * /threads: every thread of a private chat, by how it's doing.
 *
 * Going through the threads one by one to see which are done, which still
 * want something, and which are waiting on an answer is what this saves. The
 * list comes from the chat history (one entry per thread the bot has had a
 * session in, as for /threadcleanup), and each thread goes in one group:
 *
 *   ❓ Waiting on you: a question, permission prompt, Claude Code dialog,
 *      secret request or poll is open, or timed out and you haven't been back
 *      since (waiting-on-user.ts), or a message is set aside and asks whether
 *      to send it.
 *   💤 For later: the same, but you put it off in the web app.
 *   ⏳ Working: a turn is running, messages wait for one, or a background
 *      task runs.
 *   🔸 Loose ends / ✅ Done: finished. Haiku reads the end of each, as for
 *      /threadcleanup, to tell "done, pushed" from "want me to go on?". Its
 *      verdicts are kept until the thread moves on, so a second /threads
 *      only asks about threads that changed.
 *
 * Each line links to its thread. The message has a Refresh button, and a
 * Clean up button that opens /threadcleanup's list for every idle thread.
 *
 * Private chats only, like /threadcleanup: a group's topics are everyone's.
 */

import type { Context } from 'grammy';
import type { InlineKeyboardButton } from 'grammy/types';
import { sessionHistory, type SessionHistoryEntry } from '../../../claude/session-history.js';
import { judgeThreadsCached, type ThreadSummary, type ThreadVerdict } from '../../../claude/thread-judge-haiku.js';
import { isPutOff } from '../../../claude/put-off.js';
import { waitingOn, type WaitKind } from '../../../claude/waiting-on-user.js';
import { hasRunningTasks } from '../../../telegram/background-activity-card.js';
import { EntityText, type EntityMessage } from '../../../telegram/entities.js';
import { threadUrl } from '../../../telegram/own-threads.js';
import { cutLabel } from '../../../telegram/prompt-label.js';
import { editCallbackMessage, editFormatted, replyFormatted } from '../../../telegram/send.js';
import { hasImplicitName, threadDisplayName, threadName } from '../../../telegram/thread-titles.js';
import { getSessionKeyFromCtx, parseSessionKey } from '../../../utils/session-key.js';
import { sanitizeError } from '../../../utils/sanitize.js';
import { isThreadForgotten } from '../../deleted-threads.js';
import { pendingWork, questionsAboutSetAside } from '../../middleware/queued-messages.js';
import { formatSpan, startCleanup } from './cleanup.js';
import { parseCallback } from './shared.js';

/** Finished threads Haiku reads, most recently used first; older ones are only counted. */
export const MAX_JUDGED = 40;
/** Lines in one group before the rest are only counted. */
export const MAX_LINES_PER_GROUP = 15;
const MAX_NAME_CHARS = 48;

export type ThreadState = 'waiting' | 'later' | 'working' | 'open' | 'done' | 'unchecked';

export interface StatusRow {
  sessionKey: string;
  threadId: number;
  name: string;
  state: ThreadState;
  /** What it waits on or is doing, for the waiting and working groups. */
  detail?: string;
  /** How long it has waited, or since it was last used. */
  ageMs: number;
  lastActivity: string;
  summary: ThreadSummary;
}

const WAIT_LABELS: Record<WaitKind, string> = {
  question: 'question',
  permission: 'permission prompt',
  dialog: 'Claude Code dialog',
  secret: 'secret request',
  poll: 'poll',
};

function nameOf(sessionKey: string, entry: SessionHistoryEntry): string {
  const shown = hasImplicitName(sessionKey) ? undefined : threadDisplayName(sessionKey);
  return shown || threadName(entry.topic ?? '', '', entry.projectName) || entry.projectName;
}

/** The `detail` of a thread that works on nothing else: its turn is over. */
export const BACKGROUND_TASK = 'background task';

export interface ThreadStanding {
  state: Exclude<ThreadState, 'later'>;
  detail?: string;
  since?: number;
  /** What goes on in a thread that waits on the user. */
  meanwhile?: 'working' | typeof BACKGROUND_TASK;
}

/** Where a thread stands, apart from Haiku's verdict: finished threads come back 'unchecked'. */
export function threadState(sessionKey: string): ThreadStanding {
  const wait = waitingOn(sessionKey);
  const inBackground = hasRunningTasks(sessionKey);
  const meanwhile = inBackground ? { meanwhile: BACKGROUND_TASK } as const : {};
  if (wait) {
    // Nobody answered in time, so Claude went on without. Its own dialogs stay open, and hold it up.
    const wentOn = wait.unanswered && wait.kind !== 'dialog' && pendingWork(sessionKey) === 'working';
    const detail = wait.unanswered ? `${WAIT_LABELS[wait.kind]}, timed out` : WAIT_LABELS[wait.kind];
    return { state: 'waiting', detail, since: wait.since, ...(wentOn ? { meanwhile: 'working' } : meanwhile) };
  }
  const work = pendingWork(sessionKey);
  // Until the bot asks about it, there is nothing for the user to do. That can take
  // for ever: one set aside while Claude is idle waits for the next turn.
  const setAside = work === 'message set aside';
  if (setAside && questionsAboutSetAside(sessionKey).length > 0) return { state: 'waiting', detail: work, ...meanwhile };
  if (work && !setAside) return { state: 'working', detail: work === 'working' ? undefined : work };
  if (inBackground) return { state: 'working', detail: BACKGROUND_TASK };
  return { state: 'unchecked' };
}

/** This chat's threads, most recently used first, finished ones still unjudged. */
export function surveyStatus(chatId: number, now = Date.now()): StatusRow[] {
  const rows: StatusRow[] = [];
  for (const [sessionKey, entry] of sessionHistory.getAllActiveSessions()) {
    const key = parseSessionKey(sessionKey);
    if (key.chatId !== chatId || key.threadId === undefined || isThreadForgotten(sessionKey)) continue;
    const { state, detail, since } = threadState(sessionKey);
    const lastUsed = new Date(entry.lastActivity).getTime();
    rows.push({
      sessionKey,
      threadId: key.threadId,
      name: nameOf(sessionKey, entry),
      state: state === 'waiting' && isPutOff(sessionKey, entry.lastActivity) ? 'later' : state,
      ...(detail ? { detail } : {}),
      ageMs: Math.max(0, now - (since ?? lastUsed)),
      lastActivity: entry.lastActivity,
      summary: { topic: entry.topic, lastUserMessage: entry.lastMessagePreview, lastReply: entry.lastAssistantPreview },
    });
  }
  rows.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  return rows;
}

/** The finished rows Haiku should read: the MAX_JUDGED most recently used. */
export function rowsToJudge(rows: StatusRow[]): StatusRow[] {
  return rows.filter((r) => r.state === 'unchecked').slice(0, MAX_JUDGED);
}

/** Put Haiku's verdicts on the rows it read; the rest stay 'unchecked'. */
export function applyVerdicts(
  rows: StatusRow[],
  judged: StatusRow[],
  verdicts: Array<ThreadVerdict | undefined>,
): StatusRow[] {
  const byKey = new Map(judged.map((row, i) => [row.sessionKey, verdicts[i]]));
  return rows.map((row) => {
    const verdict = row.state === 'unchecked' ? byKey.get(row.sessionKey) : undefined;
    return verdict ? { ...row, state: verdict } : row;
  });
}

const GROUPS: Array<{ state: ThreadState; title: string }> = [
  { state: 'waiting', title: '❓ Waiting on you' },
  { state: 'later', title: '💤 For later' },
  { state: 'working', title: '⏳ Working' },
  { state: 'open', title: '🔸 Loose ends' },
  { state: 'done', title: '✅ Done' },
  { state: 'unchecked', title: '▫️ Not checked' },
];

export function renderStatus(
  rows: StatusRow[],
  opts: { botUsername?: string; failed?: boolean },
): { text: EntityMessage; keyboard: InlineKeyboardButton[][] } {
  const text = new EntityText().add('🧵 ').bold('Threads');
  if (rows.length === 0) {
    text.newline(2).add('No threads here yet. A message from the bot\'s "All" view starts one.');
    return { text: text.build(), keyboard: [] };
  }

  for (const { state, title } of GROUPS) {
    // Waits longest first; the rest as most recently used.
    const group = rows.filter((r) => r.state === state);
    if (state === 'waiting') group.sort((a, b) => b.ageMs - a.ageMs);
    if (group.length === 0) continue;
    text.newline(2).bold(`${title} (${group.length})`);
    for (const row of group.slice(0, MAX_LINES_PER_GROUP)) {
      const name = cutLabel(row.name, MAX_NAME_CHARS);
      text.newline().add('• ');
      const url = threadUrl(opts.botUsername, parseSessionKey(row.sessionKey).chatId, row.threadId);
      if (url) text.link(name, url);
      else text.add(name);
      if (opts.botUsername && !url) text.add(' · web app only');
      text.add(' · ');
      if (row.detail) text.add(`${row.detail} · `);
      text.add(formatSpan(row.ageMs));
    }
    if (group.length > MAX_LINES_PER_GROUP) text.newline().italic(`…and ${group.length - MAX_LINES_PER_GROUP} more`);
  }

  if (opts.failed) {
    text.newline(2).add('⚠️ Haiku couldn\'t check the finished threads for loose ends just now. Refresh to try again.');
  } else if (rows.some((r) => r.state === 'unchecked')) {
    text.newline(2).italic(`Only the ${MAX_JUDGED} most recently used finished threads are checked for loose ends.`);
  }
  text.newline(2).add('💡 A thread that has waited on you for a minute gets a ❓ in front of its name.');

  const keyboard: InlineKeyboardButton[][] = [[
    { text: '🔄 Refresh', callback_data: 'threads:r' },
    ...(rows.some((r) => r.state === 'done' || r.state === 'open' || r.state === 'unchecked')
      ? [{ text: '🧹 Clean up', callback_data: 'threads:c' }]
      : []),
  ]];
  return { text: text.build(), keyboard };
}

/** The overview for this chat, with Haiku asked about what it hasn't read yet. */
async function buildOverview(ctx: Context, chatId: number): Promise<{ text: EntityMessage; keyboard: InlineKeyboardButton[][] }> {
  const rows = surveyStatus(chatId);
  const judged = rowsToJudge(rows);
  const result = await judgeThreadsCached(judged.map((r) => ({
    sessionKey: r.sessionKey, stamp: r.lastActivity, summary: r.summary,
  })));
  return renderStatus(applyVerdicts(rows, judged, result.verdicts), {
    ...(ctx.me?.username ? { botUsername: ctx.me.username } : {}),
    failed: result.failed,
  });
}

function privateOnly(): EntityMessage {
  return new EntityText()
    .add('🧵 ').code('/threads').add(' works in private chats with threads, where every thread is yours.')
    .build();
}

export async function handleThreads(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  if (!keyInfo) return;
  if (ctx.chat?.type !== 'private') {
    await replyFormatted(ctx, privateOnly());
    return;
  }
  const { chatId } = keyInfo;
  const status = await ctx.reply('🧵 Looking through the threads…', { disable_notification: true });
  try {
    const { text, keyboard } = await buildOverview(ctx, chatId);
    await editFormatted(ctx.api, chatId, status.message_id, text, { reply_markup: { inline_keyboard: keyboard } });
  } catch (err) {
    console.error('[Threads] Could not build the overview:', sanitizeError(err));
    await editFormatted(ctx.api, chatId, status.message_id, `❌ Couldn't list the threads: ${sanitizeError(err)}`).catch(() => {});
  }
}

export async function handleThreadsCallback(ctx: Context): Promise<void> {
  const cb = parseCallback(ctx, 'threads:');
  if (!cb) return;
  if (cb.data === 'threads:c') {
    await ctx.answerCallbackQuery().catch(() => {});
    await startCleanup(ctx, cb.chatId, cb.sessionKey, 0);
    return;
  }
  await ctx.answerCallbackQuery({ text: 'Checking…' }).catch(() => {});
  try {
    const { text, keyboard } = await buildOverview(ctx, cb.chatId);
    await editCallbackMessage(ctx, text, { reply_markup: { inline_keyboard: keyboard } });
  } catch (err) {
    // "message is not modified" when nothing changed: the list is current either way.
    console.debug('[Threads] Refresh left the list as it was:', sanitizeError(err));
  }
}
