/**
 * Messages that belong together, gathered into one: the parts of a long text, and
 * what is forwarded in one go with the comment on it.
 *
 * Telegram splits a text of more than 4096 characters, and the parts arrive one
 * update each. Forwarding several messages at once delivers them one update each
 * too, with nothing tying them together the way `media_group_id` ties an album.
 * Taken one at a time, each became a turn of its own, and Claude never learned that
 * they were forwarded, let alone by whom. A comment typed in the forward box is
 * worse off: the client sends it first, as a message of its own, so it went to
 * Claude with nothing to comment on.
 *
 * So the first to arrive waits a moment for the others, takes them in, and goes on
 * alone:
 *
 *  - A text long enough to be the front of a split takes in every text behind it,
 *    however short (the last part usually is), and even one that starts with a slash,
 *    since a split can fall just before a path. Only a command of the bot's is one.
 *    So that ordinary messages aren't held up, a shorter text waits for no parts.
 *  - A forward takes in the ones behind it, in `bundle`, and
 *    handlers/bundle.handler.ts sends the lot as one prompt, each message labelled
 *    with where it came from. A forward on its own gets an empty `bundle`, so it is
 *    labelled the same way.
 *  - A plain text waits FORWARD_COMMENT_WAIT_MS for forwards behind it, and leads
 *    them when they come. Text that arrives while forwards are being gathered joins
 *    them, so a comment typed just after works too.
 *
 * Anything else the sender sends or taps ends the wait of whatever is held, which
 * goes first (in-order.ts).
 *
 * Text that answers something doesn't wait for forwards: a command, a `!` line, an
 * answer to a question, or a reply to one of the bot's prompts. Those are taken
 * further down the chain, and holding them would only slow them down. What may be a
 * secret isn't held at all, nor taken in.
 *
 * Gathering is per sender, so two people in a group don't end up in one prompt. It
 * runs behind auth, so only an allowed sender's messages are held, and ahead of the
 * group mention gate, like the album collector: the gate then reads the whole, and
 * a mention in one part is for all of them. Ahead of the album collector, too, so the
 * parts of a forwarded album are gathered here, each with its own label. And ahead of
 * sequentialize, where the parts would wait behind the first one's turn.
 */

import { type Context, type MiddlewareFn } from 'grammy';
import type { Message, MessageEntity } from 'grammy/types';
import { config } from '../../config.js';
import { getBotCommandNames, getForwardedCommandNames } from '../../claude/command-parser.js';
import { mayBeSecret } from '../../claude/secret-request.js';
import { pickTaker } from '../../claude/typed-answer.js';
import { repliedForceReplyFlow } from '../../telegram/force-reply-tracker.js';
import { getSessionKeyFromCtx } from '../../utils/session-key.js';
import { absorb } from '../inbox.js';
import { keepOrder, senderKey, sentWithin } from './in-order.js';
import { isSecondPass } from './second-pass.js';

/**
 * How long after the last forward the lot is taken as complete. A client
 * forwards everything picked in one request, so they arrive within moments.
 */
export const FORWARD_GAP_MS = 1000;

/**
 * The shortest message that may have more parts coming. Clients split at 4096
 * characters but back up to a paragraph or word break to do it, so the front
 * part can come out well short of that.
 */
export const SPLIT_PART_MIN_LENGTH = 2000;

/** The other messages this one leads, or undefined when it leads none. */
export function bundleParts(message: object | undefined): Message[] | undefined {
  return (message as { bundle?: Message[] } | undefined)?.bundle;
}

/**
 * Whether this message carries the text of several. An edit to one of them can't
 * be applied, since it would replace the text of the lot. The mark is on the
 * message itself so it stays with a message saved to disk.
 */
export function wasSplit(message: object): boolean {
  return (message as { batched?: boolean }).batched === true;
}

interface Gathering {
  /** The parts of one text, the first of which leads all that's gathered here. */
  text: [Message, ...Message[]];
  /** Whether more parts may come. */
  split: boolean;
  /** Whether it can be the comment on what's forwarded behind it. */
  comments: boolean;
  /** What it leads, and how many of the lot are forwards. */
  bundle: Message[];
  forwards: number;
  /** The last to join, and how long the next can take. */
  last: Message;
  waitMs: number;
  timer: NodeJS.Timeout | undefined;
  close: () => void;
}

const isForward = (message: Message): boolean => message.forward_origin !== undefined;
const isPlainText = (message: Message): boolean => message.text !== undefined && !isForward(message);

function isSecret(ctx: Context, message: Message): boolean {
  const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
  return sessionKey !== undefined && mayBeSecret(sessionKey, message);
}

/** Whether a text message is answering something further down the chain, so it mustn't wait. */
function answersSomething(ctx: Context, message: Message): boolean {
  if (/^[/!]/.test(message.text ?? '') || repliedForceReplyFlow(ctx) || isSecret(ctx, message)) return true;
  const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
  return sessionKey !== undefined && pickTaker(sessionKey, message) !== undefined;
}

/** Whether a text can be the front of a split one. */
function mayBeSplit(ctx: Context, message: Message): boolean {
  return config.MESSAGE_BATCH_TIMEOUT_MS > 0 && (message.text?.length ?? 0) >= SPLIT_PART_MIN_LENGTH && !isSecret(ctx, message);
}

function isBotCommand(message: Message): boolean {
  const command = message.text?.match(/^\/(\w+)(?:@\w+)?(?:\s|$)/)?.[1];
  return command !== undefined && (getBotCommandNames().has(command) || getForwardedCommandNames().has(command));
}

/** Take a message in with the others, if it belongs with them. Whether it did. */
function takeIn(ctx: Context, message: Message, open: Gathering): boolean {
  if (!sentWithin(open.waitMs, open.last, message)) return false;
  if (isForward(message)) {
    if (!open.comments) return false;
    open.forwards++;
    open.split = false;
    open.bundle.push(message);
  } else if (!isPlainText(message)) {
    return false;
  } else if (open.split) {
    if (isBotCommand(message) || isSecret(ctx, message)) return false;
    open.text.push(message);
  } else {
    if (open.forwards === 0 || answersSomething(ctx, message)) return false;
    open.bundle.push(message);
  }
  absorb(message, open.text[0]);
  open.last = message;
  waitForMore(open, open.split ? config.MESSAGE_BATCH_TIMEOUT_MS : FORWARD_GAP_MS);
  return true;
}

function waitForMore(open: Gathering, ms: number): void {
  open.waitMs = ms;
  clearTimeout(open.timer);
  open.timer = setTimeout(open.close, ms);
}

/** The parts of a text as one, with what their entities point at. */
function joined(parts: Message[]): { text: string; entities: MessageEntity[] } {
  let text = '';
  const entities: MessageEntity[] = [];
  for (const [i, part] of parts.entries()) {
    if (i > 0) text += '\n';
    for (const entity of part.entities ?? []) entities.push({ ...entity, offset: entity.offset + text.length });
    text += part.text;
  }
  return { text, entities };
}

export function createTextMiddleware(): MiddlewareFn<Context> {
  const gathering = new Map<string, Gathering>();
  const takePlace = keepOrder();
  return async (ctx, next) => {
    const key = senderKey(ctx);
    if (!key || isSecondPass(ctx.update)) return next();

    const { message } = ctx;
    const open = gathering.get(key);
    if (message && open && takeIn(ctx, message, open)) return;

    const goOn = takePlace(key, next);
    open?.close();
    if (!message) return goOn();

    const forwarded = isForward(message);
    const split = isPlainText(message) && mayBeSplit(ctx, message);
    const comments = forwarded || (isPlainText(message) && !answersSomething(ctx, message));
    const waitMs = Math.max(
      split ? config.MESSAGE_BATCH_TIMEOUT_MS : 0,
      forwarded ? FORWARD_GAP_MS : comments ? config.FORWARD_COMMENT_WAIT_MS : 0,
    );
    if (waitMs <= 0) return goOn();

    const gathered: Gathering = {
      text: [message], split, comments, bundle: [], forwards: forwarded ? 1 : 0,
      last: message, waitMs, timer: undefined, close: () => {},
    };
    await new Promise<void>((resolve) => {
      gathered.close = () => {
        clearTimeout(gathered.timer);
        if (gathering.get(key) === gathered) gathering.delete(key);
        resolve();
      };
      waitForMore(gathered, waitMs);
      gathering.set(key, gathered);
    });

    const { text, bundle, forwards } = gathered;
    if (text.length > 1) {
      console.log(`[Texts] Put ${text.length} parts of a long text back together`);
      Object.assign(message, joined(text), { batched: true });
    }
    if (forwards > 0) {
      console.log(`[Texts] Gathered ${bundle.length + 1} messages, ${forwards} forwarded`);
      Object.assign(message, { bundle });
    }
    return goOn();
  };
}
