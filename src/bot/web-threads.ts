/**
 * Threads that start in the web app (`telecoder web`), and what puts one in Telegram.
 *
 * One starts with its first message, in the project of a thread that is there
 * already, and with whom that is with. Until it is put in Telegram only the app has
 * it (telegram/own-threads.ts). A deleted thread that is restored is in the app only
 * as well, since Telegram can't bring one back.
 */

import * as fs from 'fs';
import type { Bot } from 'grammy';
import { NotNowError, type WebMessage, type WebMessageTaken } from '../claude/pty-watch.js';
import { sessionHistory } from '../claude/session-history.js';
import { sessionJsonlPath } from '../claude/session-jsonl.js';
import { sessionManager } from '../claude/session-manager.js';
import { isSessionOpenElsewhere } from '../claude/session-scan.js';
import { notInFeed } from '../telegram/chat-feed.js';
import { clip, EntityText } from '../telegram/entities.js';
import { isRefusedForNow } from '../telegram/outbox.js';
import { isOwnThread } from '../telegram/own-threads-file.js';
import { isOnlyInApp, keepInApp, linkToTelegram, makeOwnThread, noteSentTo, threadUrl } from '../telegram/own-threads.js';
import { sendFormatted, sendMarkdown } from '../telegram/send.js';
import { adoptThread, threadDisplayName, threadName } from '../telegram/thread-titles.js';
import { isClosing } from '../utils/closing.js';
import { sanitizeError } from '../utils/sanitize.js';
import { buildSessionKey, parseSessionKey } from '../utils/session-key.js';
import { isThreadForgotten, unforgetThread } from './deleted-threads.js';
import { restoreTopic } from './handlers/command/topic-store.js';
import { takeWebMessage } from './web-messages.js';
import { openQuestions } from './web-status.js';

/** Of the prompt that is shown again in Telegram. */
const MAX_PROMPT = 1000;
/** Claude Code takes a moment to stop after its thread is deleted. */
const STOPS_WITHIN_MS = 5000;

/** Start a thread like the one that `key` is, with its first message. */
export async function startWebThread(bot: Bot, { id, key, text }: WebMessage): Promise<WebMessageTaken & { key: string }> {
  const { chatId } = parseSessionKey(key);
  if (chatId < 0) throw new Error('A thread for a group starts in Telegram.');
  const like = sessionHistory.getLastSession(key);
  if (!like) throw new Error('The bot has no such thread.');
  if (!fs.existsSync(like.projectPath)) throw new Error(`${like.projectPath} is gone.`);
  if (isClosing()) throw new NotNowError('The bot is restarting.');

  const started = buildSessionKey(chatId, makeOwnThread(chatId, id));
  // The app sends one again when it missed the answer.
  if (!sessionHistory.getLastSession(started)) sessionManager.createSession(started, like.projectPath);
  return { ...await takeWebMessage(bot, { id, key: started, text }), key: started };
}

/** Whether Claude Code still runs this conversation somewhere, once one that is stopping had the time to. */
async function staysOpen(claudeSessionId: string): Promise<boolean> {
  const until = Date.now() + STOPS_WITHIN_MS;
  while (isSessionOpenElsewhere(claudeSessionId)) {
    if (Date.now() > until) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

/**
 * Bring a deleted thread back, with the conversation it was in. It keeps its key, so
 * all that goes by that still fits. Its settings and the name you gave it went with the thread.
 */
export async function restoreThread(key: string): Promise<void> {
  const { chatId } = parseSessionKey(key);
  if (!isThreadForgotten(key)) return;
  if (chatId < 0) throw new Error('A thread in a group can\'t be restored.');
  const entry = sessionHistory.getLastResumableSession(key);
  if (!entry || !fs.existsSync(sessionJsonlPath(entry.projectPath, entry.claudeSessionId!))) {
    throw new Error('Its conversation is no longer on the server.');
  }
  if (!fs.existsSync(entry.projectPath)) throw new Error(`Its folder is gone: ${entry.projectPath}`);
  const claudeSessionId = entry.claudeSessionId!;
  const elsewhere = [...sessionHistory.getAllActiveSessions()]
    .find(([other, its]) => other !== key && its.claudeSessionId === claudeSessionId && !isThreadForgotten(other));
  if (elsewhere) {
    const name = threadDisplayName(elsewhere[0]) ?? elsewhere[1].topic;
    throw new Error(`Its conversation goes on in another thread${name ? `: ${name}` : ''}.`);
  }
  if (await staysOpen(claudeSessionId)) throw new Error('Its conversation is open in another Claude Code session.');
  // A second press got here first.
  if (!isThreadForgotten(key)) return;
  keepInApp(key);
  unforgetThread(key);
  sessionManager.resumeSession(key, entry.conversationId);
  restoreTopic(key, entry.topic);
  console.log(`[Web] Restored ${key}, conversation ${claudeSessionId}`);
}

/** By session key, so a second press doesn't make a second thread. */
const opening = new Map<string, Promise<string>>();

/** Give a thread a place in Telegram, if it has none. Resolves to the link to it. */
export function putInTelegram(bot: Bot, key: string): Promise<string> {
  const running = opening.get(key) ?? place(bot, key).finally(() => opening.delete(key));
  opening.set(key, running);
  return running;
}

async function place(bot: Bot, key: string): Promise<string> {
  const { chatId, threadId } = parseSessionKey(key);
  const session = sessionHistory.getLastSession(key);
  if (threadId === undefined || !session) throw new Error('The bot has no such thread.');
  if (isThreadForgotten(key)) throw new Error('This thread was deleted.');
  if (isOnlyInApp(chatId, threadId)) {
    const name = threadDisplayName(key) || threadName(session.topic ?? '', '', session.projectName) || session.projectName;
    let there: number;
    try {
      there = (await bot.api.createForumTopic(chatId, name)).message_thread_id;
    } catch (err) {
      console.error('[Web] Telegram made no thread:', sanitizeError(err));
      if (isRefusedForNow(err)) throw new Error('Telegram takes nothing from the bot right now. Try again later.');
      throw new Error(bot.botInfo.has_topics_enabled ? 'Telegram made no thread for it.'
        : 'Threads are off for this bot in Telegram. Turn on Threaded Mode for it in @BotFather\'s Mini App.');
    }
    linkToTelegram(key, there);
    if (!threadDisplayName(key)) adoptThread(key, name);
    await showWhereItIs(bot, key, chatId, threadId).catch((err: unknown) => {
      console.warn('[Web] Could not say in Telegram where the thread is:', sanitizeError(err));
    });
  }
  const url = threadUrl(bot.botInfo.username, chatId, threadId);
  if (!url) throw new Error('This thread has no link.');
  return url;
}

/** What somebody who comes from the app needs to go on in Telegram: the last prompt and reply, and what is open. */
async function showWhereItIs(bot: Bot, key: string, chatId: number, threadId: number): Promise<void> {
  const { lastMessagePreview: prompt, lastAssistantPreview: reply } = sessionHistory.getLastSession(key)!;
  const quietly = { message_thread_id: threadId, disable_notification: true, link_preview_options: { is_disabled: true } };
  const intro = new EntityText().add('💻 ').italic(`This thread ${isOwnThread(threadId) ? 'started' : 'was restored'} in the web app. What was said before is there.`);
  if (prompt) intro.newline(2).bold('You: ').add(clip(prompt, MAX_PROMPT));
  await notInFeed(async () => {
    await sendFormatted(bot.api, chatId, intro.build(), quietly);
    if (reply) await sendMarkdown(bot.api, chatId, reply, quietly);
  });
  for (const { messageId, text, entities, rows } of openQuestions(key)) {
    if (messageId === undefined) continue;
    noteSentTo(messageId, chatId, threadId);
    // An edit of a message that Telegram doesn't have posts it.
    await bot.api.editMessageText(chatId, messageId, text, {
      ...(entities ? { entities } : {}),
      reply_markup: { inline_keyboard: rows.map((row) => row.map((button) => ({ text: button.text, callback_data: button.data! }))) },
    });
  }
}
