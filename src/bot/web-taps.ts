/**
 * Buttons pressed in the web app (`telecoder web`), which come in over the watch
 * socket (claude/pty-watch.ts).
 *
 * A press goes through the whole middleware chain as a tap in Telegram does, on
 * the question's own message. So the same code answers it, and closes it in
 * Telegram too. What Telegram would show for a moment over the chat goes back to
 * the app.
 */

import { randomInt } from 'crypto';
import type { Bot } from 'grammy';
import type { Update } from 'grammy/types';
import { NotNowError, type WebTap, type WebTapDone } from '../claude/pty-watch.js';
import { isClosing } from '../utils/closing.js';
import { sanitizeError } from '../utils/sanitize.js';
import { parseSessionKey } from '../utils/session-key.js';
import { resolveUser } from '../utils/user-roster.js';
import { openQuestions } from './web-status.js';

const OURS = 'web-';
/** Telegram gives updates numbers above zero, and web-messages.ts goes to 2^48 below it. */
const UPDATE_IDS_BELOW = -(2 ** 48) - 1;

/** The taps whose answer is waited for, by the id they go under. */
const answers = new Map<string, (text: string | undefined) => void>();

/** Keep the answers to these taps from going to Telegram, which has no such taps. */
export function answerWebTaps(bot: Bot): void {
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (method !== 'answerCallbackQuery') return prev(method, payload, signal);
    const { callback_query_id: id, text } = payload as { callback_query_id: string; text?: string };
    if (!id.startsWith(OURS)) return prev(method, payload, signal);
    answers.get(id)?.(text);
    return { ok: true, result: true } as Awaited<ReturnType<typeof prev<typeof method>>>;
  });
}

/** Press a button. Resolves with what it says to that, once the press is taken. */
export async function takeWebTap(bot: Bot, { key, message: messageId, data }: WebTap): Promise<WebTapDone> {
  const { chatId, threadId } = parseSessionKey(key);
  if (chatId < 0) throw new Error('A question in a group is answered in Telegram, where everybody sees who did.');
  const question = openQuestions(key).find((one) => one.messageId === messageId);
  // What the app shows can be a moment old.
  if (!question?.rows.flat().some((button) => button.data === data)) throw new Error('This question is closed, or it changed.');
  if (isClosing()) throw new NotNowError('The bot is restarting.');

  const known = resolveUser(String(chatId));
  const from = { id: chatId, is_bot: false, first_name: known?.name ?? '', ...(known?.username ? { username: known.username } : {}) };
  const id = `${OURS}${randomInt(2 ** 47)}`;
  const update = {
    update_id: UPDATE_IDS_BELOW - randomInt(2 ** 47),
    callback_query: {
      id,
      from,
      chat_instance: OURS,
      data,
      message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: 'private', first_name: from.first_name },
        from: bot.botInfo,
        text: question.text,
        ...(question.entities ? { entities: question.entities } : {}),
        reply_markup: { inline_keyboard: question.rows.map((row) => row.map((button) => ({ text: button.text, callback_data: button.data }))) },
        ...(threadId === undefined ? {} : { message_thread_id: threadId, is_topic_message: true }),
      },
    },
  } as Update;

  const answered = new Promise<string | undefined>((resolve) => { answers.set(id, resolve); });
  const handled = bot.handleUpdate(update)
    .catch((err: unknown) => console.error('[Web] A button pressed in the web app failed:', sanitizeError(err)))
    .finally(() => answers.delete(id));
  const text = await Promise.race([answered, handled.then(() => undefined)]);
  return { ...(text ? { text } : {}), handled };
}
