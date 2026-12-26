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
 *  - A prompt, once its turn has started or it left the line for good: taken
 *    back, set aside (that store is its own), or handed to Claude mid-turn.
 *  - A bot command, when its handler starts. Running one twice can do harm, and
 *    /botrebuild would never stop, so a command cut off halfway stays cut off.
 *    The exceptions carry a prompt of the user's (`cmd` in bot.ts).
 *  - A button tap that has to wait its turn, the same way.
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
 * A message sent at an open request for a secret is never written down. See
 * claude/secret-request.ts.
 *
 * Telegram can also hand over the last updates before a stop a second time, when
 * the bot goes down before it has confirmed them. The ids of the latest updates
 * are kept as well, so those are recognised.
 */

import * as path from 'path';
import type { Context, MiddlewareFn } from 'grammy';
import type { Message, Update } from 'grammy/types';
import { z } from 'zod';
import { BOT_ID } from '../config.js';
import { hasPendingSecret } from '../claude/secret-request.js';
import { ensureStateDir, getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { getSessionKeyFromCtx, type SessionKey } from '../utils/session-key.js';
import { isStaleMessage } from './middleware/stale-filter.js';

/** How many update ids are remembered. A poll brings a hundred at most. */
const SEEN_MAX = 300;

/** How often the file says the bot is alive while something is waiting, so the next one knows how long nobody was. */
const ALIVE_EVERY_MS = 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const itemSchema = z.object({
  sessionKey: z.string(),
  /** Kept whole, because any handler may read any of it. */
  update: z.custom<Update>((value) => isRecord(value) && (isRecord(value.message) || isRecord(value.callback_query))),
  /** It had joined the line: gathered, checked, and rewritten where that's needed. */
  inLine: z.boolean().optional(),
  /** The "⏳ Queued" notice in the chat. */
  ackId: z.number().optional(),
  /** Going in place of the turn, which is being stopped for it. */
  steering: z.boolean().optional(),
  /** What's to follow it once it's handled, as /refocus's task follows its compact. */
  then: z.custom<Partial<Message>>(isRecord).optional(),
  /** Its turn has started, so it isn't waiting any more. */
  started: z.boolean().optional(),
  /** How many times a bot has started with it and crashed. */
  tries: z.number().optional(),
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
/** The message each gathered message went into. */
const absorbedInto = new WeakMap<Message, Message>();
/** Told once an item has joined the line, or never will. */
const lineWatchers = new WeakMap<InboxItem, () => void>();

/** The latest update ids, oldest first. */
let seen: number[] = [];
/** When the bot that wrote the file last did. */
let aliveBefore: number | undefined;
let aliveTimer: NodeJS.Timeout | null = null;
let closing = false;

function inboxFile(): string {
  return path.join(getStateDir(), `inbox-${BOT_ID}.json`);
}

function save(): void {
  ensureStateDir(getStateDir(), 'Inbox');
  const stored = [...items.values()].map((item) => {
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

function keyOf(sessionKey: SessionKey, update: Update): string {
  // By session, since a message sent on into another thread keeps its id.
  return update.message ? `${sessionKey}#${update.message.message_id}` : `tap#${update.callback_query?.id}`;
}

/** Whether there is anything in a message to deal with, as opposed to a note that a thread was renamed. */
function hasContent(m: Message): boolean {
  return !!(m.text || m.caption || m.photo || m.document || m.video || m.audio || m.voice
    || m.video_note || m.animation || m.sticker || m.location || m.contact || m.poll || m.venue);
}

function add(sessionKey: SessionKey, update: Update, state: ItemState = {}): InboxItem {
  const item: InboxItem = { key: keyOf(sessionKey, update), sessionKey, update, ...state };
  items.set(item.key, item);
  byUpdate.set(update, item);
  copies.set(item, structuredClone(update));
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
    // A turn ends with the bot that ran it, and says so (startup/notices.ts).
    if (!state.started) add(sessionKey, update, state);
  }
}

/** Forget what's in memory, leaving the file. Test seam, standing in for a restart. */
export function forgetInbox(): void {
  items.clear();
  seen = [];
  aliveBefore = undefined;
  closing = false;
  if (aliveTimer) clearInterval(aliveTimer);
  aliveTimer = null;
}

/** Everything still to be dealt with, those in line first and in its order. */
export function waitingItems(): InboxItem[] {
  const all = [...items.values()];
  return [...all.filter((item) => item.inLine), ...all.filter((item) => !item.inLine)];
}

/** How long there was no bot, going by when the last one wrote the file. */
export function downForMs(): number {
  return aliveBefore === undefined ? 0 : Math.max(0, Date.now() - aliveBefore);
}

/** The item for an update on its way through the chain, unless it has been dealt with. */
export function itemOf(update: Update): InboxItem | undefined {
  return byUpdate.get(update);
}

/** The items waiting or being handled in one conversation. */
export function itemsIn(sessionKey: SessionKey): InboxItem[] {
  return [...items.values()].filter((item) => item.sessionKey === sessionKey);
}

/**
 * Put in an update the bot sends through the chain itself. Whoever does that
 * settles it, once it's through. It takes the place of the item for the
 * same message, as when /steer sends its own text on.
 */
export function keep(sessionKey: SessionKey, update: Update, state: ItemState = {}): InboxItem {
  const item = add(sessionKey, update, state);
  save();
  return item;
}

/** Back in, for a message that left the line and then got its place in it back. */
export function putBack(item: InboxItem | undefined, changes: ItemState): void {
  if (!item) return;
  items.set(item.key, item);
  byUpdate.set(item.update, item);
  noteOn(item, changes);
}

/** Note something about an item, if it's still in here. */
export function noteOn(item: InboxItem | undefined, changes: ItemState): void {
  if (!item || items.get(item.key) !== item) return;
  Object.assign(item, changes);
  save();
}

/** The message was edited while it waited, and the edit is in the update the handlers hold. */
export function noteEdited(item: InboxItem | undefined): void {
  if (!item || items.get(item.key) !== item) return;
  copies.set(item, structuredClone(item.update));
  save();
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
  const gone = [item, ...partsOf(item)].map(drop);
  if (gone.includes(true)) save();
}

/** `part` goes on in `lead`, whose handling is now what deals with it. */
export function absorb(part: Message, lead: Message): void {
  if ([...items.values()].some((item) => item.update.message === lead)) absorbedInto.set(part, lead);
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
    partsOf(item).forEach(drop);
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

/** The item for an update that has just come in, or null for one that isn't kept. */
function arrived(ctx: Context): InboxItem | null {
  const { message } = ctx;
  if (!message || !hasContent(message) || isStaleMessage(message.date)) return null;
  const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
  if (!sessionKey || hasPendingSecret(sessionKey)) return null;
  return add(sessionKey, ctx.update);
}

/** Registered right behind auth, so a stranger's messages are never written down. */
export const keepUntilHandled: MiddlewareFn<Context> = async (ctx, next) => {
  // On its way through again, by the bot's own hand. Whoever sent it settles it.
  if (byUpdate.has(ctx.update)) return next();
  if (isRepeat(ctx.update.update_id)) {
    console.log(`[Inbox] Telegram handed over update ${ctx.update.update_id} twice, ignoring the second`);
    return;
  }
  const item = arrived(ctx);
  save();
  if (!item) return next();
  try {
    await next();
  } finally {
    if (!ctx.message || !absorbedInto.has(ctx.message)) settle(item);
  }
};

/**
 * The bot is on its way out: nothing new starts. What's in here stays, for the
 * next bot to go on with, and so does what comes in until the process ends.
 */
export function closeInbox(): void {
  closing = true;
  // It didn't crash on them.
  for (const item of items.values()) delete item.tries;
  save();
}

/** Stops whoever calls it once the bot is on its way out. For the moment before something starts that has to be finished. */
export async function unlessClosing(): Promise<void> {
  if (closing) await new Promise<never>(() => {});
}
