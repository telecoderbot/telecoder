/**
 * Keeps what one sender does in the order it came.
 *
 * The collectors hold a message for what may belong to it, and let it go when
 * something else comes in (text-collector.ts, album-collector.ts). The one that
 * ended the wait has to stay behind the one it let go, and so does everything that
 * comes in at that same moment: after a restart of the bot, that is all that was
 * sent meanwhile. So each message and each tap takes its place as it arrives, and
 * goes on from there once the one before it is past.
 */

import type { Context, NextFunction } from 'grammy';
import type { Message } from 'grammy/types';
import { getSessionKeyFromCtx } from '../../utils/session-key.js';

export interface TakePlace {
  /** Take a place behind the last one of `key`. What it returns goes on from there, when its turn has come. */
  (key: string, next: NextFunction): () => Promise<void>;
  /** Whether there is one of `key` to stay behind. */
  hasAny(key: string): boolean;
}

export function keepOrder(): TakePlace {
  const last = new Map<string, Promise<void>>();
  const takePlace = (key: string, next: NextFunction): (() => Promise<void>) => {
    const before = last.get(key);
    let past!: () => void;
    const place = new Promise<void>((resolve) => { past = resolve; });
    last.set(key, place);
    return async () => {
      await before;
      // By the next turn of the event loop it has got as far as it can without waiting.
      setImmediate(() => {
        if (last.get(key) === place) last.delete(key);
        past();
      });
      return next();
    };
  };
  return Object.assign(takePlace, { hasAny: (key: string) => last.has(key) });
}

/** Whose message or tap this is, and in which conversation. Undefined for anything else. */
export function senderKey(ctx: Context): string | undefined {
  if (!ctx.message && !ctx.callbackQuery) return undefined;
  const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
  return sessionKey && ctx.from ? `${sessionKey}#${ctx.from.id}` : undefined;
}

/**
 * Whether a message was sent within `ms` of the one before it, as far as Telegram's
 * whole seconds tell. When they got here says little: what was sent while the bot
 * was away comes in at once.
 */
export function sentWithin(ms: number, before: Message, message: Message): boolean {
  return message.date - before.date <= Math.ceil(ms / 1000);
}
