/**
 * How often the bot may edit what it shows live in a chat.
 *
 * Telegram allows about one message a second for a while, edits included. What it
 * allows over hours it doesn't say, but it is a lot less: a turn that kept its
 * status line fresh for ten hours got seventy short refusals, and then one of
 * sixteen hours, for everything the bot sent. So the live message, the action log
 * and the background card, which all draw on the same allowance, take their pace
 * from here. It is the usual one until a chat has had a lot in the past hour or
 * day, and gets slower from there, and after each refusal.
 */

import type { Bot } from 'grammy';
import { staysInApp } from './own-threads.js';

const HOUR_MS = 60 * 60_000;
/** What a chat gets in an hour, and in a day, before the live edits slow down. */
const HOUR_ALLOWANCE = 300;
const DAY_ALLOWANCE = 2500;
/** A refusal counts for this long. */
const REFUSAL_COUNTS_MS = 30 * 60_000;
/** The slowest it gets. */
const MAX_GAP_MS = 5 * 60_000;

interface ChatPace {
  /** Messages and edits by the hour they went out in, for the past day. */
  hours: Map<number, number>;
  /** When Telegram refused something for being too much. */
  refusals: number[];
  /** Until when it takes nothing. */
  blockedUntil: number;
}

const chats = new Map<number, ChatPace>();

function paceOf(chatId: number): ChatPace {
  let pace = chats.get(chatId);
  if (!pace) chats.set(chatId, pace = { hours: new Map(), refusals: [], blockedUntil: 0 });
  return pace;
}

/** Count what goes out to each chat, and what Telegram refuses. Goes in before auto-retry, which hides the short refusals. */
export function watchPace(bot: Bot): void {
  bot.api.config.use(async (prev, method, payload, signal) => {
    const res = await prev(method, payload, signal);
    const chatId = (payload as { chat_id?: unknown }).chat_id;
    if (typeof chatId !== 'number' || staysInApp(payload)) return res;
    if (res.ok) {
      if (/^(send(?!ChatAction)|editMessage)/.test(method)) countSent(chatId);
    } else if (res.error_code === 429) {
      noteRefusal(chatId, res.parameters?.retry_after ?? 60);
    }
    return res;
  });
}

export function countSent(chatId: number, now = Date.now()): void {
  const { hours } = paceOf(chatId);
  const hour = Math.floor(now / HOUR_MS);
  hours.set(hour, (hours.get(hour) ?? 0) + 1);
  for (const old of hours.keys()) if (old <= hour - 24) hours.delete(old);
}

export function noteRefusal(chatId: number, retryAfterSeconds: number, now = Date.now()): void {
  const pace = paceOf(chatId);
  pace.refusals = [...pace.refusals.filter((at) => now - at < REFUSAL_COUNTS_MS), now];
  pace.blockedUntil = Math.max(pace.blockedUntil, now + retryAfterSeconds * 1000);
}

/** Until when Telegram takes nothing for this chat; in the past when it does. */
export function blockedUntil(chatId: number): number {
  return chats.get(chatId)?.blockedUntil ?? 0;
}

/** The time to leave between two live edits in a chat, where `usual` is enough on a quiet day. */
export function liveGap(chatId: number, usual: number, now = Date.now()): number {
  const pace = chats.get(chatId);
  if (!pace) return usual;
  const hour = Math.floor(now / HOUR_MS);
  const intoHour = (now % HOUR_MS) / HOUR_MS;
  const lastHour = (pace.hours.get(hour) ?? 0) + (pace.hours.get(hour - 1) ?? 0) * (1 - intoHour);
  let lastDay = 0;
  for (const [at, count] of pace.hours) if (at > hour - 24) lastDay += count;
  const doublings = clamp(Math.ceil((lastHour - HOUR_ALLOWANCE) / 100), 4)
    + clamp(Math.ceil((lastDay - DAY_ALLOWANCE) / 500), 4)
    + clamp(pace.refusals.filter((at) => now - at < REFUSAL_COUNTS_MS).length, 5);
  return Math.max(usual, Math.min(usual * 2 ** doublings, MAX_GAP_MS));
}

function clamp(n: number, max: number): number {
  return Math.max(0, Math.min(n, max));
}

/** Test seam. */
export function resetPace(): void {
  chats.clear();
}
