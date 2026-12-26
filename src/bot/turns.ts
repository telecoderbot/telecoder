/**
 * Running a turn: a prompt goes to Claude, and what comes of it goes in the chat.
 *
 * A turn can start with a typed message, a voice note, an upload, a tap on a
 * suggestion or on ↩️ Send it again, or a schedule. What starts it makes a
 * `TurnSpec` of it, and from there on they all run here, the same way.
 */

import type { Context } from 'grammy';
import { turnErrorReply } from '../claude/claude-auth.js';
import { unansweredDialogNotice } from '../claude/dialog-left-open.js';
import { guardSpawn } from '../claude/memory-guard.js';
import { queueRequest, setAbortController } from '../claude/request-queue.js';
import { isUndelivered } from '../claude/undelivered.js';
import { sendToAgent } from '../providers/provider-router.js';
import { messageSender } from '../telegram/message-sender.js';
import { turnCallbacks } from '../telegram/turn-callbacks.js';
import type { SessionKey } from '../utils/session-key.js';
import { closeTurn, relayCatchUpIfMissed } from './handlers/message/turn-notify.js';
import { resendKeyboard, type ResendKeyboard } from './handlers/resend.js';
import { itemOf, noteOn } from './inbox.js';

export interface TurnSpec {
  /** What Claude is sent. An upload's files are in it by the paths they were saved at, which is what attaches an image. */
  prompt: string;
  /** What started the turn, for the log. */
  label: string;
  /** The images among those files. A resend has to find them still there. */
  imagePaths?: string[];
  /** Started by a schedule, so nobody may be there to answer or to tap anything. */
  scheduled?: boolean;
}

/**
 * Run a turn, behind any other in its session, and say in the chat what went
 * wrong if it fails. Resolves once it's over, to the error if there was one.
 *
 * "Queue cleared" is how a turn that was still waiting ends on /cancel, which
 * has said so itself.
 */
export async function startTurn(ctx: Context, sessionKey: SessionKey, spec: TurnSpec): Promise<Error | undefined> {
  try {
    await queueRequest(sessionKey, spec.scheduled ? `[scheduled] ${spec.prompt}` : spec.prompt, async () => {
      // From here the turn is what's left of it, and it no longer waits for one.
      noteOn(itemOf(ctx.update), { started: true });
      await runTurn(ctx, sessionKey, spec);
    });
    return undefined;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    if (error.message === 'Queue cleared') return undefined;
    await reportFailure(ctx, sessionKey, spec, error);
    return error;
  }
}

async function runTurn(ctx: Context, sessionKey: SessionKey, spec: TurnSpec): Promise<void> {
  const { prompt, scheduled = false } = spec;
  if (!scheduled && !await passesGuard(ctx, sessionKey, spec)) return;
  const startedAt = Date.now();

  // The prompt is shown again at the bottom of the action log, which pushes the
  // message it came in off screen.
  await messageSender.startStreaming(ctx, prompt);
  // Before the provider is called, so /cancel can always reach the turn.
  const abortController = new AbortController();
  setAbortController(sessionKey, abortController);

  try {
    const response = await sendToAgent(sessionKey, prompt, {
      ...turnCallbacks(ctx, sessionKey),
      abortController,
      telegramCtx: ctx,
    });
    await messageSender.finishStreaming(ctx, response.text, {
      nextPromptSuggestion: scheduled ? undefined : response.nextPromptSuggestion,
    });
    await relayCatchUpIfMissed(ctx, sessionKey, response);
    // Editing the live message notifies nobody, so a turn that took long says it's done.
    await messageSender.sendCompletionNotification(ctx, Date.now() - startedAt);
    // The short form for a schedule: it can fire every minute, and the whole
    // block under each fire would outweigh the result it closes.
    await closeTurn(ctx, sessionKey, response, prompt, { brief: scheduled });
  } catch (error) {
    // Or the spinner would go on for ever.
    await messageSender.cancelStreaming(ctx, error as Error);
    throw error;
  }
}

/** Offers to send the turn's prompt again, to whoever sent it. */
function resendButton(ctx: Context, sessionKey: SessionKey, spec: TurnSpec, deleteNotice = false): ResendKeyboard {
  const { prompt, imagePaths } = spec;
  return resendKeyboard(sessionKey, { prompt, ...(imagePaths?.length ? { imagePaths } : {}) }, ctx.from?.id, { deleteNotice });
}

/**
 * Whether the turn may go ahead. A message that would start a new claude on a
 * machine short of memory is held until the chat says so (memory-guard.ts); one
 * to a running claude passes straight through. One the guard drops gets a button
 * that sends it again, so nobody has to retype it.
 */
async function passesGuard(ctx: Context, sessionKey: SessionKey, spec: TurnSpec): Promise<boolean> {
  const guard = await guardSpawn(ctx, sessionKey);
  if (guard.proceed) return true;
  await ctx.reply(guard.message, { reply_markup: resendButton(ctx, sessionKey, spec, true) });
  return false;
}

/**
 * Say in the chat that the turn failed. When the prompt never reached Claude
 * (claude/undelivered.ts), the reply offers to send it again. A schedule sends
 * its own again the next time.
 */
async function reportFailure(ctx: Context, sessionKey: SessionKey, spec: TurnSpec, error: Error): Promise<void> {
  const offer = isUndelivered(error) && !spec.scheduled
    ? { reply_markup: resendButton(ctx, sessionKey, spec) }
    : undefined;
  // A dialog nobody answered is a pause, and the dialog's own message says
  // so. An `❌ Error` beside it read as if something had broken.
  const unanswered = unansweredDialogNotice(error);
  if (unanswered) {
    console.warn(`[${spec.label}] ${sessionKey}: stopped waiting on a dialog nobody answered`);
    if (unanswered.reply) await ctx.reply(unanswered.reply, offer);
    return;
  }
  console.error(`[${spec.label}] Turn failed:`, error);
  // An auth failure gets a reply saying how to sign in rather than the
  // CLI's own "Please run /login", which nobody can do from a phone.
  await ctx.reply(turnErrorReply(error), offer);
}
