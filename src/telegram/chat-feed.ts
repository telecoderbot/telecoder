/**
 * What the bot itself says in its chats, for the web app (`telecoder web`) to
 * show: the answers to its commands, its notices, and what it asks.
 *
 * What Claude says is in Claude Code's log, and the app reads it there. The rest
 * used to be in Telegram only. It is noted here on its way out (track-chat.ts),
 * before Telegram has taken it, so the app has it at once, and also when Telegram
 * takes nothing for a while. Entries have ids of their own for the same reason.
 *
 * Of a file the bot sends, a copy is kept for as long as its entry is: the file itself
 * may be changed or gone by the time somebody opens it.
 *
 * On disk, where the web server reads it (web/threads.ts), and because a
 * question outlives a restart of the bot, and who asked doesn't send it again.
 */

import { AsyncLocalStorage } from 'async_hooks';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { BOT_ID } from '../config.js';
import { getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { sanitizeError } from '../utils/sanitize.js';
import { feedFileName, feedFilePath, feedSchema, type FeedEntry, type FeedFile } from './chat-feed-file.js';

export type { FeedEntry } from './chat-feed-file.js';

/** Past this the oldest go. */
const MAX_KEPT = 600;
const MAX_KEPT_PER_SESSION = 150;
/** Of files. Past this the copies of the oldest go, and only their names stay. */
const MAX_FILE_BYTES = 500 * 1024 * 1024;
/** Above all of Telegram's ids for messages in a chat, and those web-messages.ts makes up. */
const OWN_IDS_FROM = 3_000_000_000;

let entries: Map<number, FeedEntry> | undefined;
/** By session: the plan of the question that comes next. */
const plans = new Map<string, string>();
/** Whether copies that no entry has were cleared out: a crash can leave one. */
let tidied = false;
const visibility = new AsyncLocalStorage<'shown' | 'hidden' | 'noted'>();

const file = () => path.join(getStateDir(), feedFileName(BOT_ID));

function kept(): Map<number, FeedEntry> {
  return entries ??= new Map((readJsonFile(file(), feedSchema, 'Feed')?.entries ?? []).map((entry) => [entry.id, entry]));
}

function save(): void {
  writeJsonFile(file(), { entries: [...kept().values()] }, 'Feed');
}

const copyOf = (id: string) => path.join(getStateDir(), feedFilePath(BOT_ID, id));

function dropCopy({ file: sent }: FeedEntry): void {
  if (!sent?.id) return;
  try {
    fs.rmSync(copyOf(sent.id), { force: true });
  } catch (err) {
    console.warn('[Feed] Could not remove a file:', sanitizeError(err));
  }
}

function drop(entry: FeedEntry): void {
  kept().delete(entry.id);
  dropCopy(entry);
}

function tidyFiles(): void {
  const known = new Set([...kept().values()].map((entry) => entry.file?.id));
  for (const name of fs.readdirSync(copyOf(''))) if (!known.has(name)) fs.rmSync(copyOf(name), { force: true });
}

/** Keep a copy of a file, for the entry that is made with what this answers. */
export async function keepFile(name: string, data: Uint8Array): Promise<FeedFile> {
  fs.mkdirSync(copyOf(''), { recursive: true, mode: 0o700 });
  if (!tidied) {
    tidied = true;
    tidyFiles();
  }
  const id = randomBytes(16).toString('hex');
  try {
    await fs.promises.writeFile(copyOf(id), data, { mode: 0o600, flag: 'wx' });
  } catch (err) {
    fs.rmSync(copyOf(id), { force: true });
    throw err;
  }
  return { name, id, size: data.byteLength };
}

/** Make room, the oldest first. */
function limitFiles(): void {
  let bytes = 0;
  for (const entry of [...kept().values()].reverse()) {
    if (!entry.file?.id) continue;
    bytes += entry.file.size ?? 0;
    if (bytes <= MAX_FILE_BYTES) continue;
    dropCopy(entry);
    kept().set(entry.id, { ...entry, file: { name: entry.file.name } });
  }
}

/** Whether this is an id from here, and not one of Telegram's. */
export const isOwnId = (id: number) => id >= OWN_IDS_FROM;

function nextId(): number {
  const last = Math.max(0, ...kept().keys());
  // Not from the start again when the file is gone: an app may still have the old ones.
  return last ? last + 1 : OWN_IDS_FROM + (Math.floor(Date.now() / 1000) % 1_000_000_000);
}

/**
 * Send something the app shows in another way, or has no use for: what Claude
 * says, and how a turn is going. {@link inFeed} undoes it for a part of that.
 */
export const notInFeed = <T>(send: () => T): T => (visibility.getStore() === 'shown' ? send() : visibility.run('hidden', send));
export const inFeed = <T>(send: () => T): T => visibility.run('shown', send);
export const isHidden = () => visibility.getStore() === 'hidden';
/** For what comes out of the outbox: it was noted when it went in. */
export const alreadyInFeed = <T>(send: () => T): T => visibility.run('noted', send);
export const isInFeedAlready = () => visibility.getStore() === 'noted';

/** The next question in this session is about this plan. */
export function noteQuestionPlan(sessionKey: string, plan: string | null): void {
  if (plan === null) plans.delete(sessionKey);
  else plans.set(sessionKey, plan);
}

export function addToFeed(entry: Omit<FeedEntry, 'id' | 'at' | 'plan'>): FeedEntry {
  const plan = entry.kind === 'question' ? plans.get(entry.sessionKey) : undefined;
  if (plan) plans.delete(entry.sessionKey);
  const added: FeedEntry = { ...entry, id: nextId(), at: Date.now(), ...(plan ? { plan } : {}) };
  kept().set(added.id, added);
  const ofSession = feedOf(entry.sessionKey);
  for (const old of ofSession.slice(0, Math.max(0, ofSession.length - MAX_KEPT_PER_SESSION))) drop(old);
  for (const old of kept().values()) {
    if (kept().size <= MAX_KEPT) break;
    drop(old);
  }
  if (added.file) limitFiles();
  save();
  return added;
}

export function changeInFeed(id: number, change: Partial<FeedEntry>): FeedEntry | undefined {
  const entry = kept().get(id);
  if (!entry) return undefined;
  const changed = { ...entry, ...change };
  kept().set(id, changed);
  save();
  return changed;
}

export function removeFromFeed(id: number): void {
  const entry = kept().get(id);
  if (!entry) return;
  drop(entry);
  save();
}

/** An entry by its own id or by Telegram's. */
export function inFeedAs(chatId: number, messageId: number): FeedEntry | undefined {
  if (isOwnId(messageId)) return kept().get(messageId);
  return [...kept().values()].find((entry) => entry.messageId === messageId && entry.chatId === chatId);
}

/** What the feed has of a session, the oldest first. */
export function feedOf(sessionKey: string): FeedEntry[] {
  return [...kept().values()].filter((entry) => entry.sessionKey === sessionKey);
}

/** Note a command of the bot's that the user typed, so that its answer has something to answer. */
export function noteCommand(sessionKey: string, chatId: number, text: string): void {
  addToFeed({ kind: 'command', sessionKey, chatId, text, rows: [] });
}

/** The last thing the bot said in a session, if it asks for a reply to it that hasn't come. */
export function waitsForReply(sessionKey: string): FeedEntry | undefined {
  const last = feedOf(sessionKey).at(-1);
  return last?.takesReply ? last : undefined;
}
