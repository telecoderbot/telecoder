/**
 * A vote in a poll Claude is waiting on (telecoder_poll_user).
 *
 * Telegram reports a vote without saying in which chat, and grammY leaves the
 * voter out of `ctx.from`, so the auth and role gates can't judge it: every vote
 * was turned away as coming from nobody. The poll knows its chat, and from there
 * the rule is that of a question with buttons: whoever may tap one may vote.
 */

import type { Context } from 'grammy';
import { getPollSession, resolvePendingPoll } from '../../claude/poll-user.js';
import { parseSessionKey } from '../../utils/session-key.js';
import { isAllowedUser } from '../../utils/user-roster.js';
import { resolveRole } from '../access/group-access.js';

function mayAnswer(chatId: number, userId: number): boolean {
  return chatId > 0 ? isAllowedUser(userId) : resolveRole(chatId, userId) !== 'spectator';
}

export async function handlePollVote(ctx: Context): Promise<void> {
  const vote = ctx.pollAnswer;
  // Not one of ours, or nobody waits for it any more.
  const sessionKey = vote && getPollSession(vote.poll_id);
  if (!sessionKey || !vote.user) return;
  if (mayAnswer(parseSessionKey(sessionKey).chatId, vote.user.id)) resolvePendingPoll(vote.poll_id, vote.option_ids);
}
