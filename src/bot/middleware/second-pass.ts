/**
 * Updates on their way through the middlewares for the second time.
 *
 * What was waiting in line when the bot went down goes through the whole chain
 * again when it's back (resendWaiting in queued-messages.ts), and so does what the
 * bot sends on itself: the text behind a /steer, a message that was set aside, the
 * task that follows a /refocus (sendThrough there). By then it has been gathered
 * with what came in with it, judged by the group gates, and let past whatever was
 * asking for an answer at the time. Doing that again would go wrong. The mention
 * that the gate looks for has been taken out, messages sent an hour apart would
 * arrive in the same moment and be taken for one album, and a message would end up
 * in the open collection, or as the answer to a question asked after it was sent,
 * where it was meant for Claude. So the middlewares that gather, judge or take a
 * message out let these by.
 */

import type { Update } from 'grammy/types';

const secondPass = new WeakSet<Update>();

export function markSecondPass(update: Update): void {
  secondPass.add(update);
}

export function isSecondPass(update: Update): boolean {
  return secondPass.has(update);
}
