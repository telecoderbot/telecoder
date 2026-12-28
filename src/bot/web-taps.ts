/**
 * Buttons pressed in the web app (`telecoder web`), which come in over the watch
 * socket (claude/pty-watch.ts).
 *
 * A press goes through the whole middleware chain as a tap in Telegram does, on
 * the message the button is on. So the same code sees to it, and changes the
 * message in Telegram too. What Telegram would show for a moment over the chat goes back to
 * the app.
 */

import { randomInt } from 'crypto';
import type { Bot } from 'grammy';
import type { Update } from 'grammy/types';
import { NotNowError, type WebTap, type WebTapDone } from '../claude/pty-watch.js';
import { feedOf } from '../telegram/chat-feed.js';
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
export async function takeWebTap(bot: Bot, { key, message: id, data }: WebTap): Promise<WebTapDone> {
  const { chatId, threadId } = parseSessionKey(key);
  if (chatId < 0) throw new Error('A question in a group is answered in Telegram, where everybody sees who did.');
  const pressed = openQuestions(key).find((one) => one.id === id)
    ?? feedOf(key).find((one) => one.id === id && one.kind === 'said');
  // What the app shows can be a moment old.
  if (!pressed?.rows.flat().some((button) => button.data === data)) throw new Error('This button is gone, or it changed.');
  if (isClosing()) throw new NotNowError('The bot is restarting.');

  const known = resolveUser(String(chatId));
  const from = { id: chatId, is_bot: false, first_name: known?.name ?? '', ...(known?.username ? { username: known.username } : {}) };
  const tapId = `${OURS}${randomInt(2 ** 47)}`;
  const update = {
    update_id: UPDATE_IDS_BELOW - randomInt(2 ** 47),
    callback_query: {
      id: tapId,
      from,
      chat_instance: OURS,
      data,
      message: {
        // Its own id until Telegram has given it one. An edit under it gets there too (telegram/track-chat.ts).
        message_id: pressed.messageId ?? pressed.id,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: 'private', first_name: from.first_name },
        from: bot.botInfo,
        text: pressed.text,
        ...(pressed.entities ? { entities: pressed.entities } : {}),
        reply_markup: { inline_keyboard: pressed.rows.map((row) => row.map(({ text, data: sends, url }) => (url ? { text, url } : { text, callback_data: sends }))) },
        ...(threadId === undefined ? {} : { message_thread_id: threadId, is_topic_message: true }),
      },
    },
  } as Update;

  const answered = new Promise<string | undefined>((resolve) => { answers.set(tapId, resolve); });
  const handled = bot.handleUpdate(update)
    .catch((err: unknown) => console.error('[Web] A button pressed in the web app failed:', sanitizeError(err)))
    .finally(() => answers.delete(tapId));
  const text = await Promise.race([answered, handled.then(() => undefined)]);
  return { ...(text ? { text } : {}), handled };
}
