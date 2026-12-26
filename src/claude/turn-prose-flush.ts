/**
 * Post the assistant prose written so far in this PTY turn as its own message,
 * so a question that follows it doesn't arrive ahead of its own reasoning.
 *
 * Two things ask a question partway through a turn: the bot's own ask_user
 * tools (mcp-bridge.ts) and a dialog Claude Code opens, which reaches the chat
 * as buttons (modal-relay.ts). Both flush here first.
 *
 * Reads the same JSONL the end-of-turn path reads, subtracts whatever an
 * earlier flush in this turn already sent, and records the new high-water mark
 * for stripDeliveredPrefix to remove at end-of-turn (turn-prose.ts).
 *
 * Best-effort throughout: no claude session id yet, an unreadable log, or a
 * failed send all just mean the prose stays where it was. The question still
 * goes out.
 */

import type { Context } from 'grammy';
import { uninterrupted, type Journal } from './journal.js';
import { sessionManager } from './session-manager.js';
import { readLastAssistantTurnText } from './session-jsonl.js';
import { deliveredProse, recordDeliveredProse, stripDeliveredPrefix } from './turn-prose.js';
import type { RelayHooks } from './modal-relay.js';

/** `journal` is the turn's. */
export async function flushTurnProse(
  sessionKey: string,
  journal: Journal,
  ctx: Context,
  messageSender: { sendMessage(ctx: Context, text: string): Promise<number | null> },
): Promise<void> {
  try {
    const botSession = sessionManager.getSession(sessionKey);
    if (!botSession?.claudeSessionId) return;

    const soFar = readLastAssistantTurnText(botSession.workingDirectory, botSession.claudeSessionId);
    if (!soFar) return;

    const fresh = stripDeliveredPrefix(soFar, deliveredProse(journal)).trim();
    if (!fresh) return;

    await uninterrupted(async () => {
      await messageSender.sendMessage(ctx, fresh);
      recordDeliveredProse(journal, soFar);
    });
  } catch (err) {
    console.debug('[TurnProse] Prose flush skipped:', err instanceof Error ? err.message : err);
  }
}

/** The part of the message sender a relayed dialog needs. */
export interface DialogChat {
  sendMessage(ctx: Context, text: string): Promise<number | null>;
  noteQuestionPosted(ctx: Context, sessionKey: string): Promise<void>;
  noteQuestionAnswered(ctx: Context, sessionKey: string): Promise<void>;
}

/**
 * What a dialog relayed to the chat means for the turn's own messages there.
 *
 * The dialog is posted under the turn's live message. The bot's ask_user
 * tools have always dealt with that (mcp-bridge.ts); a dialog of Claude
 * Code's did not, so what Claude wrote to set up a plan or a question sat in
 * the live message above it, and the turn's final answer was edited in up
 * there as well, with the answered dialog still the last thing in the chat.
 * So, as for ask_user: the prose so far goes out above the dialog, the dialog
 * counts as a post, which sends the final answer to the bottom, and the
 * action log starts again under the answer.
 *
 * `flushes` says whether the turn's prose may be posted now. It may not
 * before the prompt is submitted, when the log's last turn is the one before
 * and already delivered, nor in a turn claude started itself, which is
 * delivered whole when it closes.
 */
export function dialogHooks(opts: {
  sessionKey: string;
  /** The turn's. */
  journal: Journal;
  ctx: Context;
  flushes: () => boolean;
  chat: () => Promise<DialogChat>;
}): RelayHooks {
  const { sessionKey, journal, ctx } = opts;
  return {
    beforePost: async () => {
      if (opts.flushes()) await flushTurnProse(sessionKey, journal, ctx, await opts.chat());
    },
    posted: async () => (await opts.chat()).noteQuestionPosted(ctx, sessionKey),
    settled: async () => (await opts.chat()).noteQuestionAnswered(ctx, sessionKey),
  };
}
