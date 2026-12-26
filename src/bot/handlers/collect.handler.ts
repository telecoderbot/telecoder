/**
 * /collect: gather messages from anywhere, then send them to Claude as one.
 *
 * Forwards picked together already go as one (middleware/text-collector.ts),
 * but forwards from several chats are several trips: forward from one chat, go
 * to the next, forward again, with minutes between them. No wait catches that,
 * so /collect opens a collection instead. Until it's sent, everything its owner
 * sends in the thread goes into it, forwarded or typed, files and voice notes
 * too, and a status message at the bottom of the chat counts it and carries the
 * Send and Discard buttons. Send puts the lot through the chain again as one
 * message carrying the rest in `bundle`, so it waits behind a running turn
 * with the usual buttons and goes to Claude through handlers/bundle.handler.ts.
 *
 * Nothing goes by itself: a collection waits for Send however long that
 * takes, and it's kept on disk, so a restart doesn't lose it.
 *
 * Commands go past it, so /cancel and the rest still work. So does an answer
 * to something: a reply to an open question, a secret being asked for, a reply
 * to one of the bot's prompts. Only the owner's messages are collected, so in
 * a group the others carry on as usual.
 *
 * The command and the buttons sit ahead of sequentialize: starting or sending a
 * collection shouldn't wait for a turn to end, and what Send puts through waits
 * its turn anyway. The middleware sits behind the collectors, which keep what one
 * person sends and taps in order: what's sent right behind /collect is in it, and
 * what's sent right behind a tap on Send isn't. Their parts go in one by one again.
 * And it sits ahead of the mention gate, since what's collected in a group is for
 * the bot.
 */

import * as path from 'path';
import type { Api, Context, MiddlewareFn } from 'grammy';
import type { InlineKeyboardMarkup, Message, Update } from 'grammy/types';
import { z } from 'zod';
import { BOT_ID } from '../../config.js';
import { isCommand } from '../../claude/command-parser.js';
import { mayBeSecret } from '../../claude/secret-request.js';
import { isOpenQuestionMessage } from '../../claude/typed-answer.js';
import { repliedForceReplyFlow } from '../../telegram/force-reply-tracker.js';
import { isAdmin } from '../../utils/admins.js';
import { ensureStateDir, getStateDir, readJsonFile, writeJsonFile } from '../../utils/json-store.js';
import { sanitizeError } from '../../utils/sanitize.js';
import { getSessionKeyFromCtx, parseSessionKey, type SessionKey } from '../../utils/session-key.js';
import { leading, takenApart, wasSplit } from '../middleware/gathered.js';
import { replayInPlace } from '../middleware/queued-messages.js';
import { isSecondPass } from '../middleware/second-pass.js';

type Sent = NonNullable<Update['message']>;
type MessageUpdate = Update & { message: Sent };

interface Collection {
  sessionKey: SessionKey;
  ownerId: number;
  /** The status message with the buttons, the latest one posted. */
  statusId?: number;
  /** The first one posted. */
  firstStatusId?: number;
  /** What's been collected, whole, since any handler may read any of it. */
  updates: MessageUpdate[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const collectionSchema = z.object({
  sessionKey: z.string(),
  ownerId: z.number(),
  statusId: z.number().optional(),
  firstStatusId: z.number().optional(),
  updates: z.array(z.custom<MessageUpdate>((value) => isRecord(value) && isRecord(value.message))),
});

const COMMAND = /^\/collect(?:@\w+)?(?:\s+|$)/i;

/** How long after the latest message the status moves down below it. */
export const STATUS_REPOST_MS = 1500;

const collections = new Map<SessionKey, Collection>();
const repostTimers = new Map<SessionKey, NodeJS.Timeout>();

function collectionsFile(): string {
  return path.join(getStateDir(), `collections-${BOT_ID}.json`);
}

function save(): void {
  ensureStateDir(getStateDir(), 'Collect');
  writeJsonFile(collectionsFile(), { collections: [...collections.values()] }, 'Collect');
}

/** Pick up the collections a restart left open. */
export function initCollections(): void {
  const schema = z.object({ collections: z.array(collectionSchema) });
  for (const c of readJsonFile(collectionsFile(), schema, 'Collect')?.collections ?? []) {
    collections.set(c.sessionKey, c);
  }
}

/** Forget what's in memory, leaving the file. Test seam, standing in for a restart. */
export function forgetCollections(): void {
  collections.clear();
  for (const timer of repostTimers.values()) clearTimeout(timer);
  repostTimers.clear();
}

/** Whether a message has something in it to collect, as opposed to a service note. */
function hasContent(m: Message): boolean {
  return !!(m.text || m.caption || m.photo || m.document || m.video || m.audio || m.voice
    || m.video_note || m.animation || m.sticker || m.location || m.contact || m.poll || m.venue);
}

/** What a collection holds, in a line. */
export function countLine(updates: MessageUpdate[]): string {
  if (updates.length === 0) return 'Nothing yet.';
  const forwarded = updates.filter((u) => u.message.forward_origin).length;
  const noun = updates.length === 1 ? 'message' : 'messages';
  const fwd = forwarded === 0 ? '' : forwarded === updates.length && updates.length > 1 ? ', all forwarded' : `, ${forwarded} forwarded`;
  return `${updates.length} ${noun} so far${fwd}.`;
}

function statusText(c: Collection): string {
  return '📥 Collecting. Send or forward messages here, from as many chats as you like: '
    + 'they go to Claude as one prompt when you tap Send.\n\n'
    + countLine(c.updates);
}

function statusKeyboard(c: Collection): InlineKeyboardMarkup {
  const n = c.updates.length;
  return {
    inline_keyboard: [[
      { text: n > 0 ? `✅ Send (${n})` : '✅ Send', callback_data: 'collect:send' },
      { text: '🗑 Discard', callback_data: 'collect:discard' },
    ]],
  };
}

/** Take the old status down and post it again below what came in, so the buttons stay in reach. */
async function repostStatus(api: Api, c: Collection): Promise<void> {
  const { chatId, threadId } = parseSessionKey(c.sessionKey);
  const old = c.statusId;
  try {
    const sent = await api.sendMessage(chatId, statusText(c), {
      reply_markup: statusKeyboard(c),
      disable_notification: true,
      ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
    });
    if (collections.get(c.sessionKey) !== c) {
      // Sent or discarded while this was on its way: the new status is stale.
      await api.deleteMessage(chatId, sent.message_id).catch(() => {});
      return;
    }
    c.statusId = sent.message_id;
    c.firstStatusId ??= sent.message_id;
    save();
  } catch (err) {
    console.warn('[Collect] Could not post the status:', sanitizeError(err));
    return;
  }
  if (old !== undefined) await api.deleteMessage(chatId, old).catch(() => {});
}

function scheduleRepost(api: Api, c: Collection): void {
  clearTimeout(repostTimers.get(c.sessionKey));
  repostTimers.set(c.sessionKey, setTimeout(() => {
    repostTimers.delete(c.sessionKey);
    if (collections.get(c.sessionKey) === c) void repostStatus(api, c);
  }, STATUS_REPOST_MS));
}

/** End a collection, leaving `note` where its status was. */
async function close(api: Api, c: Collection, note: string): Promise<void> {
  collections.delete(c.sessionKey);
  clearTimeout(repostTimers.get(c.sessionKey));
  repostTimers.delete(c.sessionKey);
  save();
  if (c.statusId === undefined) return;
  const { chatId } = parseSessionKey(c.sessionKey);
  await api.editMessageText(chatId, c.statusId, note, { reply_markup: { inline_keyboard: [] } })
    .catch((err: unknown) => console.warn('[Collect] Could not update the status:', sanitizeError(err)));
}

/** What a message has for the collection: with /collect itself, what's typed behind it. */
function withoutCommand(m: Sent): Sent {
  if (!m.text || !COMMAND.test(m.text)) return m;
  return { ...m, text: m.text.replace(COMMAND, '').trim(), entities: undefined } as Sent;
}

/** Whether a message is for something further down the chain: a command, or an answer to what was asked there. */
function goesPast(ctx: Context, m: Message, sessionKey: SessionKey): boolean {
  if (repliedForceReplyFlow(ctx) || mayBeSecret(sessionKey, m)) return true;
  if (!m.forward_origin && isCommand(m.text ?? '')) return true;
  const replyTo = m.reply_to_message?.message_id;
  return replyTo !== undefined && isOpenQuestionMessage(m.chat.id, replyTo);
}

/** Into the collection goes everything its owner sends, until it's sent. */
export const collectMessages: MiddlewareFn<Context> = async (ctx, next) => {
  const edited = ctx.editedMessage;
  if (edited) {
    const c = collections.get(getSessionKeyFromCtx({ chat: ctx.chat, message: edited })?.sessionKey ?? '');
    const held = c?.updates.find((u) => u.message.message_id === edited.message_id);
    if (!c || !held) return next();
    // It would take the place of all its parts.
    if (wasSplit(held.message)) return;
    held.message = withoutCommand(edited);
    if (!hasContent(held.message)) {
      c.updates.splice(c.updates.indexOf(held), 1);
      scheduleRepost(ctx.api, c);
    }
    save();
    return;
  }

  const m = ctx.message;
  if (!m || !ctx.from || !hasContent(m) || isSecondPass(ctx.update)) return next();
  const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
  const c = sessionKey ? collections.get(sessionKey) : undefined;
  if (!c || !sessionKey || c.ownerId !== ctx.from.id) return next();
  if (goesPast(ctx, m, sessionKey)) return next();

  const { update_id } = ctx.update;
  c.updates.push(...structuredClone(takenApart(m) as Sent[]).map((message) => ({ update_id, message })));
  save();
  scheduleRepost(ctx.api, c);
};

/** `/collect [text]`: start a collection, the text its first message. */
export async function handleCollect(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  const m = ctx.message;
  if (!keyInfo || !m || !ctx.from) return;
  const { sessionKey } = keyInfo;

  const existing = collections.get(sessionKey);
  if (existing && existing.ownerId !== ctx.from.id) {
    await ctx.reply("📥 Someone else is collecting messages here. Once they've sent or discarded theirs, you can start yours.");
    return;
  }

  const c = existing ?? { sessionKey, ownerId: ctx.from.id, updates: [] };
  const typed = withoutCommand(m);
  if (typed.text) c.updates.push({ update_id: ctx.update.update_id, message: structuredClone(typed) });
  collections.set(sessionKey, c);
  save();
  clearTimeout(repostTimers.get(sessionKey));
  repostTimers.delete(sessionKey);
  await repostStatus(ctx.api, c);
}

/** The Send and Discard buttons. */
export async function handleCollectCallback(ctx: Context): Promise<void> {
  const action = ctx.callbackQuery?.data?.split(':')[1];
  const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
  const c = sessionKey ? collections.get(sessionKey) : undefined;
  const tapped = ctx.callbackQuery?.message?.message_id;
  // Message ids only go up, so a status of an earlier collection is below the first of this
  // one. Any other is its own, also when it was tapped just as it moved down.
  const ownFrom = c?.firstStatusId ?? c?.statusId;
  if (!c || (ownFrom !== undefined && (tapped === undefined || tapped < ownFrom))) {
    await ctx.answerCallbackQuery({ text: 'This collection is over.' }).catch(() => {});
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
    return;
  }
  if (ctx.from?.id !== c.ownerId && !isAdmin(ctx.from?.id)) {
    await ctx.answerCallbackQuery({ text: 'Only the person collecting, or an admin, can do that.' }).catch(() => {});
    return;
  }

  if (action === 'discard') {
    const n = c.updates.length;
    await Promise.all([
      close(ctx.api, c, n === 0 ? '🗑 Stopped collecting.' : `🗑 Discarded ${n} ${n === 1 ? 'message' : 'messages'}.`),
      ctx.answerCallbackQuery().catch(() => {}),
    ]);
    return;
  }
  if (action !== 'send') {
    await ctx.answerCallbackQuery().catch(() => {});
    return;
  }

  const [first, ...rest] = c.updates;
  if (!first) {
    await ctx.answerCallbackQuery({ text: 'Nothing collected yet. Send or forward something first.' }).catch(() => {});
    return;
  }
  const n = c.updates.length;
  console.log(`[Collect] Sending ${n} collected messages in ${c.sessionKey}`);
  // Taken off the list and sent in one go: a second tap finds nothing to send,
  // and a restart finds it in one place or the other.
  collections.delete(c.sessionKey);
  void replayInPlace(first, leading(first.message, rest.map((u) => u.message))).catch((err: unknown) => {
    console.error('[Collect] Sending the collection failed:', sanitizeError(err));
  });
  await Promise.all([
    ctx.answerCallbackQuery().catch(() => {}),
    close(ctx.api, c, `📤 Sent ${n} ${n === 1 ? 'message' : 'messages'} to Claude as one.`),
  ]);
}
