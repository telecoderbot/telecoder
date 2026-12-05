/**
 * "↩️ Send it again" under a message the memory guard dropped.
 *
 * When memory is tight and the chat drops the message, or nobody answers the
 * guard's question in time, the message never reached Claude. Retyping it
 * from a phone is the chore this button saves: the text is kept here, the
 * button carries a short id (callback_data holds 64 bytes), and a tap sends
 * the text down the same path a typed message takes. That includes the guard,
 * so a machine still short of memory asks again, now with someone there to
 * answer.
 *
 * Kept a day, in memory: a chat nobody answered for ten minutes may be back
 * hours later, and a restart forgets it, which the tap says.
 */

import type { Context } from 'grammy';
import { randomBytes } from 'crypto';
import { getAdminIds } from '../../utils/admins.js';
import { getSessionKeyFromCtx } from '../../utils/session-key.js';

const PREFIX = 'rsd:';
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 64;
export const RESEND_LABEL = '↩️ Send it again';

interface Dropped {
  text: string;
  sessionKey: string;
  /** Who sent it. In a group, a bystander's tap shouldn't send someone else's message. */
  senderId?: number;
  createdAt: number;
}

const store = new Map<string, Dropped>();

function prune(): void {
  const cutoff = Date.now() - TTL_MS;
  for (const [id, entry] of store) if (entry.createdAt < cutoff) store.delete(id);
  // Oldest first: Map keeps insertion order.
  for (const id of store.keys()) {
    if (store.size <= MAX_ENTRIES) break;
    store.delete(id);
  }
}

/** Keep `text` for a resend and return the keyboard that offers it. */
export function resendKeyboard(sessionKey: string, text: string, senderId?: number): { inline_keyboard: { text: string; callback_data: string }[][] } {
  prune();
  const id = randomBytes(6).toString('base64url');
  store.set(id, { text, sessionKey, senderId, createdAt: Date.now() });
  return { inline_keyboard: [[{ text: RESEND_LABEL, callback_data: `${PREFIX}${id}` }]] };
}

/** Forget every kept message. For tests. */
export function clearDroppedMessages(): void {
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
  const { sessionKey, text } = entry;

  await ctx.answerCallbackQuery({ text: 'Sending…' }).catch(() => {});
  const notice = ctx.callbackQuery?.message && 'text' in ctx.callbackQuery.message ? ctx.callbackQuery.message.text : undefined;
  try {
    // The edit takes the button down with it, so the message can't go twice.
    if (notice) await ctx.editMessageText(`${notice}\n\n↩️ Sent again.`);
    else await ctx.editMessageReplyMarkup({ reply_markup: undefined });
  } catch {
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
  }

  // Lazy: the turn runner imports this file.
  const { requireSession, runQueuedTurn } = await import('./message/shared.js');
  const { runTurn } = await import('./message/turn-runner.js');
  if (!await requireSession(ctx, sessionKey)) return;
  await runQueuedTurn(ctx, sessionKey, text, 'Resend', () => runTurn(ctx, sessionKey, text));
}
