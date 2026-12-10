/**
 * Entry point for ordinary (non-command) Telegram messages, plus the public
 * surface of the message-handling domain.
 *
 * `handleMessage` decides what a message *is* — a reply to a ForceReply
 * prompt, a pending branch to offer, or a prompt for the agent — and hands off to the module that owns that flow. The domains
 * live in `./message/`:
 *
 *   shared.ts      helpers every entry point needs (session, topic, queueing)
 *   turn-runner.ts running a prompt through a provider; all turn entry points
 *   turn-notify.ts what gets posted after a turn: catch-up relay + notices
 *   replies.ts     the ForceReply answer handlers
 *
 * Re-exports below keep the import path stable for bot.ts and the other
 * consumers that predate the split.
 */

import { Context } from 'grammy';
import { isDuplicate, markProcessed } from '../../telegram/deduplication.js';
import { isStaleMessage } from '../middleware/stale-filter.js';
import { isClaudeCommand, nativeCommandIn, stripCommandBotMention } from '../../claude/command-parser.js';
import { offerPendingBranchIfAny } from './branch.handler.js';
import { offerCommandFix } from './command-fallback.js';
import { getSessionKeyFromCtx } from '../../utils/session-key.js';
import { fireAutoTopic, requireSession, runQueuedTurn } from './message/shared.js';
import { runTurn } from './message/turn-runner.js';
import { handleDirReply } from './message/replies.js';
import { repliedForceReplyFlow } from '../../telegram/force-reply-tracker.js';

export { closeTurn, relayCatchUpIfMissed } from './message/turn-notify.js';
export { runQueuedTurn } from './message/shared.js';
export { dispatchPromptFromCallback } from './message/turn-runner.js';

export async function handleMessage(ctx: Context): Promise<void> {
  const rawText = ctx.message?.text;
  if (!rawText) return;

  // In group chats Telegram appends `@BotName` to slash commands
  // (`/compact@MyBot`). Strip it so command detection below — and native
  // slash commands forwarded to the agent, like /compact — see a clean token
  // rather than one the PTY TUI would type verbatim. No-op for ordinary text.
  await deliver(ctx, stripCommandBotMention(rawText), false);
}

/**
 * `/cc <command>`: Claude Code's own command of that name, typed at it as if
 * the bot had no command called the same. `/cc model` opens the picker the
 * bot's `/model` stands in front of, and `/cc usage` the dialog behind the
 * bot's `/usage`. From there it is a prompt like any
 * other slash command the bot passes on: it waits its turn, and its dialog
 * comes to the chat as buttons.
 */
export async function handleNativeCommand(ctx: Context): Promise<void> {
  const rawText = ctx.message?.text;
  if (!rawText) return;

  const command = nativeCommandIn(rawText);
  if (!command) {
    await ctx.reply(
      'Name the Claude Code command to run, as in /cc model or /cc usage.\n\n'
      + "It is for the commands a bot command of the same name hides. Claude Code's "
      + 'other commands work by typing them as they are.',
    );
    return;
  }
  await deliver(ctx, command, true);
}

/**
 * `text`, a Claude Code command, to Claude Code as the sender's own message:
 * for a bot command that hands some of its input on, as /loop does what only
 * Claude Code's /loop can.
 */
export async function deliverToClaudeCode(ctx: Context, text: string): Promise<void> {
  await deliver(ctx, text, true);
}

/**
 * Take `text` through to the agent. `native` marks text that is a Claude Code
 * command by the sender's own word (`/cc`), so it is neither checked for a
 * typo of a bot command nor read as one.
 */
async function deliver(ctx: Context, text: string, native: boolean): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  const messageId = ctx.message?.message_id;
  const messageDate = ctx.message?.date;

  if (!keyInfo || !messageId || !messageDate) return;
  const { sessionKey } = keyInfo;

  // Filter stale messages (sent before bot started)
  if (isStaleMessage(messageDate)) {
    console.log(`[Message] Ignoring stale message ${messageId} from before bot start`);
    return;
  }

  // Check for duplicate messages (Telegram retries)
  if (isDuplicate(messageId)) {
    console.log(`[Message] Ignoring duplicate message ${messageId}`);
    return;
  }
  markProcessed(messageId);

  // An answer to one of the bot's ForceReply prompts goes to the flow that asked.
  const flow = repliedForceReplyFlow(ctx);
  if (flow === 'dir') {
    await handleDirReply(ctx, sessionKey, text);
    return;
  }

  // A slash command the bot didn't register is on its way to Claude as a
  // prompt. If it looks like a typo of a bot command, and Claude Code doesn't
  // know it either, offer the likely commands instead.
  if (!native && await offerCommandFix(ctx, sessionKey, text)) {
    return;
  }

  // Skip if this is a Claude command (handled by command handler)
  if (!native && isClaudeCommand(text)) {
    return;
  }

  // If a /branch from another bot is sitting in our pending-branches file, the
  // user's first non-command message triggers the accept/decline prompt and
  // gets held back. /branchaccept and /branchdecline (handled above as commands) bypass
  // this — slash commands route to the command handler, not handleMessage.
  if (await offerPendingBranchIfAny(ctx)) {
    return;
  }

  // Check for active session — falls back to disk if the bot restarted recently.
  if (!await requireSession(ctx, sessionKey)) return;

  fireAutoTopic(ctx, sessionKey, text);

  // Queue the request - process one at a time per session
  await runQueuedTurn(ctx, sessionKey, text, 'Message', () =>
    runTurn(ctx, sessionKey, text),
  );
}
