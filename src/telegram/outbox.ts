/**
 * What Telegram refused to take for now, kept until it does.
 *
 * A bot that sent too much gets refused for as long as Telegram says, which can be
 * the better part of a day (live-pace.ts). Claude goes on working meanwhile, and
 * its answers would be lost. So they wait here, on disk, and go out in order when
 * the time is up. While something waits for a chat, whatever comes after it in here
 * waits behind it.
 */

import * as path from 'path';
import { GrammyError, type Api, type Context } from 'grammy';
import { z } from 'zod';
import { BOT_ID } from '../config.js';
import { uninterrupted } from '../claude/journal.js';
import { isClosing } from '../utils/closing.js';
import { getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { sanitizeError } from '../utils/sanitize.js';
import { blockedUntil } from './live-pace.js';
import { isOnlyInApp } from './own-threads.js';
import { alreadyInFeed, notInFeed } from './chat-feed.js';
import { isEntityError } from './send.js';
import { heldInFeed, takenByTelegram } from './track-chat.js';

const heldSchema = z.object({
  method: z.enum(['sendMessage', 'editMessageText', 'deleteMessage']),
  payload: z.object({ chat_id: z.number() }).passthrough(),
  at: z.number(),
  /** What it is in the feed of what the bot says (chat-feed.ts). */
  inFeed: z.number().optional(),
});
const fileSchema = z.object({ held: z.array(heldSchema) });
type Held = z.infer<typeof heldSchema>;

/** Enough for days of answers. Past it the oldest go. */
const MAX_HELD = 1000;
/** Between two messages when they go out, so that they don't bring on the next refusal. */
const SPACING_MS = 1100;
/** Shorter than this nobody needs to be told about. */
const WORTH_TELLING_MS = 10 * 60_000;
/** A timer can't be set for longer than some 24 days; look again well before that. */
const LONGEST_SLEEP_MS = 60 * 60_000;

let list: Held[] | undefined;
const draining = new Set<number>();
const timers = new Map<number, NodeJS.Timeout>();
/** On their way to Telegram, so what they say can't change any more. */
const sending = new Set<Held>();

function file(): string {
  return path.join(getStateDir(), `outbox-${BOT_ID}.json`);
}

function held(): Held[] {
  return list ??= readJsonFile(file(), fileSchema, 'Outbox')?.held ?? [];
}

function save(): void {
  writeJsonFile(file(), { held: held() }, 'Outbox');
}

/** Telegram refused this because the bot sent too much, and not for anything about the message. */
export function isRefusedForNow(error: unknown): error is GrammyError {
  return error instanceof GrammyError && error.error_code === 429;
}

/** Telegram will never take this: it says no to the message or the chat, whenever it's sent. */
export function isRefusedForGood(error: unknown): error is GrammyError {
  return error instanceof GrammyError && error.error_code !== 429 && error.error_code < 500;
}

/** Nothing can go to this chat yet: Telegram refuses it, or what it refused before is still to go first. */
export function takesNothingYet(chatId: number, threadId?: number): boolean {
  if (isOnlyInApp(chatId, threadId)) return false;
  return blockedUntil(chatId) > Date.now() || held().some((h) => h.payload.chat_id === chatId);
}

/** Keep a call for when Telegram takes it. */
export function hold(api: Api, method: Held['method'], payload: Held['payload'], retryAfterSeconds?: number, inFeed?: number): void {
  const all = held();
  all.push({ method, payload, at: Date.now(), ...(inFeed === undefined ? {} : { inFeed }) });
  if (all.length > MAX_HELD) {
    all.splice(0, all.length - MAX_HELD);
    console.warn(`[Outbox] More than ${MAX_HELD} messages waiting, dropped the oldest`);
  }
  save();
  const wait = Math.max(blockedUntil(payload.chat_id) - Date.now(), (retryAfterSeconds ?? 0) * 1000);
  console.warn(`[Outbox] ${payload.chat_id}: Telegram takes nothing now, keeping a ${method} for in ${Math.ceil(wait / 1000)}s`);
  schedule(api, payload.chat_id, wait);
}

/** Have a message that waits go out differently. False when it isn't here (any more). */
export function changeHeld(inFeed: number, change: Record<string, unknown>): boolean {
  const item = held().find((one) => one.inFeed === inFeed);
  if (!item || sending.has(item)) return false;
  item.payload = { ...item.payload, ...change };
  save();
  return true;
}

/** Take back a message that waits. False when it isn't here (any more). */
export function dropHeld(inFeed: number): boolean {
  const at = held().findIndex((one) => one.inFeed === inFeed);
  if (at === -1 || sending.has(held()[at]!)) return false;
  held().splice(at, 1);
  save();
  return true;
}

/**
 * Send one message, or keep it when Telegram takes nothing now. Its id, or null
 * when it waits. Anything else that is wrong with it is thrown.
 */
export async function sendOrHold<T extends { message_id: number }>(
  api: Api,
  payload: Held['payload'] & { text: string },
  send: () => Promise<T>,
): Promise<number | null> {
  let retryAfter: number | undefined;
  if (!takesNothingYet(payload.chat_id, payload.message_thread_id as number | undefined)) {
    try {
      return (await send()).message_id;
    } catch (error) {
      if (!isRefusedForNow(error)) throw error;
      retryAfter = error.parameters.retry_after;
    }
  }
  hold(api, 'sendMessage', payload, retryAfter, heldInFeed(payload));
  return null;
}

/** {@link sendOrHold} for a reply in the chat and thread of `ctx`. */
export async function replyOrHold(ctx: Context, text: string, other: Record<string, unknown> = {}): Promise<number | null> {
  const chatId = ctx.chat?.id;
  if (chatId === undefined) {
    await ctx.reply(text, other);
    return null;
  }
  return sendOrHold(ctx.api, { ...inThreadOf(ctx), ...other, chat_id: chatId, text }, () => ctx.reply(text, other));
}

/** Where a reply to `ctx` goes, as grammY works it out. */
export function inThreadOf(ctx: Context): { message_thread_id?: number } {
  const message = ctx.msg;
  return message?.is_topic_message && message.message_thread_id !== undefined ? { message_thread_id: message.message_thread_id } : {};
}

function schedule(api: Api, chatId: number, wait: number): void {
  if (draining.has(chatId)) return;
  clearTimeout(timers.get(chatId));
  const timer = setTimeout(() => {
    timers.delete(chatId);
    void drain(api, chatId);
  }, Math.min(Math.max(wait, 0) + 1000, LONGEST_SLEEP_MS));
  timer.unref?.();
  timers.set(chatId, timer);
}

async function drain(api: Api, chatId: number): Promise<void> {
  if (draining.has(chatId) || isClosing()) return;
  const left = blockedUntil(chatId) - Date.now();
  if (left > 0) return schedule(api, chatId, left);
  draining.add(chatId);
  let again: number | undefined;
  try {
    const first = held().find((h) => h.payload.chat_id === chatId && h.method === 'sendMessage');
    if (first && Date.now() - first.at >= WORTH_TELLING_MS) {
      const { message_thread_id } = first.payload;
      await uninterrupted(() => notInFeed(() => api.raw.sendMessage({
        chat_id: chatId,
        text: `📬 Telegram refused this bot's messages for ${spell(Date.now() - first.at)}, because it had sent too many. What was waiting follows.`,
        ...(typeof message_thread_id === 'number' ? { message_thread_id } : {}),
      })));
    }
    for (let next; (next = held().find((h) => h.payload.chat_id === chatId));) {
      const item = next;
      await uninterrupted(async () => {
        sending.add(item);
        try {
          await deliver(api, item);
        } finally {
          sending.delete(item);
        }
        const all = held();
        const at = all.indexOf(item);
        if (at >= 0) all.splice(at, 1);
        save();
      });
      await new Promise((resolve) => { setTimeout(resolve, SPACING_MS); });
    }
  } catch (error) {
    // Refused again, or Telegram can't be reached: what's left stays.
    again = isRefusedForNow(error) ? (error.parameters.retry_after ?? 60) * 1000 : 60_000;
    console.warn(`[Outbox] ${chatId}: trying again in ${Math.ceil(again / 1000)}s:`, sanitizeError(error));
  } finally {
    draining.delete(chatId);
  }
  if (again !== undefined) schedule(api, chatId, again);
}

/** Send a held call. One that Telegram will never take is dropped. */
async function deliver(api: Api, { method, payload, inFeed }: Held): Promise<void> {
  const call = async (p: Held['payload']): Promise<void> => {
    const sent = await alreadyInFeed(() => (api.raw[method] as unknown as (p: Held['payload']) => Promise<{ message_id?: number } | true>)(p));
    if (inFeed !== undefined && typeof sent === 'object' && sent.message_id !== undefined) takenByTelegram(api, payload.chat_id, inFeed, sent.message_id);
  };
  try {
    try {
      await call(payload);
    } catch (error) {
      if (!isEntityError(error)) throw error;
      await call({ ...payload, entities: [] });
    }
  } catch (error) {
    if (!isRefusedForGood(error)) throw error;
    console.warn(`[Outbox] ${payload.chat_id}: Telegram won't take a ${method} that waited:`, sanitizeError(error));
  }
}

function spell(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} minutes`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)}h${rest ? ` ${rest}m` : ''}`;
}

/** Called once at startup: go on with what waited when the bot went down. */
export function resumeOutbox(api: Api): void {
  const waiting = new Set(held().map((h) => h.payload.chat_id));
  if (waiting.size > 0) console.log(`[Outbox] ${held().length} from before the restart still to send`);
  for (const chatId of waiting) schedule(api, chatId, 0);
}
