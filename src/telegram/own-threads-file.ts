/**
 * What the file of a bot's own threads holds (own-threads.ts). On its own because
 * the web server (web/threads.ts) reads that file too, and has no bot's settings.
 */

import { z } from 'zod';

const threadSchema = z.object({
  /** The thread it is in Telegram, once it is there. */
  telegram: z.number().optional(),
  /** The web app's id for the message it started with: the same one again is no other thread. */
  startedBy: z.string().optional(),
});

export const ownThreadsSchema = z.object({
  /** By session key. */
  threads: z.record(z.string(), threadSchema),
  /** Messages from before a thread was in Telegram that got there later: by our id, Telegram's. */
  messages: z.record(z.string(), z.number()),
});

export const ownThreadsFileName = (botId: string | number) => `own-threads-${botId}.json`;

/** Telegram numbers threads and messages by chat, from one up. It doesn't get here. */
const OWN_THREADS_FROM = 3_000_000_000;

/** Whether this is the id of a thread that didn't start in Telegram. It keeps that id when it goes there. One that was restored has Telegram's old id, so the file knows that one. */
export const isOwnThread = (threadId: number | undefined): threadId is number => threadId !== undefined && threadId >= OWN_THREADS_FROM;

export const firstOwnThread = () => OWN_THREADS_FROM + (Math.floor(Date.now() / 1000) % 1_000_000_000);
