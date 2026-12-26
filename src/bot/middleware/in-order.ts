/**
 * Keeps the messages of one sender in the order they came.
 *
 * The collectors hold a message for what may belong to it, and let it go when
 * something else comes in (forward-collector.ts, album-collector.ts). The one that
 * ended the wait has to stay behind the one it let go, and so does everything that
 * comes in at that same moment: after a restart of the bot, that is all that was
 * sent meanwhile. So each message takes its place as it arrives, and goes on from
 * there once the one before it is past.
 */

import type { NextFunction } from 'grammy';

/** Take a message's place behind the last one of `key`. What it returns lets the message go on, when its turn has come. */
export type TakePlace = (key: string, next: NextFunction) => () => Promise<void>;

export function keepOrder(): TakePlace {
  const last = new Map<string, Promise<void>>();
  return (key, next) => {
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
}
