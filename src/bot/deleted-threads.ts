/**
 * Letting go of a thread that no longer exists.
 *
 * Telegram tells a bot nothing when a thread is deleted: no update, no service
 * message. Left alone, the thread's session lives on — its PTY claude running
 * until the next restart, a turn still working, renames and replies sent into
 * the void. So the bot notices for itself, three ways:
 *
 * - /threaddelete deletes the thread and lets it go in the same step.
 * - Any send into a deleted thread fails, with "message thread not found" for
 *   a message and TOPIC_ID_INVALID for a topic call (tested 2026-11-14), and
 *   that failure is taken as the news.
 * - A thread deleted by hand while idle sends nothing, so in private chats the
 *   bot asks: once a minute it checks each thread it knows with a send that
 *   can't go through (probeThread), which posts nothing and still says
 *   whether the thread is there.
 *
 * In a group nothing asks, and the PTY idle reaper (claude/pty-idle-reaper.ts)
 * ends the claude of a thread deleted there while idle.
 *
 * What's let go is what lives for the thread alone: its claude and turn, its
 * in-memory session, its name, its own settings and its keep mark. The
 * transcript stays on disk, so /resume in any chat can still pick the
 * conversation up, and so does the chat history entry /resume takes its
 * titles from. A message that linked to the thread as a branch offers to
 * reopen it instead (branch-links.ts). Which threads were let go is kept on
 * disk, so /threadcleanup doesn't offer a deleted thread again after a restart,
 * and the web app can list them and restore one (web-threads.ts).
 */

import { notInFeed } from '../telegram/chat-feed.js';
import { isOnlyInApp } from '../telegram/own-threads.js';
import * as path from 'path';
import { z } from 'zod';
import { GrammyError, type Api, type Bot } from 'grammy';
import { BOT_ID } from '../config.js';
import { sessionManager } from '../claude/session-manager.js';
import { sessionHistory } from '../claude/session-history.js';
import { clearConversation } from '../providers/provider-router.js';
import { userPreferences } from '../providers/user-preferences.js';
import { forgetThreadTitle } from '../telegram/thread-titles.js';
import { buildSessionKey, parseSessionKey } from '../utils/session-key.js';
import { sanitizeError } from '../utils/sanitize.js';
import { ensureStateDir, getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { stopTurn } from './middleware/queued-messages.js';
import { forgetKeptThread } from './kept-threads.js';
import { linkedBranchThreads, onBranchThreadGone } from './branch-links.js';

const fileSchema = z.object({
  threads: z.array(z.string()),
  /** When each was let go, for those since this is kept. */
  at: z.record(z.string(), z.number()).optional(),
});

function stateFile(): string {
  return path.join(getStateDir(), `deleted-threads-${BOT_ID}.json`);
}

/**
 * The threads let go, with when, as far as that is known. Thread ids aren't
 * reused, so only the web app's Restore takes one off. Loaded on first use.
 */
let forgottenThreads: Map<string, number | undefined> | undefined;

function forgotten(): Map<string, number | undefined> {
  if (!forgottenThreads) {
    const { threads = [], at = {} } = readJsonFile(stateFile(), fileSchema, 'DeletedThreads') ?? {};
    forgottenThreads = new Map(threads.map((key) => [key, at[key]]));
  }
  return forgottenThreads;
}

function save(): void {
  const all = [...forgotten()];
  ensureStateDir(getStateDir(), 'DeletedThreads');
  writeJsonFile(stateFile(), {
    threads: all.map(([key]) => key),
    at: Object.fromEntries(all.filter(([, at]) => at !== undefined)),
  }, 'DeletedThreads');
}

function remember(sessionKey: string): void {
  forgotten().set(sessionKey, Date.now());
  save();
}

/** This thread is there again: it was restored (web-threads.ts). */
export function unforgetThread(sessionKey: string): void {
  if (forgotten().delete(sessionKey)) save();
}

/** Whether this thread was deleted, by /threaddelete, /threadcleanup or by hand as far as the bot noticed. */
export function isThreadForgotten(sessionKey: string): boolean {
  return forgotten().has(sessionKey);
}

/** Whether a failed Bot API call says the thread it was aimed at is gone. */
export function isThreadGoneError(description: string | undefined): boolean {
  return description !== undefined && /message thread not found|TOPIC_ID_INVALID|TOPIC_DELETED/i.test(description);
}

/**
 * Stop and forget everything a deleted thread had going. Safe to call more
 * than once, and from inside a send that failed: only the first call acts.
 * Returns whether this call did.
 */
export async function forgetThread(api: Api, sessionKey: string, why: string): Promise<boolean> {
  if (parseSessionKey(sessionKey).threadId === undefined || forgotten().has(sessionKey)) return false;
  // Before anything else, since stopping the turn can send into the thread again.
  remember(sessionKey);
  console.log(`[DeletedThreads] ${sessionKey} is gone (${why}), ending its session`);
  try {
    await stopTurn(api, sessionKey);
  } catch (err) {
    console.error(`[DeletedThreads] Stopping the turn in ${sessionKey} failed:`, sanitizeError(err));
  }
  clearConversation(sessionKey);
  sessionManager.clearSession(sessionKey);
  forgetThreadTitle(sessionKey);
  userPreferences.forgetThread(sessionKey);
  forgetKeptThread(sessionKey);
  try {
    await onBranchThreadGone(api, sessionKey);
  } catch (err) {
    console.error(`[DeletedThreads] Offering to reopen ${sessionKey} failed:`, sanitizeError(err));
  }
  return true;
}

/** Take a send that failed on a deleted thread as word that it's gone. Call once, at startup. */
export function watchForDeletedThreads(bot: Bot): void {
  bot.api.config.use(async (prev, method, payload, signal) => {
    const res = await prev(method, payload, signal);
    if (res.ok || !isThreadGoneError(res.description)) return res;
    const { chat_id: chatId, message_thread_id: threadId } = payload as { chat_id?: unknown; message_thread_id?: unknown };
    if (typeof chatId === 'number' && typeof threadId === 'number') {
      // Not awaited: the turn being stopped may be the very one waiting on this send.
      void forgetThread(bot.api, buildSessionKey(chatId, threadId), `${method}: ${res.description}`);
    }
    return res;
  });
}

/**
 * A button no message can be sent with: the Bot API server turns its URL down.
 * It checks the thread first, though, so the refusal says which it was.
 */
const UNSENDABLE_MARKUP = { inline_keyboard: [[{ text: '.', url: 'not a url' }]] };

/** Threads whose probe gave an answer that says nothing, so it's logged once. */
const unanswered = new Set<string>();

/**
 * Whether a thread still exists, asked without posting anything: a send that
 * can't go through. The Bot API server looks up the thread before it looks at
 * the message, so a deleted thread answers "message thread not found" and a
 * live one answers that the button's URL is invalid (tested 2026-12-05, in a
 * private chat). Chat actions, topic calls without a name, and edits of or
 * reactions to the thread's old messages all succeed on a deleted thread, so
 * none of those can tell.
 *
 * Any other answer is 'unknown', and never taken as gone. Should the send go
 * through after all, the message is deleted again and the answer is
 * 'unsendable-sent', for the caller to stop asking.
 */
export async function probeThread(
  api: Api,
  chatId: number,
  threadId: number,
): Promise<'alive' | 'gone' | 'unknown' | 'unsendable-sent'> {
  try {
    const sent = await notInFeed(() => api.sendMessage(chatId, '.', {
      message_thread_id: threadId,
      disable_notification: true,
      reply_markup: UNSENDABLE_MARKUP,
    }));
    console.error(`[DeletedThreads] The probe of ${chatId}:${threadId} was sent as a message; deleting it`);
    await api.deleteMessage(chatId, sent.message_id).catch(() => {});
    return 'unsendable-sent';
  } catch (err) {
    const description = err instanceof GrammyError ? err.description : undefined;
    if (isThreadGoneError(description)) return 'gone';
    if (description !== undefined && /button URL/i.test(description)) return 'alive';
    // Once per thread: a chat the bot can't reach gives the same answer every minute.
    const key = buildSessionKey(chatId, threadId);
    if (!unanswered.has(key)) {
      unanswered.add(key);
      console.warn(`[DeletedThreads] Probing ${key} gave no answer:`, sanitizeError(err));
    }
    return 'unknown';
  }
}

const SWEEP_MS = 60_000;
/** Threads asked about per sweep; the rest wait for the next ones, in turn. */
const SWEEP_MAX_THREADS = 30;
const SWEEP_GAP_MS = 300;

let sweepCursor = 0;
let sweepOff = false;

/** The private-chat threads the bot still takes to exist: those with a conversation, and the branches linked to. */
function knownThreads(): string[] {
  const keys = new Set<string>([...sessionHistory.getAllActiveSessions().keys(), ...linkedBranchThreads()]);
  return [...keys].filter((key) => {
    const { chatId, threadId } = parseSessionKey(key);
    return threadId !== undefined && chatId > 0 && !forgotten().has(key) && !isOnlyInApp(chatId, threadId);
  }).sort();
}

/**
 * One sweep: ask about the known threads, a batch at a time, and let go of
 * the ones that are gone. Returns the threads it let go.
 */
export async function sweepDeletedThreads(api: Api, gapMs = SWEEP_GAP_MS): Promise<string[]> {
  if (sweepOff) return [];
  const threads = knownThreads();
  const batch = threads.length <= SWEEP_MAX_THREADS
    ? threads
    : Array.from({ length: SWEEP_MAX_THREADS }, (_, i) => threads[(sweepCursor + i) % threads.length]);
  sweepCursor = threads.length ? (sweepCursor + batch.length) % threads.length : 0;

  const gone: string[] = [];
  for (const sessionKey of batch) {
    const { chatId, threadId } = parseSessionKey(sessionKey);
    if (threadId === undefined) continue;
    const answer = await probeThread(api, chatId, threadId);
    if (answer === 'unsendable-sent') {
      // Telegram changed what it accepts. Asking again would post again.
      sweepOff = true;
      console.error('[DeletedThreads] Thread checks are off until the next restart');
      break;
    }
    if (answer === 'gone') {
      await forgetThread(api, sessionKey, 'found deleted');
      gone.push(sessionKey);
    }
    if (gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
  }
  return gone;
}

/** Check the known threads once a minute, so one deleted by hand is noticed. Call once, at startup. */
export function startDeletedThreadSweep(bot: Bot): void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    sweepDeletedThreads(bot.api)
      .catch((err: unknown) => console.error('[DeletedThreads] Sweep failed:', sanitizeError(err)))
      .finally(() => { running = false; });
  }, SWEEP_MS);
  timer.unref();
}

/** Test seam: forget which threads were let go, on disk too. */
export function resetDeletedThreadsForTest(): void {
  sweepCursor = 0;
  sweepOff = false;
  forgottenThreads = new Map();
  save();
}
