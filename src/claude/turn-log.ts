/**
 * A line in the log for every turn that is over: which one it was, how it ended and
 * how long it took. A turn that goes well leaves nothing else to look back on, since
 * what it had on disk goes when it ends (bot/inbox.ts).
 *
 * What was said in it stays out, because the log is copied around when something is
 * looked into. Claude Code's own log has it, under the conversation named here.
 */

import { formatDuration } from '../utils/agent-timer.js';

export interface EndedTurn {
  sessionKey: string;
  /** Which of the chat's turns: `message 9321`, `scheduled turn`. */
  turn: string;
  /** `done`, `stopped`, `failed (ClaudeApiError)`. */
  ended: string;
  /** How long it took, unless it never began. */
  tookMs?: number;
  /** What else there is to know about it, each in a few words. */
  notes?: string[];
  claudeSessionId?: string;
}

export function logTurn({ sessionKey, turn, ended, tookMs, notes = [], claudeSessionId }: EndedTurn): void {
  const took = tookMs === undefined ? '' : ` after ${formatDuration(Math.max(0, tookMs))}`;
  // The first part of the id is enough to find the conversation by.
  const conversation = claudeSessionId ? [`conversation ${claudeSessionId.slice(0, 8)}`] : [];
  console.log(`[Turns] ${[`${sessionKey}: ${turn} ${ended}${took}`, ...notes, ...conversation].join(', ')}`);
}
