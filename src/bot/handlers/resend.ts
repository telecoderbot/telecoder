/**
 * "↩️ Send it again" under a message that never reached Claude.
 *
 * Two things leave a message undelivered with nothing wrong with the message
 * itself: the memory guard dropped it (memory was tight, and the chat said
 * drop or nobody answered in time), or the turn failed before the prompt went
 * in (claude's input box didn't take it, never appeared, or an earlier turn
 * was still running; see claude/undelivered.ts). Retyping it from a phone is
 * the chore this button saves: what went to Claude is kept here, the button
 * carries a short id (callback_data holds 64 bytes), and a tap sends it down
 * the path it came by. That includes the guard, so a machine still short of
 * memory asks again, now with someone there to answer. The guard's notice is
 * deleted on the tap, since it has nothing left to say; an error stays, marked
 * as sent again.
 *
 * An upload is kept as the note it became plus the paths of its images, which
 * stay in the project's uploads folder: a tap re-reads them rather than this
 * holding their bytes for a day.
 *
 * Kept a day, in memory: a chat nobody answered for ten minutes may be back
 * hours later, and a restart forgets it, which the tap says.
 */

import type { Context } from 'grammy';
import { randomBytes } from 'crypto';
import { getAdminIds } from '../../utils/admins.js';
import { getSessionKeyFromCtx } from '../../utils/session-key.js';
import type { ImageAttachment } from '../../providers/types.js';

const PREFIX = 'rsd:';
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 64;
export const RESEND_LABEL = '↩️ Send it again';

/** What a resend sends, and down which path. */
export interface Resendable {
  /** The text that goes to Claude: a typed message, a transcript, or the note an upload became. */
  prompt: string;
  /** An upload's turn: the note goes with its images, without the typed path's extras. */
  upload?: boolean;
  /** Where an upload's images were saved, attached again on a resend. */
  imagePaths?: string[];
}

interface Kept extends Resendable {
  sessionKey: string;
  /** Who sent it. In a group, a bystander's tap shouldn't send someone else's message. */
  senderId?: number;
  /** Delete the notice on the tap rather than mark it as sent again. */
  deleteNotice?: boolean;
  createdAt: number;
}

export type ResendKeyboard = { inline_keyboard: { text: string; callback_data: string }[][] };

const store = new Map<string, Kept>();

function prune(): void {
  const cutoff = Date.now() - TTL_MS;
  for (const [id, entry] of store) if (entry.createdAt < cutoff) store.delete(id);
  // Oldest first: Map keeps insertion order.
  for (const id of store.keys()) {
    if (store.size <= MAX_ENTRIES) break;
    store.delete(id);
  }
}

/** Keep `item` for a resend and return the keyboard that offers it. `deleteNotice` takes the message it sits under away on the tap. */
export function resendKeyboard(
  sessionKey: string,
  item: Resendable,
  senderId?: number,
  { deleteNotice = false }: { deleteNotice?: boolean } = {},
): ResendKeyboard {
  prune();
  const id = randomBytes(6).toString('base64url');
  store.set(id, { ...item, sessionKey, senderId, deleteNotice, createdAt: Date.now() });
  return { inline_keyboard: [[{ text: RESEND_LABEL, callback_data: `${PREFIX}${id}` }]] };
}

/** Forget every kept message. For tests. */
export function clearKeptMessages(): void {
  store.clear();
}

export function isResendCallback(data: string): boolean {
  return data.startsWith(PREFIX);
}

export async function handleResendCallback(ctx: Context): Promise<void> {
  const data = ctx.callbackQuery?.data;
  if (!data?.startsWith(PREFIX)) return;
  const id = data.slice(PREFIX.length);

  const entry = store.get(id);
  const keyInfo = getSessionKeyFromCtx(ctx);
  if (!entry || Date.now() - entry.createdAt > TTL_MS || keyInfo?.sessionKey !== entry.sessionKey) {
    store.delete(id);
    await ctx.answerCallbackQuery({ text: 'That message is no longer kept. Send it again by hand.' }).catch(() => {});
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    return;
  }
  const tapper = ctx.from?.id;
  if (entry.senderId !== undefined && tapper !== entry.senderId && !(tapper !== undefined && getAdminIds().includes(tapper))) {
    await ctx.answerCallbackQuery({ text: 'Only whoever sent it can send it again.' }).catch(() => {});
    return;
  }
  store.delete(id);
  const { sessionKey, prompt } = entry;

  await ctx.answerCallbackQuery({ text: 'Sending…' }).catch(() => {});
  // Either way the button goes with it, so the message can't go twice.
  const deleted = entry.deleteNotice === true && await ctx.deleteMessage().then(() => true, () => false);
  if (!deleted) await markSentAgain(ctx);

  // Lazy: the turn runner and the upload path import this file.
  const { requireSession, runQueuedTurn } = await import('./message/shared.js');
  if (!await requireSession(ctx, sessionKey)) return;

  if (entry.upload) {
    const { imageAttachment, runUploadTurn } = await import('./photo.handler.js');
    let images: ImageAttachment[] | undefined;
    try {
      images = entry.imagePaths?.map(imageAttachment);
    } catch {
      await ctx.reply('❌ The files that message carried are gone from the uploads folder, so it can\'t be sent again. Send them again by hand.');
      return;
    }
    await runUploadTurn(ctx, sessionKey, prompt, images?.length ? images : undefined);
    return;
  }
  const { runTurn } = await import('./message/turn-runner.js');
  await runQueuedTurn(ctx, sessionKey, prompt, 'Resend', () => runTurn(ctx, sessionKey, prompt));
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
