/**
 * Messages typed in the web app (`telecoder web`), which come in over the watch
 * socket (claude/pty-watch.ts).
 *
 * One goes through the whole middleware chain as an update from Telegram does,
 * from whoever the chat is with. So it waits its turn, answers an open question,
 * reaches Claude mid-turn or runs a command exactly as if it had been typed in
 * the thread, and a restart doesn't lose it.
 *
 * The bot posts it in the thread first, so that Telegram has the conversation
 * whole, and what the bot says about a message has one to reply to. When Telegram
 * takes nothing, Claude gets it all the same.
 */

import { createHash } from 'crypto';
import type { Bot } from 'grammy';
import type { Update } from 'grammy/types';
import { commandIn, getBotCommandNames } from '../claude/command-parser.js';
import { NotNowError, type WebMessage, type WebMessageTaken } from '../claude/pty-watch.js';
import { mayBeSecret, secretInDoubt } from '../claude/secret-request.js';
import { sessionHistory } from '../claude/session-history.js';
import { pickTaker } from '../claude/typed-answer.js';
import { notInFeed, waitsForReply } from '../telegram/chat-feed.js';
import { clip } from '../telegram/entities.js';
import { sendOrHold } from '../telegram/outbox.js';
import { isClosing } from '../utils/closing.js';
import { sanitizeError } from '../utils/sanitize.js';
import { buildSessionKey, parseSessionKey } from '../utils/session-key.js';
import { resolveUser } from '../utils/user-roster.js';
import { isThreadForgotten } from './deleted-threads.js';

const FROM_WEB = '💻 ';
const SECRET_NOTE = `${FROM_WEB}Sent from the web app, and not shown here because it can be the secret Claude asked for.`;
/** Telegram's own limit is 4096. */
const MAX_SHOWN = 4000;
/** Claude doesn't wait longer than this for Telegram to take the copy. */
const POST_TIMEOUT_MS = 5000;
/** Far above what a chat's message ids get to, for a message that isn't in Telegram. */
const OWN_IDS_FROM = 2_000_000_000;
const REMEMBERED = 200;

/** What was taken lately, by the app's id for it: the app sends one again when it missed the answer. */
const taken = new Map<string, Promise<WebMessageTaken>>();
/** By session: settles once the last message that came in has been passed on. */
const inOrder = new Map<string, Promise<void>>();
let ownId = OWN_IDS_FROM + (Math.floor(Date.now() / 1000) % 100_000_000);

/** The same for the same message, so the inbox knows one it had before a restart. Below zero, where Telegram has none. */
function updateIdFor(id: string): number {
  return -1 - createHash('sha256').update(id).digest().readUIntBE(0, 6);
}

export function takeWebMessage(bot: Bot, message: WebMessage): Promise<WebMessageTaken> {
  const before = taken.get(message.id);
  if (before) return before;
  const taking = take(bot, message);
  taken.set(message.id, taking);
  // One that was turned down can be tried again.
  taking.catch(() => taken.delete(message.id));
  for (const id of taken.keys()) {
    if (taken.size <= REMEMBERED) break;
    taken.delete(id);
  }
  return taking;
}

async function take(bot: Bot, { id, key, text }: WebMessage): Promise<WebMessageTaken> {
  const { chatId } = parseSessionKey(key);
  if (chatId < 0) throw new Error('A group takes messages in Telegram only, where everybody sees who sent them.');
  if (isThreadForgotten(key)) throw new Error('This thread was deleted in Telegram.');
  if (!sessionHistory.getLastSession(key)) throw new Error('The bot has no such thread.');
  // Before it is on disk nobody goes on with it. The app tries again, and finds the next bot.
  if (isClosing()) throw new NotNowError('The bot is restarting.');

  // In the order they were sent, however long Telegram takes over one.
  const passedOn = (inOrder.get(key) ?? Promise.resolve()).then(() => passOn(bot, id, key, text));
  const settled = passedOn.then(() => {}, () => {});
  inOrder.set(key, settled);
  void settled.then(() => { if (inOrder.get(key) === settled) inOrder.delete(key); });
  return passedOn;
}

async function passOn(bot: Bot, id: string, key: string, text: string): Promise<WebMessageTaken> {
  const { chatId, threadId } = parseSessionKey(key);
  const messageId = await post(bot, chatId, threadId, text);
  const command = commandIn(text);
  // In Telegram the box opens with the reply already attached.
  const asked = command ? undefined : waitsForReply(key);
  const known = resolveUser(String(chatId));
  const from = { id: chatId, is_bot: false, first_name: known?.name ?? '', ...(known?.username ? { username: known.username } : {}) };
  const update = {
    update_id: updateIdFor(id),
    message: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: 'private', first_name: from.first_name },
      from,
      text,
      ...(asked?.messageId === undefined ? {} : {
        reply_to_message: { message_id: asked.messageId, date: Math.floor(asked.at / 1000), chat: { id: chatId, type: 'private' }, from: bot.botInfo, text: asked.text },
      }),
      // grammY finds commands by their entity.
      ...(command ? { entities: [{ type: 'bot_command', offset: 0, length: /^\S+/.exec(text)![0].length }] } : {}),
      ...(threadId === undefined ? {} : { message_thread_id: threadId, is_topic_message: true }),
    },
  } as Update;

  const as = command && getBotCommandNames().has(command) ? 'command'
    : asked || (!command && (mayBeSecret(key, update.message!) || pickTaker(key, update.message!))) ? 'answer'
    : 'prompt';
  const handled = bot.handleUpdate(update).catch((err: unknown) => {
    console.error('[Web] Handling a message from the web app failed:', sanitizeError(err));
  });
  return { as, handled };
}

/** Put a copy in the thread. Resolves to its id, or to one of our own when Telegram doesn't take it now. */
async function post(bot: Bot, chatId: number, threadId: number | undefined, text: string): Promise<number> {
  const sent = { text, message_id: OWN_IDS_FROM, date: Math.floor(Date.now() / 1000) };
  const key = buildSessionKey(chatId, threadId);
  const secret = mayBeSecret(key, sent) || secretInDoubt(key, sent) !== undefined;
  const shown = secret ? SECRET_NOTE : clip(`${FROM_WEB}${text}`, MAX_SHOWN);
  const options = {
    ...(threadId === undefined ? {} : { message_thread_id: threadId }),
    // It's the user's own message.
    disable_notification: true,
    link_preview_options: { is_disabled: true },
  };
  let timer: NodeJS.Timeout | undefined;
  const tooLong = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), POST_TIMEOUT_MS); });
  const posted = notInFeed(() => sendOrHold(bot.api, { ...options, chat_id: chatId, text: shown }, () => bot.api.sendMessage(chatId, shown, options)))
    .catch((err: unknown) => {
      console.warn('[Web] Could not post a message from the web app in its thread:', sanitizeError(err));
      return null;
    });
  const messageId = await Promise.race([posted, tooLong]);
  clearTimeout(timer);
  return messageId ?? ownId++;
}
