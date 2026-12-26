/**
 * Forwards: messages forwarded together, gathered into one.
 *
 * Forwarding several messages at once delivers them one update each, with
 * nothing tying them together the way `media_group_id` ties an album. Taken
 * one at a time, each became a turn of its own, and Claude never learned they
 * were forwarded, let alone by whom. A comment typed in the forward box is
 * worse off: the client sends it first, as a message of its own, so it went to
 * Claude with nothing to comment on.
 *
 * So the messages a sender forwards in one go are gathered here into the first
 * to arrive, which carries the others in `bundle` and goes on alone, and
 * handlers/bundle.handler.ts sends the lot as one prompt, each message labelled
 * with where it came from. A forward on its own gets an empty `bundle`, so it
 * is labelled the same way.
 *
 * To catch the comment, a plain text message waits FORWARD_COMMENT_WAIT_MS for
 * forwards behind it, and leads them when they come. Text that arrives while
 * forwards are being gathered joins them, so a comment typed just after works
 * too. Anything else the sender sends ends the wait of whatever is held, which
 * goes first, so nothing overtakes it.
 *
 * Text that answers something doesn't wait: a command, a `!` line, an answer
 * to a question or a secret request, or a reply to one of the bot's prompts.
 * Those are taken further down the chain, and holding them would only slow
 * them down. Nor does a long paste Telegram split, or the parts behind it: the
 * batcher puts those back together, and it can't if they're held apart here.
 *
 * Gathering is per sender, so two people in a group don't end up in one
 * prompt. It runs behind auth, so only an allowed sender's messages are held,
 * and ahead of the group mention gate, like the album collector: the gate then
 * reads the comment, which is where a mention would be. And ahead of the album
 * collector, so the parts of a forwarded album are gathered here, each with its
 * own label.
 *
 * Messages that already carry a bundle (sent with /collect, or set aside and
 * sent later) go straight on.
 */

import { type Context, type MiddlewareFn } from 'grammy';
import type { Message } from 'grammy/types';
import { config } from '../../config.js';
import { hasPendingSecret } from '../../claude/secret-request.js';
import { pickTaker } from '../../claude/typed-answer.js';
import { repliedForceReplyFlow } from '../../telegram/force-reply-tracker.js';
import { getSessionKeyFromCtx } from '../../utils/session-key.js';
import { absorb } from '../inbox.js';
import { albumParts } from './album-collector.js';
import { SPLIT_PART_MIN_LENGTH } from './message-batcher.js';
import { hasBeenInLine } from './second-pass.js';

/**
 * How long after the last forward the lot is taken as complete. A client
 * forwards everything picked in one request, so they arrive within moments.
 */
export const FORWARD_GAP_MS = 1000;

/** The other messages this one leads, or undefined when it leads none. */
export function bundleParts(message: object | undefined): Message[] | undefined {
  return (message as { bundle?: Message[] } | undefined)?.bundle;
}

interface Pending {
  lead: Message;
  parts: Message[];
  forwards: number;
  timer: NodeJS.Timeout;
  close: () => void;
}

const pending: Map<string, Pending> = new Map();

/**
 * Until when a sender's text may be the rest of a long paste Telegram split, by
 * key. Those parts are the batcher's to put back together, which they can't be
 * if they're held here apart from each other.
 */
const splitUntil: Map<string, number> = new Map();

/** Whether this text is, or may follow, the front part of a split, noting it if so. */
function inSplit(key: string, message: Message): boolean {
  const now = Date.now();
  const open = (splitUntil.get(key) ?? 0) > now;
  if (open || (message.text?.length ?? 0) >= SPLIT_PART_MIN_LENGTH) {
    splitUntil.set(key, now + Math.max(config.MESSAGE_BATCH_TIMEOUT_MS, FORWARD_GAP_MS));
    return true;
  }
  splitUntil.delete(key);
  return false;
}

const isForward = (message: Message): boolean => message.forward_origin !== undefined;
const isPlainText = (message: Message): boolean => message.text !== undefined && !isForward(message);

/** Whether a text message is answering something further down the chain, so it mustn't wait. */
function answersSomething(ctx: Context, message: Message): boolean {
  const text = message.text ?? '';
  if (/^[/!]/.test(text) || repliedForceReplyFlow(ctx)) return true;
  const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
  if (!sessionKey) return false;
  return hasPendingSecret(sessionKey) || pickTaker(sessionKey, message.reply_to_message?.message_id) !== undefined;
}

function restart(group: Pending, ms: number): void {
  clearTimeout(group.timer);
  group.timer = setTimeout(group.close, ms);
}

/** Let a held message go on now, ahead of the one that ended its wait. */
async function release(group: Pending): Promise<void> {
  clearTimeout(group.timer);
  group.close();
  // The released message carries on from a resolved promise; give it the turn
  // it needs to get past here before the one behind it does.
  await new Promise((resolve) => setImmediate(resolve));
}

export function createForwardMiddleware(): MiddlewareFn<Context> {
  return async (ctx, next) => {
    const message = ctx.message;
    if (!message || !ctx.chat || !ctx.from || bundleParts(message) || albumParts(message) || hasBeenInLine(ctx.update)) return next();

    const thread = message.is_topic_message ? message.message_thread_id : undefined;
    const key = `${ctx.chat.id}:${thread ?? ''}:${ctx.from.id}`;
    const open = pending.get(key);
    const forwarded = isForward(message);

    // A forward, or text typed among forwards: one more for the lot being gathered.
    if (open && (forwarded || (open.forwards > 0 && isPlainText(message) && !answersSomething(ctx, message)))) {
      open.parts.push(message);
      absorb(message, open.lead);
      if (forwarded) open.forwards++;
      restart(open, FORWARD_GAP_MS);
      return; // absorbed into the message leading the lot
    }

    if (open) await release(open);

    const waitMs = forwarded ? FORWARD_GAP_MS
      : isPlainText(message) && !answersSomething(ctx, message) && !inSplit(key, message) ? config.FORWARD_COMMENT_WAIT_MS
      : 0;
    if (waitMs <= 0) return next();

    const group: Pending = { lead: message, parts: [], forwards: forwarded ? 1 : 0, timer: undefined as unknown as NodeJS.Timeout, close: () => {} };
    await new Promise<void>((resolve) => {
      group.close = () => {
        if (pending.get(key) === group) pending.delete(key);
        resolve();
      };
      group.timer = setTimeout(group.close, waitMs);
      pending.set(key, group);
    });

    if (group.forwards > 0) {
      console.log(`[Forwards] Gathered ${group.parts.length + 1} messages, ${group.forwards} forwarded`);
      Object.assign(message, { bundle: group.parts });
    }
    return next();
  };
}
