/**
 * Threads that aren't in Telegram: the ones started in the web app, and the ones
 * restored there after they were deleted in Telegram.
 *
 * All of the bot goes by a chat and a thread in it, so such a thread has an id
 * like any other, one Telegram doesn't give out. This is where Telegram would
 * be: it takes what the bot sends to that thread, and says it's fine. What is
 * said there gets to the app in the ways it always does, from Claude Code's log
 * and the feed (chat-feed.ts).
 *
 * A thread can go to Telegram later. It gets one there then, and from that moment
 * its id is turned into Telegram's on the way out, and back on the way in. Nothing
 * in between hears of it, so a turn that is running goes on.
 */

import * as path from 'path';
import type { Api, Bot } from 'grammy';
import type { Message, Update } from 'grammy/types';
import { z } from 'zod';
import { BOT_ID } from '../config.js';
import { getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { buildSessionKey, parseSessionKey } from '../utils/session-key.js';
import { firstOwnThread, isOwnThread, ownThreadsFileName, ownThreadsSchema } from './own-threads-file.js';

/** Far above what a chat's message ids get to, and below the ids of the feed. */
const OWN_MESSAGES_FROM = 2_000_000_000;
const OWN_MESSAGES = 1_000_000_000;
/** Messages of these threads that are remembered as Telegram's, and as theirs. */
const MAX_KEPT = 500;

let kept: z.infer<typeof ownThreadsSchema> | undefined;
/** By Telegram's `<chat>:<thread>`, our key for it. */
let byTelegram: Map<string, string> | undefined;
/** By our id, the thread a message went to that Telegram doesn't have. */
const sentTo = new Map<number, { chatId: number; threadId: number }>();
/** By our id: on its way to Telegram after all. */
const goingOver = new Map<number, Promise<unknown>>();
/** Several a second for years on end, so that none comes back after a restart. */
let lastMessage = OWN_MESSAGES_FROM + ((Math.floor(Date.now() / 1000) * 8) % OWN_MESSAGES);

const file = () => path.join(getStateDir(), ownThreadsFileName(BOT_ID));

function state(): NonNullable<typeof kept> {
  return kept ??= readJsonFile(file(), ownThreadsSchema, 'OwnThreads') ?? { threads: {}, messages: {} };
}

function save(): void {
  byTelegram = undefined;
  writeJsonFile(file(), state(), 'OwnThreads');
}

/** An id for a message that isn't in Telegram. */
export function nextOwnMessage(): number {
  lastMessage = lastMessage + 1 < OWN_MESSAGES_FROM + OWN_MESSAGES ? lastMessage + 1 : OWN_MESSAGES_FROM;
  return lastMessage;
}

const isOwnMessage = (id: number) => id >= OWN_MESSAGES_FROM && id < OWN_MESSAGES_FROM + OWN_MESSAGES;

/**
 * Whether a message that just came in, or went out, is from after `other`. Ids only go up
 * in a chat, but ours (these, and those of the feed) say nothing about the order with
 * Telegram's. Then it is: one of ours that is still looked at is the newest of its kind.
 */
export function isLaterMessage(id: number, other: number): boolean {
  const kind = (one: number) => (one < OWN_MESSAGES_FROM ? 'telegram' : isOwnMessage(one) ? 'own' : 'feed');
  return kind(id) !== kind(other) || id > other;
}

/** Telegram's id for a thread. Undefined for one that isn't there. */
export function threadInTelegram(chatId: number, threadId: number): number | undefined {
  const own = state().threads[buildSessionKey(chatId, threadId)];
  // One that was restored has an id Telegram gave it once, and is in here all the same.
  return own || isOwnThread(threadId) ? own?.telegram : threadId;
}

/** Whether only the web app has this thread. */
export function isOnlyInApp(chatId: number, threadId: number | undefined): boolean {
  return threadId !== undefined && threadInTelegram(chatId, threadId) === undefined;
}

/** A link to a thread. None for one that isn't in Telegram. */
export function threadUrl(botUsername: string | undefined, chatId: number, threadId: number): string | undefined {
  const there = threadInTelegram(chatId, threadId);
  return botUsername && there !== undefined ? `https://t.me/${botUsername}/${there}` : undefined;
}

/** Make a thread that isn't in Telegram. The same one again for the same `startedBy`. */
export function makeOwnThread(chatId: number, startedBy?: string): number {
  const { threads } = state();
  const keys = Object.keys(threads);
  const before = startedBy && keys.find((key) => threads[key]!.startedBy === startedBy && parseSessionKey(key).chatId === chatId);
  if (before) return parseSessionKey(before).threadId!;
  const threadId = Math.max(firstOwnThread(), ...keys.map((key) => parseSessionKey(key).threadId! + 1));
  threads[buildSessionKey(chatId, threadId)] = startedBy ? { startedBy } : {};
  save();
  return threadId;
}

/** Open a thread that comes from another one: in Telegram, unless the other isn't there either. */
export async function openThreadBeside(api: Api, sessionKey: string, chatId: number, name: string): Promise<number> {
  const from = parseSessionKey(sessionKey);
  if (from.chatId === chatId && isOnlyInApp(chatId, from.threadId)) return makeOwnThread(chatId);
  return (await api.createForumTopic(chatId, name)).message_thread_id;
}

/** This thread is in Telegram from now on, as `telegram`. */
export function linkToTelegram(sessionKey: string, telegram: number): void {
  const { threads } = state();
  threads[sessionKey] = { ...threads[sessionKey], telegram };
  save();
}

/** This thread is no longer in Telegram, and goes on without it. */
export function keepInApp(sessionKey: string): void {
  const { threads } = state();
  const { telegram: _, ...own } = threads[sessionKey] ?? {};
  threads[sessionKey] = own;
  save();
}

/** Say which thread a message is from, for one from before a restart: an edit then brings it to Telegram. */
export function noteSentTo(messageId: number, chatId: number, threadId: number): void {
  if (!isOwnMessage(messageId)) return;
  sentTo.set(messageId, { chatId, threadId });
  for (const id of sentTo.keys()) {
    if (sentTo.size <= MAX_KEPT) break;
    sentTo.delete(id);
  }
}

function noteInTelegram(own: number, messageId: number): void {
  const { messages } = state();
  messages[own] = messageId;
  const ids = Object.keys(messages);
  for (const id of ids.slice(0, Math.max(0, ids.length - MAX_KEPT))) delete messages[id];
  save();
}

interface Payload {
  chat_id?: number | string;
  message_thread_id?: number;
  message_id?: number;
  message_ids?: number[];
  text?: string;
  reply_parameters?: { message_id: number };
}

/** What Telegram would have answered. */
function answerFor(method: string, chatId: number, threadId: number, { text, message_ids: ids }: Payload): unknown {
  const message = () => {
    const id = nextOwnMessage();
    noteSentTo(id, chatId, threadId);
    return {
      message_id: id, date: Math.floor(Date.now() / 1000), chat: { id: chatId, type: 'private' },
      message_thread_id: threadId, is_topic_message: true, ...(text === undefined ? {} : { text }),
    };
  };
  if (method === 'sendMediaGroup') return [message()];
  if (method === 'copyMessages' || method === 'forwardMessages') return (ids ?? []).map(message);
  return /^(?:send(?!ChatAction)|copyMessage|forwardMessage)/.test(method) ? message() : true;
}

/** Whether a call stays here, with the thread it is for. For what counts how much Telegram gets. */
export function staysInApp(payload: object): boolean {
  const { chat_id: chatId, message_thread_id: threadId, message_id: messageId } = payload as Payload;
  if (typeof chatId !== 'number') return false;
  if (messageId !== undefined) return isOwnMessage(messageId) && state().messages[messageId] === undefined;
  return isOnlyInApp(chatId, threadId);
}

/**
 * Stand in for Telegram where it doesn't have the thread. Call once, at startup,
 * ahead of everything else that sees the bot's calls: all of that goes by our ids.
 */
export function standInForTelegram(bot: Bot): void {
  bot.api.config.use(async (prev, method, payload, signal) => {
    type Response = Awaited<ReturnType<typeof prev<typeof method>>>;
    type Given = typeof payload;
    const given = payload as Payload;
    const { chat_id: chatId, message_thread_id: threadId, message_id: messageId } = given;
    if (typeof chatId !== 'number') return prev(method, payload, signal);
    const done = (result: unknown) => ({ ok: true, result }) as Response;
    const { messages } = state();
    const changes: Payload = {};

    if (threadId !== undefined) {
      const there = threadInTelegram(chatId, threadId);
      if (there === undefined) return done(answerFor(method, chatId, threadId, given));
      if (there !== threadId) changes.message_thread_id = there;
    }
    if (given.reply_parameters && isOwnMessage(given.reply_parameters.message_id)) {
      const there = messages[given.reply_parameters.message_id];
      changes.reply_parameters = there === undefined ? undefined : { ...given.reply_parameters, message_id: there };
    }
    if (given.message_ids?.some(isOwnMessage)) {
      changes.message_ids = given.message_ids.flatMap((id) => (isOwnMessage(id) ? messages[id] ?? [] : id));
      if (changes.message_ids.length === 0) return done(true);
    }
    if (messageId !== undefined && isOwnMessage(messageId)) {
      await goingOver.get(messageId);
      const there = messages[messageId];
      const thread = sentTo.get(messageId);
      const threadThere = thread && threadInTelegram(thread.chatId, thread.threadId);
      if (there !== undefined) {
        changes.message_id = there;
      } else if (method === 'editMessageText' && threadThere !== undefined) {
        // From before the thread was in Telegram, and still changing: it goes there as it is now.
        const { message_id: _, ...message } = given;
        const going = prev('sendMessage', { ...message, message_thread_id: threadThere } as never, signal);
        goingOver.set(messageId, going.catch(() => {}));
        try {
          const response = await going;
          if (!response.ok) return response as Response;
          noteInTelegram(messageId, (response.result as Message).message_id);
          return done(true);
        } finally {
          goingOver.delete(messageId);
        }
      } else {
        return done(true);
      }
    }
    return prev(method, (Object.keys(changes).length > 0 ? { ...given, ...changes } : payload) as Given, signal);
  });

  // Before anything has looked at it.
  bot.use((ctx, next) => {
    asOurs(ctx.update);
    return next();
  });
}

/** Put our ids in an update from a thread that started here, or was restored. */
function asOurs(update: Update): void {
  const pressed = update.callback_query?.message;
  const message = update.message ?? update.edited_message ?? pressed;
  if (!message || !('message_thread_id' in message) || message.message_thread_id === undefined) return;
  byTelegram ??= new Map(Object.entries(state().threads).flatMap(([key, { telegram }]) => (
    telegram === undefined ? [] : [[buildSessionKey(parseSessionKey(key).chatId, telegram), key]])));
  const key = byTelegram.get(buildSessionKey(message.chat.id, message.message_thread_id));
  if (!key) return;
  const { threadId } = parseSessionKey(key);
  const messages = Object.entries(state().messages);
  const own = (id: number) => Number(messages.find(([, there]) => there === id)?.[0] ?? id);
  message.message_thread_id = threadId!;
  if (pressed) pressed.message_id = own(pressed.message_id);
  const repliedTo = 'reply_to_message' in message ? message.reply_to_message : undefined;
  if (repliedTo) {
    repliedTo.message_id = own(repliedTo.message_id);
    if (repliedTo.message_thread_id !== undefined) repliedTo.message_thread_id = threadId!;
  }
}
