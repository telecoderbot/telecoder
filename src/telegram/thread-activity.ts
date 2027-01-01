/**
 * When each thread last got a message, from the user or from the bot.
 *
 * Telegram has the thread with the latest message on top, and the web app
 * (`telecoder web`) sorts its list by this to have the same order. The chat history
 * only knows when a turn started and when it ended, while a turn can say things for
 * hours, and a lot of what the bot sends belongs to no turn.
 *
 * As in Telegram, an edit doesn't count.
 */

import * as path from 'path';
import type { Bot } from 'grammy';
import { BOT_ID } from '../config.js';
import { getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { buildSessionKey, getSessionKeyFromCtx } from '../utils/session-key.js';
import { threadActivityFileName, threadActivitySchema } from './thread-activity-file.js';

/** Past this the ones that have been quiet the longest go. */
const MAX_KEPT = 1000;
const SENDS = /^(?:send(?!ChatAction)|copyMessage|forwardMessage)/;

let kept: Map<string, number> | undefined;

const file = () => path.join(getStateDir(), threadActivityFileName(BOT_ID));

function note(sessionKey: string, at: number): void {
  kept ??= new Map(Object.entries(readJsonFile(file(), threadActivitySchema, 'ThreadActivity')?.threads ?? {}));
  // One that waited for the bot to be back can come in behind what was sent since.
  if (at <= (kept.get(sessionKey) ?? 0)) return;
  kept.set(sessionKey, at);
  if (kept.size > MAX_KEPT) {
    const [quietest] = [...kept].reduce((a, b) => (b[1] < a[1] ? b : a));
    kept.delete(quietest);
  }
  writeJsonFile(file(), { threads: Object.fromEntries(kept) }, 'ThreadActivity');
}

/** Note what the bot sends. Call once, at startup, after what retries a call. */
export function noteSends(bot: Bot): void {
  bot.api.config.use(async (prev, method, payload, signal) => {
    const response = await prev(method, payload, signal);
    const { chat_id: chatId, message_thread_id: threadId } = payload as { chat_id?: unknown; message_thread_id?: number };
    if (response.ok && typeof chatId === 'number' && SENDS.test(method)) note(buildSessionKey(chatId, threadId), Date.now());
    return response;
  });
}

/** Note what comes in. Call once, at startup, behind the check of who may use the bot. */
export function noteIncoming(bot: Bot): void {
  bot.on('message', (ctx, next) => {
    const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
    if (sessionKey) note(sessionKey, ctx.message.date * 1000);
    return next();
  });
}
