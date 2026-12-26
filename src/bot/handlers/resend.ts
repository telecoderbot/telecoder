/**
 * "↩️ Send it again" under a message that never reached Claude.
 *
 * Two things leave a message undelivered with nothing wrong with the message
 * itself: the memory guard dropped it (memory was tight, and the chat said
 * drop or nobody answered in time), or the turn failed before the prompt went
 * in (claude's input box didn't take it, never appeared, or an earlier turn
 * was still running; see claude/undelivered.ts). Retyping it from a phone is
 * the chore this button saves: what went to Claude is kept (kept-buttons.ts),
 * and a tap sends it again (turns.ts). That includes the guard, so a machine
 * still short of memory asks again, now with someone there to answer.
 * The guard's notice is deleted on the tap, since it has nothing left to say; an
 * error stays, marked as sent again.
 *
 * An upload is kept as the note it became, which names its files by their path
 * in the project's uploads folder.
 *
 * Kept a day: a chat nobody answered for ten minutes may be back hours later.
 */

import * as fs from 'fs';
import type { Context } from 'grammy';
import { z } from 'zod';
import { getAdminIds } from '../../utils/admins.js';
import { keptButtons } from '../../utils/kept-buttons.js';
import { getSessionKeyFromCtx } from '../../utils/session-key.js';
import { journalOfUpdate } from '../inbox.js';
import { requireSession } from './session-guard.js';

const PREFIX = 'rsd:';
export const RESEND_LABEL = '↩️ Send it again';

const resendableSchema = z.object({
  /** The text that goes to Claude: a typed message, a transcript, or the note an upload became. */
  prompt: z.string(),
  /** Where an upload's images were saved. A resend needs them there still. */
  imagePaths: z.array(z.string()).optional(),
});

/** What a resend sends. */
export type Resendable = z.infer<typeof resendableSchema>;

const keptSchema = resendableSchema.extend({
  sessionKey: z.string(),
  /** Who sent it. In a group, a bystander's tap shouldn't send someone else's message. */
  senderId: z.number().optional(),
  /** Delete the notice on the tap rather than mark it as sent again. */
  deleteNotice: z.boolean().optional(),
});

export type ResendKeyboard = { inline_keyboard: { text: string; callback_data: string }[][] };

const kept = keptButtons('resends', keptSchema, { ttlMs: 24 * 60 * 60 * 1000, max: 64 });

/** Keep `item` for a resend and return the keyboard that offers it. `deleteNotice` takes the message it sits under away on the tap. */
export function resendKeyboard(
  sessionKey: string,
  item: Resendable,
  senderId?: number,
  { deleteNotice = false }: { deleteNotice?: boolean } = {},
): ResendKeyboard {
  const id = kept.keep({ ...item, sessionKey, senderId, deleteNotice });
  return { inline_keyboard: [[{ text: RESEND_LABEL, callback_data: `${PREFIX}${id}` }]] };
}

/** Forget every kept message. For tests. */
export function clearKeptMessages(): void {
  kept.clear();
}

export async function handleResendCallback(ctx: Context): Promise<void> {
  const data = ctx.callbackQuery?.data;
  if (!data?.startsWith(PREFIX)) return;
  const id = data.slice(PREFIX.length);

  // The tap is in the inbox until its turn is over. One that a restart cuts off in
  // here is handled again, from where it was.
  const journal = journalOfUpdate(ctx.update);
  const entry = await journal.step('kept', () => kept.get(id));
  const keyInfo = getSessionKeyFromCtx(ctx);
  if (!entry || keyInfo?.sessionKey !== entry.sessionKey) {
    kept.drop(id);
    await ctx.answerCallbackQuery({ text: 'That message is no longer kept. Send it again by hand.' }).catch(() => {});
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    return;
  }
  const tapper = ctx.from?.id;
  if (entry.senderId !== undefined && tapper !== entry.senderId && !(tapper !== undefined && getAdminIds().includes(tapper))) {
    await ctx.answerCallbackQuery({ text: 'Only whoever sent it can send it again.' }).catch(() => {});
    return;
  }
  kept.drop(id);
  const { sessionKey, prompt, imagePaths } = entry;

  await ctx.answerCallbackQuery({ text: 'Sending…' }).catch(() => {});
  // Either way the button goes with it, so the message can't go twice.
  await journal.step('shown', async () => {
    const deleted = entry.deleteNotice === true && await ctx.deleteMessage().then(() => true, () => false);
    if (!deleted) await markSentAgain(ctx);
  });

  if (!await requireSession(ctx, sessionKey)) return;
  if (imagePaths?.some((file) => !fs.existsSync(file))) {
    await ctx.reply('❌ The files that message carried are gone from the uploads folder, so it can\'t be sent again. Send them again by hand.');
    return;
  }
  // Lazy: turns.ts puts this button under what it couldn't deliver.
  const { startTurn } = await import('../turns.js');
  await startTurn(ctx, sessionKey, { prompt, label: 'Resend', imagePaths });
}

async function markSentAgain(ctx: Context): Promise<void> {
  const message = ctx.callbackQuery?.message;
  const notice = message && 'text' in message ? message.text : undefined;
  try {
    if (notice) await ctx.editMessageText(`${notice}\n\n↩️ Sent again.`);
    else await ctx.editMessageReplyMarkup({ reply_markup: undefined });
  } catch {
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
  }
}
