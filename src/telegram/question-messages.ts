/**
 * The messages in the chats that ask the user something with buttons, as they
 * are now, for the web app to show the same ones (bot/web-status.ts).
 *
 * They are noted as they go to Telegram. So whatever asks (a question, a form, a
 * permission prompt, one of Claude Code's own dialogs) is in the app without
 * doing anything for it, and an edit, as a form makes on every tap, changes it
 * there too. What is noted here can be over: who asked knows that.
 *
 * On disk as well, because a question outlives a restart of the bot, and who
 * asked doesn't send it again then.
 */

import * as path from 'path';
import type { Bot } from 'grammy';
import type { InlineKeyboardButton, MessageEntity } from 'grammy/types';
import { z } from 'zod';
import { BOT_ID } from '../config.js';
import { getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { buildSessionKey } from '../utils/session-key.js';

/** What the buttons of a question answer with: ask-user.ts, ask-user-form.ts and secret-request.ts. */
const ANSWERS = /^(?:q|qf|secret):/;
/** Far more than are open at once. Past it the oldest go. */
const MAX_KEPT = 200;

const messageSchema = z.object({
  sessionKey: z.string(),
  chatId: z.number(),
  messageId: z.number(),
  text: z.string(),
  entities: z.custom<MessageEntity[]>(Array.isArray).optional(),
  rows: z.array(z.array(z.object({ text: z.string(), data: z.string() }))),
  /** The plan it asks to approve, in Markdown. In Telegram that is a message of its own. */
  plan: z.string().optional(),
});
export type QuestionMessage = z.infer<typeof messageSchema>;
const fileSchema = z.object({ messages: z.array(messageSchema) });

let messages: Map<string, QuestionMessage> | undefined;
/** By session: the plan of the question that comes next. */
const plans = new Map<string, string>();

const file = () => path.join(getStateDir(), `question-messages-${BOT_ID}.json`);
const idOf = (chatId: number, messageId: number) => `${chatId}/${messageId}`;

function kept(): Map<string, QuestionMessage> {
  return messages ??= new Map((readJsonFile(file(), fileSchema, 'Questions')?.messages ?? [])
    .map((message) => [idOf(message.chatId, message.messageId), message]));
}

function save(): void {
  for (const id of kept().keys()) {
    if (kept().size <= MAX_KEPT) break;
    kept().delete(id);
  }
  writeJsonFile(file(), { messages: [...kept().values()].filter((message) => message.rows.length > 0) }, 'Questions');
}

/** The buttons that answer, without the ones that open a link. */
function rowsOf(markup: unknown): QuestionMessage['rows'] {
  const keyboard = (markup as { inline_keyboard?: InlineKeyboardButton[][] } | undefined)?.inline_keyboard ?? [];
  return keyboard
    .map((row) => row.flatMap((button) => ('callback_data' in button && ANSWERS.test(button.callback_data)
      ? [{ text: button.text, data: button.callback_data }] : [])))
    .filter((row) => row.length > 0);
}

/** The next question in this session is about this plan. */
export function noteQuestionPlan(sessionKey: string, plan: string | null): void {
  if (plan === null) plans.delete(sessionKey);
  else plans.set(sessionKey, plan);
}

/** The messages of a session that have buttons to answer with, the oldest first. */
export function questionMessagesOf(sessionKey: string): QuestionMessage[] {
  return [...kept().values()].filter((message) => message.sessionKey === sessionKey && message.rows.length > 0);
}

interface Payload {
  chat_id?: number | string;
  message_id?: number;
  message_thread_id?: number;
  text?: string;
  entities?: MessageEntity[];
  reply_markup?: unknown;
}

/** Note every question the bot sends, and what becomes of it. Call once, at startup. */
export function trackQuestionMessages(bot: Bot): void {
  bot.api.config.use(async (prev, method, payload, signal) => {
    const { chat_id: chatId, message_id: messageId, message_thread_id: threadId, text, entities, reply_markup: markup } = payload as Payload;
    if (typeof chatId !== 'number') return prev(method, payload, signal);

    const known = messageId === undefined ? undefined : kept().get(idOf(chatId, messageId));
    // Before Telegram has it: the answer that brought the edit on counts, also when Telegram won't take the edit.
    if (known && (method === 'editMessageText' || method === 'editMessageReplyMarkup')) {
      kept().set(idOf(chatId, messageId!), {
        ...known,
        ...(method === 'editMessageText' && text !== undefined ? { text, entities } : {}),
        rows: rowsOf(markup),
      });
      save();
    } else if (known && method === 'deleteMessage') {
      kept().delete(idOf(chatId, messageId!));
      save();
    }

    const response = await prev(method, payload, signal);
    if (method !== 'sendMessage' || !response.ok) return response;
    const rows = rowsOf(markup);
    const sent = response.result as unknown as { message_id?: number };
    if (rows.length === 0 || typeof sent?.message_id !== 'number') return response;
    const sessionKey = buildSessionKey(chatId, threadId);
    const plan = plans.get(sessionKey);
    plans.delete(sessionKey);
    kept().set(idOf(chatId, sent.message_id), {
      sessionKey, chatId, messageId: sent.message_id, text: text ?? '', rows,
      ...(entities ? { entities } : {}), ...(plan ? { plan } : {}),
    });
    save();
    return response;
  });
}
