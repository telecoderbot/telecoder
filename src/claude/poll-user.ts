/**
 * Pending-poll registry for telecoder_poll_user MCP tool.
 *
 * Mirrors ask-user.ts but uses Telegram polls instead of inline keyboards —
 * better for group decisions, vote counts, or multi-select. Telegram polls
 * MUST be non-anonymous for us to receive poll_answer events; anonymous
 * polls only emit aggregate "poll" updates with no per-user trigger.
 *
 * Resolves on the first poll_answer (multi-select captures the snapshot at
 * that moment). Users can change votes afterward but we've already returned.
 */

import { noteAwaitingUser, questionTimeoutMs } from './ask-user.js';
import type { EndWait } from './waiting-on-user.js';

interface PendingPollEntry {
  resolve: (answer: PollAnswer | null) => void;
  timer: NodeJS.Timeout;
  optionLabels: string[];
  allowsMultiple: boolean;
  sessionKey?: string;
  /** Ends the session's wait on the user (waiting-on-user.ts). */
  endWait: EndWait;
}

export interface PollAnswer {
  /** Labels of the option(s) the user selected. */
  labels: string[];
  /** Zero-based indices into the options array. */
  indices: number[];
}

const pending: Map<string, PendingPollEntry> = new Map();

function clearPending(pollId: string, timedOut = false): PendingPollEntry | undefined {
  const entry = pending.get(pollId);
  if (!entry) return undefined;
  pending.delete(pollId);
  clearTimeout(entry.timer);
  entry.endWait(timedOut);
  return entry;
}

/**
 * Register a pending poll keyed by Telegram's poll_id (returned from
 * bot.api.sendPoll). The poll_id is unique per poll instance and what
 * arrives back on poll_answer updates. `since` is for one that was open
 * before the bot restarted.
 */
export function createPendingPoll(
  pollId: string,
  optionLabels: string[],
  allowsMultiple: boolean,
  sessionKey?: string,
  timeoutMs: number = questionTimeoutMs(),
  since?: number,
): Promise<PollAnswer | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const entry = clearPending(pollId, true);
      if (entry) entry.resolve(null);
    }, timeoutMs);
    pending.set(pollId, {
      resolve, timer, optionLabels, allowsMultiple, sessionKey,
      endWait: sessionKey ? noteAwaitingUser(sessionKey, 'poll', since) : () => {},
    });
  });
}

/** The session a poll was asked in, while its vote is waited on. */
export function getPollSession(pollId: string): string | undefined {
  return pending.get(pollId)?.sessionKey;
}

/** Stop waiting for a vote: its promise never settles. */
export function withdrawPendingPoll(pollId: string): void {
  clearPending(pollId);
}

/**
 * Resolve a pending poll with the user's selected option indices.
 * Returns true if a pending entry existed for the poll_id.
 */
export function resolvePendingPoll(pollId: string, optionIndices: number[]): boolean {
  const entry = clearPending(pollId);
  if (!entry) return false;
  const labels = optionIndices
    .map((i) => entry.optionLabels[i])
    .filter((l): l is string => l !== undefined);
  entry.resolve({ labels, indices: optionIndices });
  return true;
}
