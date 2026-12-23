/**
 * Which chats' claudes have a wake-up pending: a ScheduleWakeup call (Claude
 * Code's self-paced /loop) still to fire, or another session-scoped cron.
 *
 * Such a wake-up fires inside the claude process, as a prompt of its own, so
 * ending that claude cancels it. The idle reaper and the memory guard ask here
 * before they end one (sessionHasWork in pty-idle-reaper.ts), and so does
 * /botrebuild's "when idle" (restart-when-idle.ts).
 *
 * Claude Code says what is pending at the end of every turn, its own turns
 * included: the Stop hook's `session_crons`, an empty list when nothing is.
 * That is the only thing read, so a wake-up that fires, re-arms or is dropped
 * is up to date at the next turn's end.
 *
 * A list that went stale anyway (a turn cut short before its Stop, a claude
 * killed by hand) is trusted for STALE_AFTER_MS at most. ScheduleWakeup takes
 * 3600 s at the longest, so by then any wake-up it listed has fired, and the
 * turn it started has reported a fresh list.
 */

const STALE_AFTER_MS = 2 * 60 * 60_000;

export interface Pending {
  count: number;
  notedAt: number;
}

const pending = new Map<string, Pending>();

/** The Stop hook's `session_crons`, as it came: anything but an array counts as none. */
export function noteSessionCrons(sessionKey: string, crons: unknown, now = Date.now()): void {
  const count = Array.isArray(crons) ? crons.length : 0;
  if (count > 0) pending.set(sessionKey, { count, notedAt: now });
  else pending.delete(sessionKey);
}

/** Whether ending this chat's claude now would cancel a wake-up. */
export function hasPendingWakeup(sessionKey: string, now = Date.now()): boolean {
  const entry = pending.get(sessionKey);
  if (!entry) return false;
  if (now - entry.notedAt > STALE_AFTER_MS) {
    pending.delete(sessionKey);
    return false;
  }
  return true;
}

/** How many chats' claudes have a wake-up pending, for /botrebuild's "when idle". */
export function sessionsWithPendingWakeup(now = Date.now()): number {
  return [...pending.keys()].filter((key) => hasPendingWakeup(key, now)).length;
}

/** What is pending, for the bot after this one: the claude, and its wake-ups, may outlive a restart. */
export function wakeupsToKeep(sessionKey: string): Pending | undefined {
  return hasPendingWakeup(sessionKey) ? pending.get(sessionKey) : undefined;
}

/** Take over what the bot before this one noted with wakeupsToKeep. */
export function restoreWakeups(sessionKey: string, kept: Pending): void {
  pending.set(sessionKey, kept);
}

/** The chat's claude is gone, and its wake-ups with it. */
export function forgetWakeups(sessionKey: string): void {
  pending.delete(sessionKey);
}
