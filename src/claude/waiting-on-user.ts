/**
 * Which sessions are stopped until their user answers something, and since when.
 *
 * A turn can wait on the user in several ways: a telecoder_ask_user question or
 * form, a permission prompt, a secret request, a poll, or one of Claude Code's
 * own dialogs relayed to the chat (a permission dialog, plan approval,
 * AskUserQuestion). Each of those registers its wait here, so that the chat
 * can show which threads need their user: /threads lists them, and a private
 * thread left waiting for a while gets a ❓ in front of its name
 * (waiting-mark.ts).
 *
 * A wait that times out leaves its question unanswered: Claude carried on
 * without it, or (for one of Claude Code's dialogs) the dialog is still open.
 * Either way the thread still wants its user, so it keeps counting as waiting
 * until the user next does something in it (noteUserActivity).
 *
 * In-memory. A question that outlives a restart of the bot is waited on again
 * by whoever asked it, `since` the moment it was asked.
 */

export type WaitKind = 'question' | 'permission' | 'dialog' | 'secret' | 'poll';

interface Wait {
  kind: WaitKind;
  since: number;
}

/** Ends a wait; `timedOut` when nobody answered in time, which leaves it unanswered. */
export type EndWait = (timedOut?: boolean) => void;

const waits = new Map<string, Set<Wait>>();
/** Sessions whose last wait timed out, and the user hasn't been back since. */
const unanswered = new Map<string, Wait>();
const listeners = new Set<(sessionKey: string, waiting: boolean) => void>();

function notify(sessionKey: string, waiting: boolean): void {
  for (const listener of listeners) {
    try {
      listener(sessionKey, waiting);
    } catch (err) {
      console.debug('[WaitingOnUser] A listener failed:', err instanceof Error ? err.message : err);
    }
  }
}

/**
 * Note that the session waits on its user. Returns the call that ends the
 * wait, which is safe to make more than once.
 */
export function startWaiting(sessionKey: string, kind: WaitKind, now = Date.now()): EndWait {
  const wait: Wait = { kind, since: now };
  let set = waits.get(sessionKey);
  // A new question takes over from one that went unanswered.
  unanswered.delete(sessionKey);
  if (!set) {
    set = new Set();
    waits.set(sessionKey, set);
  }
  set.add(wait);
  notify(sessionKey, true);

  let ended = false;
  return (timedOut = false) => {
    if (ended) return;
    ended = true;
    const current = waits.get(sessionKey);
    if (!current?.delete(wait)) return;
    if (current.size > 0) return;
    waits.delete(sessionKey);
    if (timedOut) {
      unanswered.set(sessionKey, wait);
      return;
    }
    notify(sessionKey, false);
  };
}

/**
 * The user did something in the session's chat or thread: a question that
 * went unanswered there has been seen.
 */
export function noteUserActivity(sessionKey: string): void {
  if (!unanswered.delete(sessionKey)) return;
  if ((waits.get(sessionKey)?.size ?? 0) === 0) notify(sessionKey, false);
}

/** Run `work` as a wait on the user, ending the wait however it ends. */
export async function whileWaiting<T>(sessionKey: string, kind: WaitKind, work: () => Promise<T>): Promise<T> {
  const end = startWaiting(sessionKey, kind);
  try {
    return await work();
  } finally {
    end();
  }
}

/**
 * The session's oldest wait on its user, if it has one: an open one, or else
 * one that timed out and hasn't been seen (`unanswered`).
 */
export function waitingOn(sessionKey: string): { kind: WaitKind; since: number; unanswered?: true } | undefined {
  const set = waits.get(sessionKey);
  if (!set || set.size === 0) {
    const missed = unanswered.get(sessionKey);
    return missed ? { kind: missed.kind, since: missed.since, unanswered: true } : undefined;
  }
  let oldest: Wait | undefined;
  for (const wait of set) if (!oldest || wait.since < oldest.since) oldest = wait;
  return oldest ? { kind: oldest.kind, since: oldest.since } : undefined;
}

/** When the session's last wait started, of the ones `waitingOn` looks at. */
export function newestWait(sessionKey: string): number | undefined {
  const set = waits.get(sessionKey);
  if (!set || set.size === 0) return unanswered.get(sessionKey)?.since;
  return Math.max(...[...set].map(({ since }) => since));
}

export function isWaitingOnUser(sessionKey: string): boolean {
  return (waits.get(sessionKey)?.size ?? 0) > 0 || unanswered.has(sessionKey);
}

/**
 * Be told when a session starts waiting on its user, also on one thing more, and
 * when it stops (no wait left). Returns the call that stops telling.
 */
export function onWaitingChange(listener: (sessionKey: string, waiting: boolean) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Test hook: forget every wait and listener. */
export function resetWaitingForTest(): void {
  waits.clear();
  unanswered.clear();
  listeners.clear();
}
