/**
 * Naming the threads of a private chat after what they're about.
 *
 * A message sent from a bot's "All" view starts a new thread, and Telegram
 * names it "New chat" and flags the name as implicit: one the bot is expected
 * to replace. The session topic (Haiku's summary, or what the agent set with
 * telecoder_set_topic) already says what the thread is about, so every topic
 * change is passed on to the thread with editForumTopic. Only the topic's
 * first half goes in: the broad area, which stays put while the second half,
 * the task of the moment, changes with every message. The project's folder
 * name goes in front, since one bot's threads can each be in another project.
 *
 * A name the user gave the thread is theirs, and is never overwritten: one
 * typed when creating the thread, or a rename seen afterwards. Group forum
 * topics are left alone entirely; people name those for each other.
 *
 * In front of the topic's name go the thread's prefix (🌱 for a branch, 📌
 * for a kept thread) and, before that, a status mark: ❓ while the thread
 * waits on its user (waiting-mark.ts). The name is worked out from those parts
 * when a rename goes out, and one rename per thread is on its way at a time,
 * so a rename held for the cooldown or behind a slow one always sends the
 * latest of everything.
 *
 * Who owns each thread's name, and what we last set it to, is kept per bot
 * so a restart neither forgets a user's rename nor re-sends the same name.
 */

import * as path from 'path';
import { z } from 'zod';
import type { Api, Bot, Context, NextFunction } from 'grammy';
import { BOT_ID } from '../config.js';
import { ensureStateDir, getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { buildSessionKey, parseSessionKey } from '../utils/session-key.js';
import { TOPIC_PART_SEPARATOR } from '../claude/auto-topic-haiku.js';

/** Telegram's limit on a topic name. */
const MAX_NAME_LENGTH = 128;
/**
 * At most one rename per thread per this long. The topic can change several
 * times in a few seconds (Haiku's guess, then the agent's own), and each
 * rename leaves a service message in the thread; only the last one matters.
 */
const RENAME_COOLDOWN_MS = 60_000;

const titleSchema = z.object({
  /** 'user' names are never touched; 'implicit' and 'bot' ones are ours to replace. */
  owner: z.enum(['implicit', 'bot', 'user']),
  name: z.string().optional(),
  /** Goes in front of every name we give the thread, e.g. 🌱 for a branch's. */
  prefix: z.string().optional(),
  /**
   * The status mark the name carries now, in front of the prefix: ❓ while the
   * thread waits on its user (waiting-mark.ts). Nobody's choice, and only true
   * while the bot runs, so startup takes any one left behind off again.
   */
  status: z.string().optional(),
});
const fileSchema = z.object({ threads: z.record(z.string(), titleSchema) });
type ThreadTitle = z.infer<typeof titleSchema>;

/** A rename that failed while a status mark was changing is tried again this often. */
const MAX_STATUS_RETRIES = 3;

const STATE_DIR = getStateDir();
const STATE_FILE = path.join(STATE_DIR, `thread-titles-${BOT_ID}.json`);

let threads: Record<string, ThreadTitle> | undefined;
let api: Api | undefined;

/**
 * What each thread's name should be, apart from its prefix: the name the
 * latest topic gives (`base`) and the status mark. The name itself is
 * worked out from these when a rename goes out, so a rename held for the
 * cooldown, or one waiting behind another still on its way, always sends the
 * latest of everything rather than what was asked for when it was queued.
 */
interface Wanted {
  base?: string;
  status: string;
}
const wanted = new Map<string, Wanted>();
const lastRenameAt = new Map<string, number>();
/** Renames held for the cooldown, one per thread. */
const held = new Map<string, NodeJS.Timeout>();
/**
 * The editForumTopic call on its way for each thread. One at a time per
 * thread: autoRetry can hold a call for up to a minute after a 429, and a
 * second rename sent meanwhile could land first and be overwritten by the
 * older one.
 */
const inFlight = new Map<string, Promise<void>>();
const failures = new Map<string, number>();

function state(): Record<string, ThreadTitle> {
  if (!threads) {
    ensureStateDir(STATE_DIR, 'ThreadTitles');
    threads = { ...(readJsonFile(STATE_FILE, fileSchema, 'ThreadTitles')?.threads ?? {}) };
  }
  return threads;
}

function record(sessionKey: string, title: ThreadTitle): void {
  state()[sessionKey] = title;
  writeJsonFile(STATE_FILE, { threads: state() }, 'ThreadTitles');
}

/**
 * The name a topic gives a thread: its first half, the broad area, which
 * holds still while the second half follows each message. A topic set by
 * hand or by the agent has no halves and goes in whole.
 *
 * The project leads, so it survives the thread list cutting names short. It
 * is left out when the topic already names it, as Haiku's often does, and is
 * the whole name while there is no topic yet, as just after a project switch.
 */
export function threadName(topic: string, prefix = '', project = ''): string {
  const general = topic.split(TOPIC_PART_SEPARATOR)[0].trim();
  const showProject = project && !general.toLowerCase().includes(project.toLowerCase());
  const name = [showProject ? project : '', general].filter(Boolean).join(TOPIC_PART_SEPARATOR);
  if (!name) return '';
  return `${prefix}${name}`.slice(0, MAX_NAME_LENGTH);
}

/**
 * Take on a thread the bot created itself, under the name it was created
 * with, so the topic it inherits isn't sent straight back as a rename.
 */
export function adoptThread(sessionKey: string, name: string, prefix?: string): void {
  record(sessionKey, { owner: 'bot', name, ...(prefix ? { prefix } : {}) });
  const base = prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
  wanted.set(sessionKey, { ...(base ? { base } : {}), status: '' });
}

/** A thread of a private chat, which is the only kind we name. */
function isPrivateThread(sessionKey: string): boolean {
  const { chatId, threadId } = parseSessionKey(sessionKey);
  return threadId !== undefined && chatId > 0;
}

/**
 * Whether a topic for this session would end up as a thread name — for the
 * auto-topic side call, which otherwise only runs when something displays it.
 */
export function namesThread(sessionKey: string): boolean {
  return api !== undefined && isPrivateThread(sessionKey) && state()[sessionKey]?.owner !== 'user';
}

/**
 * Learn who named each thread from the messages that pass by: the creation
 * notice every thread message replies to says whether its name was implicit,
 * and a rename notice is the user's (the bot gets no updates for its own).
 */
function observe(ctx: Context): void {
  const msg = ctx.message;
  if (!msg?.is_topic_message || msg.message_thread_id === undefined) return;
  const sessionKey = buildSessionKey(msg.chat.id, msg.message_thread_id);
  if (!isPrivateThread(sessionKey)) return;

  const edited = msg.forum_topic_edited;
  if (edited?.name !== undefined && msg.from?.id !== ctx.me.id) {
    // Logged in full while it's new: whether Telegram's own names for threads
    // arrive this way, as the user's, is not documented.
    console.log(`[ThreadTitles] ${sessionKey} renamed to "${edited.name}" by ${msg.from?.is_bot ? 'bot' : 'user'} ${msg.from?.id}`);
    if (edited.name === state()[sessionKey]?.name) return;
    record(sessionKey, { owner: 'user', name: edited.name });
    unhold(sessionKey);
    wanted.delete(sessionKey);
    return;
  }

  if (state()[sessionKey]) return;
  const created = msg.forum_topic_created ?? msg.reply_to_message?.forum_topic_created;
  if (!created) return;
  record(sessionKey, { owner: created.is_name_implicit ? 'implicit' : 'user', name: created.name });
}

/** The name without its status mark and prefix: what the topic gave it. */
function baseOf(title: ThreadTitle | undefined): string {
  let name = title?.name ?? '';
  if (title?.status && name.startsWith(title.status)) name = name.slice(title.status.length);
  if (title?.prefix && name.startsWith(title.prefix)) name = name.slice(title.prefix.length);
  return name;
}

function wantedOf(sessionKey: string): Wanted {
  let w = wanted.get(sessionKey);
  if (!w) {
    const title = state()[sessionKey];
    const base = baseOf(title);
    w = { ...(base ? { base } : {}), status: title?.status ?? '' };
    wanted.set(sessionKey, w);
  }
  return w;
}

/** The name the thread should have now: '' while there's nothing to name it after. */
function targetName(sessionKey: string): string {
  const w = wantedOf(sessionKey);
  if (!w.base) return '';
  return `${w.status}${state()[sessionKey]?.prefix ?? ''}${w.base}`.slice(0, MAX_NAME_LENGTH);
}

function unhold(sessionKey: string): void {
  const timer = held.get(sessionKey);
  if (timer) clearTimeout(timer);
  held.delete(sessionKey);
}

function hold(sessionKey: string, waitMs: number): void {
  if (held.has(sessionKey)) return;
  const timer = setTimeout(() => {
    held.delete(sessionKey);
    void flush(sessionKey);
  }, waitMs);
  timer.unref?.();
  held.set(sessionKey, timer);
}

/**
 * Bring the thread's name in line with what it should be. A rename inside the
 * cooldown is held until it runs out, unless `now`; one behind a rename still
 * on its way waits for that one. Resolves once the rename this call started,
 * if any, has been answered.
 */
function flush(sessionKey: string, now = false): Promise<void> {
  if (!api || !isPrivateThread(sessionKey)) return Promise.resolve();
  const current = state()[sessionKey];
  if (current?.owner === 'user') {
    unhold(sessionKey);
    return Promise.resolve();
  }
  const running = inFlight.get(sessionKey);
  if (running) return running.then(() => flush(sessionKey, now));

  const name = targetName(sessionKey);
  if (!name || name === current?.name) {
    unhold(sessionKey);
    return Promise.resolve();
  }
  const wait = now ? 0 : (lastRenameAt.get(sessionKey) ?? 0) + RENAME_COOLDOWN_MS - Date.now();
  if (wait > 0) {
    hold(sessionKey, wait);
    return Promise.resolve();
  }
  unhold(sessionKey);
  const sending = rename(sessionKey, name, wantedOf(sessionKey).status)
    .finally(() => inFlight.delete(sessionKey));
  inFlight.set(sessionKey, sending);
  return sending;
}

async function rename(sessionKey: string, name: string, status: string): Promise<void> {
  const { chatId, threadId } = parseSessionKey(sessionKey);
  lastRenameAt.set(sessionKey, Date.now());
  try {
    await api!.editForumTopic(chatId, threadId!, { name });
    failures.delete(sessionKey);
    // Read again: the prefix may have changed while the call was out.
    const prefix = state()[sessionKey]?.prefix;
    record(sessionKey, { owner: 'bot', name, ...(prefix ? { prefix } : {}), ...(status ? { status } : {}) });
  } catch (err) {
    console.debug(`[ThreadTitles] Failed to rename ${sessionKey}:`, err instanceof Error ? err.message : err);
    // A topic's rename can wait for the next one, but a status mark that
    // didn't go on or come off says the wrong thing until then.
    const tries = (failures.get(sessionKey) ?? 0) + 1;
    failures.set(sessionKey, tries);
    if (tries <= MAX_STATUS_RETRIES && (state()[sessionKey]?.status ?? '') !== wantedOf(sessionKey).status) {
      hold(sessionKey, RENAME_COOLDOWN_MS);
    }
  }
}

/**
 * Renames still to make: held for the cooldown, or on their way to Telegram.
 * For /botrebuild's "when idle", which would otherwise restart over them.
 */
export function renamesOutstanding(): number {
  return held.size + inFlight.size;
}

/**
 * Pass a new session topic on to the thread's name. A no-op outside private
 * threads, for an empty topic in no known project, and for a name the user
 * chose. Renames inside the cooldown are held and only the latest one is sent
 * when it runs out.
 */
export function syncThreadTitle(sessionKey: string, topic: string, project?: string): void {
  if (!namesThread(sessionKey)) return;
  const base = threadName(topic, '', project);
  if (!base) return;
  wantedOf(sessionKey).base = base;
  void flush(sessionKey);
}

/**
 * Put a status mark in front of the thread's name, or take it off with ''.
 * Unlike a mark the user asked for, this goes through the cooldown: it says
 * how the thread is doing, and nobody is looking at it change. A no-op for a
 * name the user chose.
 */
export function setThreadStatus(sessionKey: string, status: string): void {
  if (!namesThread(sessionKey)) return;
  const w = wantedOf(sessionKey);
  if (w.status === status) return;
  w.status = status;
  failures.delete(sessionKey);
  void flush(sessionKey);
}

/**
 * Put `mark` in front of the thread's name, or take it off, and rename the
 * thread now rather than after the cooldown: it's what the user just asked
 * for. The mark joins the prefix, so every later rename keeps it, next to a
 * branch's 🌱. A name the user chose is left as it is.
 *
 * 'renamed' when the thread now has the name, 'user-named' for a name that's
 * the user's, 'unnamed' for a thread the bot doesn't name (a group's topic,
 * one it has never seen a name for) or a rename Telegram refused.
 */
export async function markThreadName(
  sessionKey: string,
  mark: string,
  on: boolean,
): Promise<'renamed' | 'user-named' | 'unnamed'> {
  const current = state()[sessionKey];
  if (!api || !isPrivateThread(sessionKey) || !current?.name) return 'unnamed';
  if (current.owner === 'user') return 'user-named';

  // Before the prefix changes, so the name's base is still read right.
  wantedOf(sessionKey);
  const oldPrefix = current.prefix ?? '';
  const rest = oldPrefix.startsWith(mark) ? oldPrefix.slice(mark.length) : oldPrefix;
  const prefix = on ? mark + rest : rest;

  const next: ThreadTitle = { ...current };
  if (prefix) next.prefix = prefix;
  else delete next.prefix;
  record(sessionKey, next);
  // A rename held for the cooldown carries the newer topic: it goes now, with the mark.
  await flush(sessionKey, true);
  const name = targetName(sessionKey);
  return name && state()[sessionKey]?.name === name ? 'renamed' : 'unnamed';
}

/** The thread's name as last seen or set, for naming it in a message: without a status mark. */
export function threadDisplayName(sessionKey: string): string | undefined {
  const title = state()[sessionKey];
  if (!title?.name) return undefined;
  return title.status && title.name.startsWith(title.status) ? title.name.slice(title.status.length) : title.name;
}

/** The threads whose name carries a status mark, some of them since before the bot started. */
export function threadsWithStatus(): string[] {
  return Object.entries(state()).filter(([, title]) => title.status && title.owner !== 'user').map(([key]) => key);
}

/** Whether the thread still has the name Telegram gave it on creation from the "All" view. */
export function hasImplicitName(sessionKey: string): boolean {
  return state()[sessionKey]?.owner === 'implicit';
}

/** Drop what's kept about a thread that no longer exists, and any rename still waiting for it. */
export function forgetThreadTitle(sessionKey: string): void {
  unhold(sessionKey);
  wanted.delete(sessionKey);
  failures.delete(sessionKey);
  lastRenameAt.delete(sessionKey);
  if (!state()[sessionKey]) return;
  delete state()[sessionKey];
  writeJsonFile(STATE_FILE, { threads: state() }, 'ThreadTitles');
}

/** Start naming threads on `bot`. Call once, after auth, before the handlers. */
export function initThreadTitles(bot: Bot): void {
  api = bot.api;
  bot.use((ctx: Context, next: NextFunction) => {
    try {
      observe(ctx);
    } catch (err) {
      console.debug('[ThreadTitles] Failed to read a thread notice:', err instanceof Error ? err.message : err);
    }
    return next();
  });
}

/** Test hook: forget the module state between cases. */
export function resetThreadTitlesForTest(testApi?: Api): void {
  threads = undefined;
  api = testApi;
  lastRenameAt.clear();
  for (const timer of held.values()) clearTimeout(timer);
  held.clear();
  inFlight.clear();
  wanted.clear();
  failures.clear();
}
