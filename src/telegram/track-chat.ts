/**
 * Keeps the feed of what the bot says (chat-feed.ts) in line with what it sends.
 *
 * Everything the bot sends goes through here on its way to Telegram. So a
 * command, a notice or a question is in the web app without doing anything for
 * it, and an edit changes it there too.
 *
 * Nor does the app need Telegram for it. An edit of a message that Telegram
 * refused only happens here. A question that Telegram refuses for now waits in
 * the outbox, while whoever asked goes on as if it had been sent: they can get
 * their answer from the app. It goes by its id in the feed then, for good, and
 * that is turned into Telegram's once there is one.
 */

import { InputFile, type Api, type Bot } from 'grammy';
import type { InlineKeyboardButton, MessageEntity } from 'grammy/types';
import { sanitizeError } from '../utils/sanitize.js';
import { buildSessionKey } from '../utils/session-key.js';
import {
  addToFeed, changeInFeed, feedOf, inFeedAs, isHidden, isInFeedAlready, isOwnId, keepFile, noteQuestionPlan, removeFromFeed, type FeedEntry,
} from './chat-feed.js';
import { isOnlyInApp } from './own-threads.js';
import { changeHeld, dropHeld, hold, takesNothingYet } from './outbox.js';

/** What the buttons of a question answer with: ask-user.ts, ask-user-form.ts and secret-request.ts. */
const ANSWERS = /^(?:q|qf|secret):/;
const FILES = /^send(Document|Photo|Video|Audio|Voice|Animation)$/;

interface Payload {
  chat_id?: number | string;
  message_id?: number;
  message_ids?: number[];
  message_thread_id?: number;
  text?: string;
  caption?: string;
  entities?: MessageEntity[];
  reply_markup?: unknown;
}

function buttonsOf(markup: unknown): FeedEntry['rows'] {
  const keyboard = (markup as { inline_keyboard?: InlineKeyboardButton[][] } | undefined)?.inline_keyboard ?? [];
  return keyboard
    .map((row) => row.flatMap((button): FeedEntry['rows'][number] => {
      if ('callback_data' in button) return [{ text: button.text, data: button.callback_data }];
      return 'url' in button ? [{ text: button.text, url: button.url }] : [];
    }))
    .filter((row) => row.length > 0);
}

const asks = (rows: FeedEntry['rows']) => rows.flat().some(({ data }) => data !== undefined && ANSWERS.test(data));
/** Of a question, the buttons that answer it. */
const answering = (rows: FeedEntry['rows']) => rows.map((row) => row.filter(({ data }) => data && ANSWERS.test(data))).filter((row) => row.length > 0);

/** A file that is sent, with a copy of it for the app. Where there is no Telegram to have it, it isn't sent without one. */
async function fileFor(kind: string, payload: Payload, onlyInApp: boolean): Promise<NonNullable<FeedEntry['file']>> {
  const given = (payload as Record<string, unknown>)[kind];
  const name = (given instanceof InputFile && given.filename) || kind;
  // Everything the bot sends is in memory. Anything else can be read only once, which is for Telegram.
  const data = given instanceof InputFile ? given['fileData'] : undefined;
  if (!(data instanceof Uint8Array)) return { name };
  try {
    return await keepFile(name, data);
  } catch (err) {
    if (onlyInApp) throw err;
    console.warn('[Feed] Could not keep a file for the web app:', sanitizeError(err));
    return { name };
  }
}

/** By id: changed while it was on its way to Telegram, which has the message as it was. */
const changedMeanwhile = new Set<number>();
/** The same, for what is gone by now. */
const goneMeanwhile = new Set<number>();

/** Telegram has it now, and what became of it meanwhile is still to be done there. */
export function takenByTelegram(api: Api, chatId: number, id: number, messageId: number): void {
  const entry = changeInFeed(id, { messageId });
  const failed = (err: unknown) => console.debug('[Feed] Could not bring a message up to date:', sanitizeError(err));
  if (goneMeanwhile.delete(id)) {
    api.deleteMessage(chatId, messageId).catch(failed);
  } else if (changedMeanwhile.delete(id) && entry) {
    const keyboard = entry.rows.map((row) => row.map(({ text, data, url }) => (url ? { text, url } : { text, callback_data: data ?? '' })));
    api.editMessageText(chatId, messageId, entry.text, { entities: entry.entities ?? [], reply_markup: { inline_keyboard: keyboard } }).catch(failed);
  }
}

/** A message for the outbox, by its id in the feed: from when Telegram refused it, or new when it wasn't tried. */
export function heldInFeed(payload: { chat_id: number; message_thread_id?: unknown; text: string; entities?: unknown; reply_markup?: unknown }): number | undefined {
  if (isHidden()) return undefined;
  const { chat_id: chatId, message_thread_id: threadId, text, entities } = payload;
  const sessionKey = buildSessionKey(chatId, threadId as number | undefined);
  const refused = feedOf(sessionKey).filter((entry) => entry.messageId === undefined && entry.kind === 'said' && entry.text === text).at(-1);
  return (refused ?? addToFeed({
    kind: 'said', sessionKey, chatId, text, rows: buttonsOf(payload.reply_markup),
    ...(Array.isArray(entities) && entities.length > 0 ? { entities: entities as MessageEntity[] } : {}),
  })).id;
}

/** Note what the bot says, and what becomes of it. Call once, at startup, after what retries a call. */
export function trackChat(bot: Bot): void {
  bot.api.config.use(async (prev, method, payload, signal) => {
    type Response = Awaited<ReturnType<typeof prev<typeof method>>>;
    const { chat_id: chatId, message_id: messageId, message_ids: messageIds, message_thread_id: threadId, ...given } = payload as Payload;
    if (typeof chatId !== 'number' || isInFeedAlready()) return prev(method, payload, signal);
    const done = (result: unknown) => ({ ok: true, result }) as Response;

    if (messageIds && method === 'deleteMessages') {
      for (const id of messageIds) {
        const entry = inFeedAs(chatId, id);
        if (entry) removeFromFeed(entry.id);
      }
      return prev(method, payload, signal);
    }

    if (messageId !== undefined) {
      const entry = inFeedAs(chatId, messageId);
      if (entry && (method === 'editMessageText' || method === 'editMessageReplyMarkup')) {
        const rows = buttonsOf(given.reply_markup);
        const text = method === 'editMessageText' && given.text !== undefined ? { text: given.text, entities: given.entities } : {};
        changeInFeed(entry.id, { ...text, rows: entry.kind === 'question' ? answering(rows) : rows });
        if (entry.messageId === undefined) {
          // A question that was answered before Telegram had it has nothing left to ask there.
          const held = entry.kind === 'question' && rows.length === 0
            ? dropHeld(entry.id)
            : changeHeld(entry.id, { ...text, reply_markup: given.reply_markup });
          if (!held) changedMeanwhile.add(entry.id);
        }
      } else if (entry && method === 'deleteMessage') {
        removeFromFeed(entry.id);
        if (entry.messageId === undefined && !dropHeld(entry.id)) goneMeanwhile.add(entry.id);
      }
      if (!isOwnId(messageId)) return prev(method, payload, signal);
      // Telegram doesn't have it, so there is nothing to do there.
      if (entry?.messageId === undefined) return done(true);
      return prev(method, { ...payload, message_id: entry.messageId }, signal);
    }

    const fileKind = FILES.exec(method)?.[1]!.toLowerCase();
    if (method !== 'sendMessage' && !fileKind) return prev(method, payload, signal);
    const buttons = buttonsOf(given.reply_markup);
    const question = asks(buttons);
    if (!question && isHidden()) return prev(method, payload, signal);
    const file = fileKind && await fileFor(fileKind, given, isOnlyInApp(chatId, threadId));
    const entry = addToFeed({
      kind: question ? 'question' : 'said',
      sessionKey: buildSessionKey(chatId, threadId),
      chatId,
      text: (file ? given.caption : given.text) ?? '',
      ...(file ? { file } : {}),
      rows: question ? answering(buttons) : buttons,
      ...(given.entities?.length ? { entities: given.entities } : {}),
      ...((given.reply_markup as { force_reply?: boolean } | undefined)?.force_reply ? { takesReply: true } : {}),
    });

    const later = (retryAfter?: number) => {
      hold(bot.api, 'sendMessage', { ...payload, chat_id: chatId }, retryAfter, entry.id);
      return done({ message_id: entry.id, date: Math.floor(Date.now() / 1000), chat: { id: chatId, type: 'private' }, text: given.text });
    };
    // Behind what waits already, or it would come ahead of what Claude said before it.
    if (question && takesNothingYet(chatId, threadId)) return later();
    /** It wasn't said. When it is asked again, the plan goes with it. */
    const takeBack = () => {
      removeFromFeed(entry.id);
      if (entry.plan) noteQuestionPlan(entry.sessionKey, entry.plan);
    };
    const response = await prev(method, payload, signal).catch((err: unknown) => {
      // Whoever asked takes it as not asked, so nobody would hear an answer.
      if (question) takeBack();
      throw err;
    });
    if (response.ok) {
      const sent = (response.result as unknown as { message_id?: unknown } | undefined)?.message_id;
      if (typeof sent === 'number') takenByTelegram(bot.api, chatId, entry.id, sent);
    } else if (response.error_code === 429) {
      if (question) return later(response.parameters?.retry_after);
    } else if (question || response.error_code < 500) {
      // Below 500 it is wrong with the message, and whoever sent it does something about that.
      takeBack();
    }
    return response;
  });
}
