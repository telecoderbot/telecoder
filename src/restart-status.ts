/**
 * The message that says a restart is under way, which is also the one that says
 * how it ended: the restarted bot changes it. For a restart of every bot the
 * launcher keeps a tally in it (utils/idle-restart.ts). For one of this bot, or
 * of everything, the bot leaves a note of it on disk for the next one.
 *
 * So a restart is only heard of in the chat it was asked for in.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { Api } from 'grammy';
import { z } from 'zod';
import { BOT_ID, config } from './config.js';
import { hold, isRefusedForNow, sendOrHold } from './telegram/outbox.js';
import { describeRunningBuild } from './utils/build-info.js';
import { ensureStateDir, getStateDir, readJsonFile, writeJsonFile } from './utils/json-store.js';
import { sanitizeError } from './utils/sanitize.js';

/** The buttons under a tally that still waits for bots: route back through handleBotRebuildCallback. */
export const IDLE_RESTART_BUTTONS = [
  [
    { text: '⚡ Restart the rest now', callback_data: 'botrebuild:idle_force' },
    { text: '✖️ Cancel', callback_data: 'botrebuild:idle_cancel' },
  ],
];

/**
 * What stands for the id of a status message that Telegram refused: the thread it was
 * for, as a negative number, or 0 without one. It is handed on as an id is, also to the
 * bot that comes after this one, which can tell from it where to say how the restart ended.
 */
export function withoutStatusMessage(threadId: number | undefined): number {
  return threadId ? -threadId : 0;
}

export interface StatusChange {
  chatId: number;
  messageId: number;
  text: string;
  /** Whether it still offers "restart the rest now" and "cancel". */
  buttons: boolean;
  /** How it ended, as opposed to how it's going. */
  final: boolean;
}

/**
 * Change the status message. When Telegram takes nothing now, or refused the message
 * to begin with, only how it ended is worth keeping for later.
 */
export async function showRestartStatus(api: Api, { chatId, messageId, text, buttons, final }: StatusChange): Promise<void> {
  if (messageId <= 0) {
    if (!final) return;
    const thread = messageId < 0 ? { message_thread_id: -messageId } : {};
    await sendOrHold(api, { chat_id: chatId, text, ...thread }, () => api.sendMessage(chatId, text, thread));
    return;
  }
  const reply_markup = { inline_keyboard: buttons ? IDLE_RESTART_BUTTONS : [] };
  try {
    await api.editMessageText(chatId, messageId, text, { reply_markup });
  } catch (error) {
    if (!final || !isRefusedForNow(error)) throw error;
    hold(api, 'editMessageText', { chat_id: chatId, message_id: messageId, text, reply_markup }, error.parameters.retry_after);
  }
}

/** `text` with the version this bot runs under it, and `note` below that. */
export function withVersion(text: string, note?: string): string {
  const build = describeRunningBuild();
  return text + (build ? `\nVersion: ${build}` : '') + (note ? `\n\n${note}` : '');
}

/** Older than this, it's from a restart that never came. */
const STATUS_MAX_AGE_MS = 5 * 60_000;

const leftSchema = z.object({
  chatId: z.number(),
  messageId: z.number(),
  /** Said under it the whole way through — the stale-launcher warning. */
  note: z.string().optional(),
  at: z.number(),
});

const statusFile = (): string => path.join(getStateDir(), `restart-status-${BOT_ID}.json`);

/** Leave the status message to the next bot, which says in it that it's back. */
export function leaveRestartStatus(status: Omit<z.infer<typeof leftSchema>, 'at'>): void {
  ensureStateDir(getStateDir(), 'RestartStatus');
  writeJsonFile(statusFile(), { ...status, at: Date.now() }, 'RestartStatus');
}

/** Say that this bot is back, where the restart was asked for. Nothing after a crash, or a restart from elsewhere. */
export async function finishRestartStatus(api: Api): Promise<void> {
  const left = readJsonFile(statusFile(), leftSchema, 'RestartStatus');
  fs.rmSync(statusFile(), { force: true });
  if (!left || Date.now() - left.at > STATUS_MAX_AGE_MS) return;
  const text = withVersion(`✅ ${config.BOT_NAME} restarted and is ready.`, left.note);
  try {
    await showRestartStatus(api, { ...left, text, buttons: false, final: true });
    console.log(`[Restart] Confirmed the restart in ${left.chatId}`);
  } catch (err) {
    console.warn('[Restart] Could not say that the restart is over:', sanitizeError(err));
  }
}
