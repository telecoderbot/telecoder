/**
 * A ❓ in front of a private thread's name while it waits on its user, so the
 * thread list shows which threads need an answer.
 *
 * Only for a wait that has lasted a while (MARK_DELAY_MS). Whoever answers a
 * question within a minute was looking at the thread anyway, and every rename
 * leaves a service message in it: a mark for each question would bury the
 * thread's last reply under "renamed" notices. A wait that ends takes the
 * mark off again, after a short grace in which another wait can follow (a
 * dialog several screens deep asks one question per screen). One that timed
 * out unanswered keeps it until the user next does something in the thread:
 * that's the thread they'd otherwise have to find again. One that the user put
 * off in the web app has none, until the thread waits on something else.
 *
 * The rename itself goes through thread-titles.ts, which holds it for the
 * cooldown and sends one per thread at a time.
 */

import type { Bot, Context, NextFunction } from 'grammy';
import { isPutOff } from '../claude/put-off.js';
import { isWaitingOnUser, newestWait, noteUserActivity, onWaitingChange } from '../claude/waiting-on-user.js';
import { getSessionKeyFromCtx } from '../utils/session-key.js';
import { setThreadStatus, threadsWithStatus } from './thread-titles.js';

export const WAITING_MARK = '❓ ';
/** How long a thread waits on its user before it's marked. */
export const MARK_DELAY_MS = 60_000;
/** How long after a wait ends another can start and still count as the same one. */
export const END_GRACE_MS = 5_000;

const markTimers = new Map<string, NodeJS.Timeout>();
const endTimers = new Map<string, NodeJS.Timeout>();
const marked = new Set<string>();
let stopListening: (() => void) | undefined;

function clear(timers: Map<string, NodeJS.Timeout>, sessionKey: string): void {
  const timer = timers.get(sessionKey);
  if (timer) clearTimeout(timer);
  timers.delete(sessionKey);
}

function later(timers: Map<string, NodeJS.Timeout>, sessionKey: string, ms: number, fn: () => void): void {
  clear(timers, sessionKey);
  const timer = setTimeout(() => {
    timers.delete(sessionKey);
    fn();
  }, ms);
  timer.unref?.();
  timers.set(sessionKey, timer);
}

function waitStarted(sessionKey: string): void {
  clear(endTimers, sessionKey);
  if (marked.has(sessionKey) || markTimers.has(sessionKey)) return;
  // One from before a restart has waited a while already.
  const waited = Date.now() - (newestWait(sessionKey) ?? Date.now());
  later(markTimers, sessionKey, Math.max(0, MARK_DELAY_MS - waited), () => {
    if (!isWaitingOnUser(sessionKey) || isPutOff(sessionKey)) return;
    marked.add(sessionKey);
    setThreadStatus(sessionKey, WAITING_MARK);
  });
}

function waitEnded(sessionKey: string): void {
  later(endTimers, sessionKey, END_GRACE_MS, () => {
    if (isWaitingOnUser(sessionKey)) return;
    clear(markTimers, sessionKey);
    if (!marked.delete(sessionKey)) return;
    setThreadStatus(sessionKey, '');
  });
}

/** The user put off what a thread waits on, or brought it back. */
export function putOffChanged(sessionKey: string): void {
  if (!isWaitingOnUser(sessionKey)) return;
  if (!isPutOff(sessionKey)) {
    waitStarted(sessionKey);
    return;
  }
  clear(markTimers, sessionKey);
  if (marked.delete(sessionKey)) setThreadStatus(sessionKey, '');
}

/** A message or tap from someone in a chat or thread: a question that went unanswered there has been seen. */
export function noteActivity(ctx: Context): void {
  if (!ctx.from || ctx.from.is_bot) return;
  if (!ctx.message && !ctx.callbackQuery) return;
  const key = getSessionKeyFromCtx(ctx);
  if (key) noteUserActivity(key.sessionKey);
}

/** Start marking waiting threads. Call once, after auth and initThreadTitles. */
export function initWaitingMark(bot?: Bot): void {
  bot?.use((ctx: Context, next: NextFunction) => {
    try {
      noteActivity(ctx);
    } catch (err) {
      console.debug('[WaitingMark] Could not note activity:', err instanceof Error ? err.message : err);
    }
    return next();
  });
  stopListening?.();
  stopListening = onWaitingChange((sessionKey, waiting) => {
    if (waiting) waitStarted(sessionKey);
    else waitEnded(sessionKey);
  });
}

/**
 * Sort out the marks from before a restart, once every question that is still
 * open is waited on again: off the threads that don't wait any more, and left on
 * the others, rather than renaming those twice.
 */
export function settleWaitingMarks(): void {
  for (const sessionKey of threadsWithStatus()) {
    if (isWaitingOnUser(sessionKey) && !isPutOff(sessionKey)) marked.add(sessionKey);
    else if (!marked.has(sessionKey)) setThreadStatus(sessionKey, '');
  }
}

/** Test hook: stop listening and forget every timer and mark. */
export function resetWaitingMarkForTest(): void {
  stopListening?.();
  stopListening = undefined;
  for (const timer of [...markTimers.values(), ...endTimers.values()]) clearTimeout(timer);
  markTimers.clear();
  endTimers.clear();
  marked.clear();
}
