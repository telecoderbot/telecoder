/**
 * Updates on their way through the middlewares for the second time.
 *
 * What was waiting in line when the bot went down goes through the whole chain
 * again when it's back (resendWaiting in queued-messages.ts). By then it has
 * been gathered with what came in with it, judged by the group gates, and let
 * past whatever was asking for an answer at the time. Doing that again would go
 * wrong: messages sent an hour apart now arrive in the same moment and would be
 * taken for one album, or for the answer to a question asked after they were
 * sent. So the middlewares that gather, judge or take a message out let these by.
 */

import type { Update } from 'grammy/types';

const beenInLine = new WeakSet<Update>();

export function markBeenInLine(update: Update): void {
  beenInLine.add(update);
}

export function hasBeenInLine(update: Update): boolean {
  return beenInLine.has(update);
}
