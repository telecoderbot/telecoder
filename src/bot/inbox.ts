/**
 * What the bot has been given and hasn't dealt with yet, on disk.
 *
 * Telegram hands an update over once. From then on it only existed in this
 * process, in a middleware chain waiting for something: the forwards behind it,
 * the turn in front of it. A restart forgot all of those. A message waiting
 * behind a turn was gone, its "⏳ Queued" notice still standing over it.
 *
 * So every message goes in here as it comes past auth, and leaves once it has
 * been dealt with. What is still in here when the bot starts goes through the
 * middleware chain again, as it did the first time (resendWaiting in
 * middleware/queued-messages.ts), before any new update does.
 *
 * What "dealt with" means depends on what it is:
 *
 *  - A prompt, once its turn is over or it left the line for good: taken back,
 *    set aside (that store is its own), or handed to Claude mid-turn. If something
 *    is to follow it, that takes over its place (`succeed`).
 *  - A bot command, when its handler starts. Running one twice can do harm, and
 *    /botrebuild would never stop, so a command cut off halfway stays cut off.
 *    The exceptions carry a prompt or a question of the user's (`cmd` in bot.ts).
 *  - A button tap that has to wait its turn, the same way. One that sends Claude
 *    something stays until that turn is over, like the prompt it is.
 *  - Anything else, when its handler returns.
 *
 * What's written is a copy, not the update the handlers are holding, because the
 * middlewares rewrite that one as it passes: the album collector hangs the other
 * files on the first, the mention gate takes the mention out. The copy is made on
 * arrival and once more when the message joins the line, gathered and rewritten.
 * `inLine` says which of the two it is: the second kind goes past the gathering
 * the next time (middleware/second-pass.ts).
 *
 * A message being gathered into another one (`absorb`) stays in here until the
 * other joins the line with its contents.
 *
 * What starts a turn has the turn in here with it (bot/turns.ts): its prompt, and
 * a journal of what it has done so far (claude/journal.ts). So a turn that is
 * running when the bot goes down is gone on with where it was. A turn that a
 * schedule started comes in here when it is made.
 *
 * A message sent at an open request for a secret is never written down, nor the
 * turn it may become. It's in here in memory only, and ends with the bot. See
 * claude/secret-request.ts. Nor is what people in a group say to each other: a
 * message the group gates would stop is only written once it joins one that they
 * let by, or the line.
 *
 * Telegram can also hand over the last updates before a stop a second time, when
 * the bot goes down before it has confirmed them. The ids of the latest updates
 * are kept as well, so those are recognised.
 */

import * as path from 'path';
import { randomUUID } from 'crypto';
import type { Context, MiddlewareFn } from 'grammy';
import type { Message, Update } from 'grammy/types';
import { z } from 'zod';
import { BOT_ID, config } from '../config.js';
import { journalEntriesSchema, journalIn, memoryJournal, type Journal } from '../claude/journal.js';
import { mayBeSecret } from '../claude/secret-request.js';
import { reopen } from '../utils/closing.js';
import { ensureStateDir, getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { getSessionKeyFromCtx, type SessionKey } from '../utils/session-key.js';
import { resolveRole } from './access/group-access.js';
import { isAddressedToBot } from './middleware/group-mention.middleware.js';

/** How many update ids are remembered. A poll brings a hundred at most. */
const SEEN_MAX = 300;

/** A bot that has been up this long didn't crash on what it started with. */
const UP_FOR_GOOD_MS = 10 * 60_000;

/** How often the file says the bot is alive while something is waiting, so the next one knows how long nobody was. */
const ALIVE_EVERY_MS = 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const turnSchema = z.object({
  /** What Claude is sent. An upload's files are in it by the paths they were saved at, which is what attaches an image. */
  prompt: z.string(),
  /** What started the turn, for the log. */
  label: z.string(),
  /** The images among those files. A resend has to find them still there. */
  imagePaths: z.array(z.string()).optional(),
  /** Started by a schedule, so nobody may be there to answer or to tap anything. */
  scheduled: z.boolean().optional(),
  /** The entries of its journal: what it has done so far. */
  done: journalEntriesSchema,
});

/** A turn, as it is on disk while it waits or runs. */
export type StoredTurn = z.infer<typeof turnSchema>;

const itemSchema = z.object({
  sessionKey: z.string(),
  /** Kept whole, because any handler may read any of it. */
  update: z.custom<Update>((value) => isRecord(value) && (isRecord(value.message) || isRecord(value.callback_query))),
  /** It had joined the line: gathered, checked, and rewritten where that's needed. */
  inLine: z.boolean().optional(),
  /** The message in the chat that says it's waiting, or being worked on. It comes down with that. */
  ackId: z.number().optional(),
  /** Going in place of the turn, which is being stopped for it. */
  steering: z.boolean().optional(),
  /** Going in a branch of the conversation, for which a thread is being opened. */
  branching: z.boolean().optional(),
  /** The bot sent it through itself. The group gates had let the message by before, and took its mention out. */
  sentOn: z.boolean().optional(),
  /** It was handed to Claude with the result of this tool call, and the log has yet to show that it got there. */
  handedOver: z.object({ log: z.string(), toolUseId: z.string() }).optional(),
  /** What's to follow it once it's handled, in its place in line, as /refocus's task follows its compact. */
  then: z.custom<Partial<Message>>(isRecord).optional(),
  /** The turn it became. */
  turn: turnSchema.optional(),
  /** That turn has started, so it isn't waiting any more. */
  started: z.boolean().optional(),
  /** How many times a bot has started with it and crashed. */
  tries: z.number().optional(),
  /** What the handler of a command has done of it so far, for one that is run again. */
  done: journalEntriesSchema.optional(),
});

type StoredItem = z.infer<typeof itemSchema>;
/** What can change about an item while it's in here. */
type ItemState = Omit<StoredItem, 'sessionKey' | 'update'>;

export interface InboxItem extends StoredItem {
  readonly key: string;
}

const fileSchema = z.object({
  items: z.array(z.unknown()),
  seen: z.array(z.number()).optional(),
  aliveAt: z.number().optional(),
});

/** In the order they arrived, and those in line in the order they joined it. */
const items = new Map<string, InboxItem>();
const byUpdate = new WeakMap<Update, InboxItem>();
/** What the file has of each item's update. */
const copies = new WeakMap<InboxItem, Update>();
/** The items the file doesn't have: what's in them can be a secret Claude asked for, or isn't for the bot. */
const unwritten = new WeakMap<InboxItem, 'secret' | 'overheard'>();
/** The message each gathered message went into. */
const absorbedInto = new WeakMap<Message, Message>();
/** Told once an item has joined the line, or never will. */
const lineWatchers = new WeakMap<InboxItem, () => void>();

/** The latest update ids, oldest first. */
let seen: number[] = [];
/** When the bot that wrote the file last did. */
let aliveBefore: number | undefined;
let aliveTimer: NodeJS.Timeout | null = null;
let triesTimer: NodeJS.Timeout | null = null;

function inboxFile(): string {
  return path.join(getStateDir(), `inbox-${BOT_ID}.json`);
}

function save(): void {
  ensureStateDir(getStateDir(), 'Inbox');
  const stored = [...items.values()].filter((item) => !unwritten.has(item)).map((item) => {
    const { key: _key, ...state } = item;
    return { ...state, update: copies.get(item) };
  });
  writeJsonFile(inboxFile(), { aliveAt: Date.now(), seen, items: stored }, 'Inbox');
  if (items.size === 0 && aliveTimer) {
    clearInterval(aliveTimer);
    aliveTimer = null;
  } else if (items.size > 0 && !aliveTimer) {
    aliveTimer = setInterval(save, ALIVE_EVERY_MS);
    aliveTimer.unref();
  }
}

function keyOf(sessionKey: SessionKey, { message, callback_query: tap }: Update): string {
  if (!message) return `tap#${tap?.id}`;
  // A schedule's turn is in no message (synthetic-ctx.ts), and two can wait at once.
  if (!message.message_id) return `own#${randomUUID()}`;
  // By session, since a message sent on into another thread keeps its id.
  return `${sessionKey}#${message.message_id}`;
}

/** Whether there is anything in a message to deal with, as opposed to a note that a thread was renamed. */
function hasContent(m: Message): boolean {
  return !!(m.text || m.caption || m.photo || m.document || m.video || m.audio || m.voice
    || m.video_note || m.animation || m.sticker || m.location || m.contact || m.poll || m.venue);
}

function make(sessionKey: SessionKey, update: Update, state: ItemState): InboxItem {
  const item: InboxItem = { key: keyOf(sessionKey, update), sessionKey, update, ...state };
  byUpdate.set(update, item);
  copies.set(item, structuredClone(update));
  return item;
}

function add(sessionKey: SessionKey, update: Update, state: ItemState = {}): InboxItem {
  const item = make(sessionKey, update, state);
  items.set(item.key, item);
  return item;
}

/** Read what the last bot left. Called once, before updates flow. */
export function initInbox(): void {
  const file = readJsonFile(inboxFile(), fileSchema, 'Inbox');
  if (!file) return;
  seen = file.seen ?? [];
  aliveBefore = file.aliveAt;
  for (const entry of file.items) {
    // One by one: an entry this build can't read shouldn't cost the others.
    const parsed = itemSchema.safeParse(entry);
    if (!parsed.success) {
      console.warn('[Inbox] Dropped an entry that could not be read:', parsed.error.message);
      continue;
    }
    const { sessionKey, update, ...state } = parsed.data;
    // A build from before turns were kept ended them with the bot (startup/notices.ts).
    if (!state.started || state.turn) add(sessionKey, update, state);
  }
}

/** Forget what's in memory, leaving the file. Test seam, standing in for a restart. */
export function forgetInbox(): void {
  items.clear();
  seen = [];
  aliveBefore = undefined;
  reopen();
  if (aliveTimer) clearInterval(aliveTimer);
  aliveTimer = null;
  if (triesTimer) clearTimeout(triesTimer);
  triesTimer = null;
}

/** Everything still to be dealt with: the turns under way, then those in line in its order, then the rest. */
export function waitingItems(): InboxItem[] {
  const place = (item: InboxItem): number => (item.started ? 0 : item.inLine ? 1 : 2);
  return [...items.values()].sort((a, b) => place(a) - place(b));
}

/** How long there was no bot, going by when the last one wrote the file. */
export function downForMs(): number {
  return aliveBefore === undefined ? 0 : Math.max(0, Date.now() - aliveBefore);
}

/** The item for an update on its way through the chain, unless it has been dealt with. */
export function itemOf(update: Update): InboxItem | undefined {
  return byUpdate.get(update);
}

/** Whether the next bot goes on with this update when this one stops now. */
export function goesOnAfterRestart(update: Update): boolean {
  const item = byUpdate.get(update);
  return item !== undefined && !unwritten.has(item);
}

/** The items waiting or being handled in one conversation. */
export function itemsIn(sessionKey: SessionKey): InboxItem[] {
  return [...items.values()].filter((item) => item.sessionKey === sessionKey);
}

/**
 * Put in an update the bot sends through the chain itself. Whoever does that
 * settles it, once it's through. It takes the place of the item for the
 * same message, as when a message that is waiting is asked as /btw instead.
 */
export function keep(sessionKey: SessionKey, update: Update, state: ItemState = {}): InboxItem {
  const item = add(sessionKey, update, state);
  save();
  return item;
}

/**
 * `item` has been handled, and `update` goes on in its place in line. In the file
 * the one takes the place of the other, so a restart finds one of the two.
 */
export function succeed(item: InboxItem, update: Update, state: ItemState = {}): InboxItem {
  const next = make(item.sessionKey, update, { ...state, inLine: true });
  const kept = unwritten.get(item);
  if (kept) unwritten.set(next, kept);
  const inOrder = [...items.values()].map((one) => (one === item ? next : one));
  items.clear();
  for (const one of inOrder) items.set(one.key, one);
  drop(item);
  save();
  return next;
}

/** Back in, for a message that left the line and then got its place in it back. It may have been edited meanwhile. */
export function putBack(item: InboxItem | undefined, changes: ItemState): void {
  if (!item) return;
  items.set(item.key, item);
  byUpdate.set(item.update, item);
  copies.set(item, structuredClone(item.update));
  noteOn(item, changes);
}

/** Note something about an item, if it's still in here. */
export function noteOn(item: InboxItem | undefined, changes: ItemState): void {
  if (!item || items.get(item.key) !== item) return;
  Object.assign(item, changes);
  save();
}

/** This bot goes on with it. Counted before it does, so that one that crashes on it leaves the count behind. */
export function countTry(item: InboxItem): void {
  noteOn(item, { tries: (item.tries ?? 0) + 1 });
  triesTimer ??= setTimeout(forgetTries, UP_FOR_GOOD_MS).unref();
}

function forgetTries(): void {
  triesTimer = null;
  for (const item of items.values()) delete item.tries;
  save();
}

/**
 * The journal of the turn an item became. It goes to disk with the item, and
 * nowhere any more once the item has been dealt with. See journalIn for `caughtUp`.
 */
export function journalOfTurn(item: InboxItem, turn: StoredTurn, caughtUp?: () => void): Journal {
  return journalIn(turn.done, () => noteOn(item, {}), caughtUp);
}

/**
 * The journal of whoever handles an update, for a command that is run again when a
 * restart cuts it off. For an update that isn't in here it ends with the bot.
 */
export function journalOfUpdate(update: Update): Journal {
  const item = byUpdate.get(update);
  return item ? journalIn(item.done ??= {}, () => noteOn(item, {})) : memoryJournal();
}

/** The message was edited while it waited, and the edit is in the update the handlers hold. */
export function noteEdited(item: InboxItem | undefined): void {
  if (!item || items.get(item.key) !== item) return;
  copies.set(item, structuredClone(item.update));
  save();
}

/**
 * The item for a message that is still on its way to the line, such as one that is
 * being gathered with others. Not for a command, whose handler may have read it.
 */
export function onItsWay(message: Message): InboxItem | undefined {
  const sessionKey = getSessionKeyFromCtx({ chat: message.chat, message })?.sessionKey;
  const item = sessionKey ? items.get(keyOf(sessionKey, { message } as Update)) : undefined;
  return item && !item.inLine && !item.update.message?.text?.startsWith('/') ? item : undefined;
}

/** The messages gathered into this one, which leave with it. */
function partsOf(item: InboxItem): InboxItem[] {
  const lead = item.update.message;
  if (!lead) return [];
  return [...items.values()].filter((other) => other.update.message && absorbedInto.get(other.update.message) === lead);
}

function drop(item: InboxItem): boolean {
  if (byUpdate.get(item.update) === item) byUpdate.delete(item.update);
  lineWatchers.get(item)?.();
  if (items.get(item.key) !== item) return false;
  return items.delete(item.key);
}

/** It has been dealt with, and what was gathered into it with it. */
export function settle(item: InboxItem | undefined): void {
  if (!item) return;
  const going = [item, ...partsOf(item)];
  const written = going.some((one) => !unwritten.has(one));
  const gone = going.map(drop);
  if (written && gone.includes(true)) save();
}

/** It has been through the chain, which deals with it, unless it was gathered into another message: then it leaves with that one. */
export function settleUnlessGathered(item: InboxItem): void {
  const { message } = item.update;
  if (!message || !absorbedInto.has(message)) settle(item);
}

/** `part` goes on in `lead`, whose handling is now what deals with it. */
export function absorb(part: Message, lead: Message): void {
  const item = [...items.values()].find(({ update }) => update.message === lead);
  if (!item) return;
  absorbedInto.set(part, lead);
  // One mention of the bot is for all of them.
  const together = [item, ...partsOf(item)];
  const overheard = together.filter((one) => unwritten.get(one) === 'overheard');
  if (overheard.length === 0 || overheard.length === together.length) return;
  for (const one of overheard) unwritten.delete(one);
  save();
}

/**
 * The update has joined the line. From here the copy is the message as the
 * handlers will get it, and the ones gathered into it are in it.
 *
 * A tap goes in here rather than on arrival: only the ones that wait their turn
 * come this far.
 */
export function joinedLine(ctx: Context): InboxItem | undefined {
  const { update } = ctx;
  let item = byUpdate.get(update);
  if (!item && update.callback_query) {
    const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
    if (!sessionKey) return undefined;
    item = add(sessionKey, update);
  }
  if (!item) return undefined;
  if (!item.inLine) {
    if (unwritten.get(item) === 'overheard') unwritten.delete(item);
    for (const part of partsOf(item)) {
      if (unwritten.get(part) === 'secret') unwritten.set(item, 'secret');
      drop(part);
    }
    // To the end: the line is in the order they got here.
    items.delete(item.key);
    items.set(item.key, item);
    item.inLine = true;
    copies.set(item, structuredClone(update));
    save();
  }
  lineWatchers.get(item)?.();
  return item;
}

/** Resolves once `item` is in line, or was dealt with before it got there. */
export function whenInLine(item: InboxItem): Promise<void> {
  return new Promise((resolve) => { lineWatchers.set(item, resolve); });
}

/** Whether this update came by before. Noted either way. */
function isRepeat(id: number): boolean {
  if (seen.includes(id)) return true;
  seen.push(id);
  if (seen.length > SEEN_MAX) seen.splice(0, seen.length - SEEN_MAX);
  return false;
}

/** Whether the group gates would let this message by, going by nothing but itself. */
function isForBot(ctx: Context): boolean {
  if (ctx.chat?.type !== 'group' && ctx.chat?.type !== 'supergroup') return true;
  if (config.GROUP_REQUIRE_MENTION && !isAddressedToBot(ctx)) return false;
  return ctx.from !== undefined && resolveRole(ctx.chat.id, ctx.from.id) !== 'spectator';
}

/** The item for an update that has just come in, or null for one that isn't kept. */
function arrived(ctx: Context): InboxItem | null {
  const { message } = ctx;
  if (!message || !hasContent(message)) return null;
  const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
  if (!sessionKey) return null;
  const item = add(sessionKey, ctx.update);
  if (mayBeSecret(sessionKey, message)) unwritten.set(item, 'secret');
  else if (!isForBot(ctx)) unwritten.set(item, 'overheard');
  return item;
}

/** For a message that came in when nobody could tell yet: it's kept after all, unless it can be a secret. */
export function judgeSecretAgain(update: Update): void {
  const item = byUpdate.get(update);
  if (!item || !update.message || unwritten.get(item) !== 'secret' || mayBeSecret(item.sessionKey, update.message)) return;
  unwritten.delete(item);
  save();
}

/** Registered right behind auth, so a stranger's messages don't get this far. */
export const keepUntilHandled: MiddlewareFn<Context> = async (ctx, next) => {
  // On its way through again, by the bot's own hand. Whoever sent it settles it.
  if (byUpdate.has(ctx.update)) return next();
  if (isRepeat(ctx.update.update_id)) {
    console.log(`[Inbox] Telegram handed over update ${ctx.update.update_id} twice, ignoring the second`);
    return;
  }
  const item = arrived(ctx);
  // For its id too, whatever it is. What's said past the bot isn't handled, so twice is no harm.
  if (!item || unwritten.get(item) !== 'overheard') save();
  if (!item) return next();
  try {
    await next();
  } finally {
    settleUnlessGathered(item);
  }
};

/**
 * The bot is on its way out. What's in here stays, for the next bot to go on
 * with, and so does what comes in until the process ends.
 */
export function closeInbox(): void {
  if (!triesTimer) return;
  // It didn't crash on what it started with.
  clearTimeout(triesTimer);
  forgetTries();
}
