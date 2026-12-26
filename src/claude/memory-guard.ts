/**
 * Not starting a claude the machine has no room for.
 *
 * Every chat keeps its own `claude`, a few hundred MB each, and nothing
 * about a typed message says whether it will reuse one or start one. On a box
 * that is already in swap, the one that starts is the one that takes the
 * machine down — bot, every other claude and all.
 *
 * So before a message starts a new claude, the kernel's MemAvailable is read.
 * Under MEMORY_GUARD_MIN_AVAILABLE_MB the idle claudes are reaped first, with
 * a window far shorter than the hourly reaper's; a chat so reaped loses a few
 * seconds of resume on its next message and nothing else. Only when that
 * doesn't free enough is the chat asked — start anyway, end the longest-idle
 * claude first, check again, wait for room, or drop the message — because a
 * plain yes/no on every prompt is tapped "yes" every time and so protects
 * nothing. Waiting polls the machine and starts the moment it fits; what it
 * is really waiting for is the other claudes to cross the reap window. When the
 * bot restarts meanwhile, the message is still held after it: the question is in
 * the journal of whoever asked (journal.ts), and its buttons go on working.
 *
 * A message to a chat whose claude is already running never asks: it starts
 * nothing new.
 *
 * A claude that was let through a moment ago hasn't taken its memory yet: it
 * allocates over its first seconds, and MemAvailable doesn't move until it
 * does. Two threads started together would both read the same number and both
 * pass, which is how a box with room for one more ended up with two. So every
 * spawn the guard lets through is counted as a few hundred MB already spent
 * until it has had time to show up in the kernel's figure.
 */

import type { Api, Context } from 'grammy';
import { config } from '../config.js';
import { readMemory, type MemoryReading } from '../utils/memory-pressure.js';
import { getPtyProvider } from '../providers/claude-provider.js';
import { endIdlePtySessions, sessionHasWork } from './pty-idle-reaper.js';
import { timeLeft } from './ask.js';
import { answerOrHangUp, createPendingQuestion, questionTimeoutMs, withdrawPendingQuestion, type AskUserAnswer } from './ask-user.js';
import { memoryJournal, uninterrupted, type Journal } from './journal.js';
import { getAdminIds } from '../utils/admins.js';
import { parseSessionKey } from '../utils/session-key.js';
import { EntityText } from '../telegram/entities.js';
import { isMessageGone } from '../telegram/send.js';

export interface SpawnGuardOutcome {
  /** True when the message may go on to start a claude. */
  proceed: boolean;
  /** What to tell the chat when it may not. Empty when it may. The caller offers the resend. */
  message: string;
}

const PROCEED: SpawnGuardOutcome = { proceed: true, message: '' };
/** The message was cancelled while it was held, which whoever did that has been told. */
const STOPPED: SpawnGuardOutcome = { proceed: false, message: '' };
const STOPPED_NOTE = '🛑 Cancelled.';

/** What a fresh claude takes within its first seconds, before any work: measured 160–470 MB, with its MCP servers. */
export const SPAWN_RESERVE_MB = 350;
/** How long a let-through spawn is counted before MemAvailable is trusted to include it. */
const SPAWN_RESERVE_MS = 30_000;
/** The spawns let through recently, by session key, with when each stops counting. */
const startingClaudes = new Map<string, number>();

/** The floor 'auto' resolves to: a quarter of RAM, at least 1 GB. Exported for tests. */
export function resolveMinAvailableMB(totalMB: number): number {
  const setting = config.MEMORY_GUARD_MIN_AVAILABLE_MB;
  if (setting !== 'auto') return setting;
  return Math.max(1024, Math.round(totalMB / 4));
}

/** How many claudes the guard let through in the last half minute, other than `exceptKey`'s. */
function countStarting(exceptKey?: string): number {
  const now = Date.now();
  let n = 0;
  for (const [key, until] of startingClaudes) {
    if (until <= now) startingClaudes.delete(key);
    else if (key !== exceptKey) n++;
  }
  return n;
}

function noteSpawn(sessionKey: string): SpawnGuardOutcome {
  startingClaudes.set(sessionKey, Date.now() + SPAWN_RESERVE_MS);
  return PROCEED;
}

/** Forget the spawns being counted. For tests. */
export function clearStartingClaudes(): void {
  startingClaudes.clear();
}

const START = '▶️ Start anyway';
const END_IDLE = '♻️ End the longest-idle claude first';
const CHECK = '🔄 Check again';
const WAIT = '⏳ Wait for room';
const DROP = '✗ Drop this message';

/** How often a chat that chose to wait has the machine checked again. Exported for tests. */
export const WAIT_POLL_MS = 30_000;

export function isMemoryGuardEnabled(): boolean {
  return config.MEMORY_GUARD_MIN_AVAILABLE_MB !== 0;
}

function swapOverLimit(mem: MemoryReading): boolean {
  const limit = config.MEMORY_GUARD_MAX_SWAP_USED_MB;
  return limit > 0 && mem.swapUsedMB > limit;
}

/** Tight when what's left, after the claudes still starting take theirs, is under the floor — or swap is past its limit. */
function isTight(mem: MemoryReading | null, starting: number): mem is MemoryReading {
  if (mem === null) return false;
  return mem.availableMB - starting * SPAWN_RESERVE_MB < resolveMinAvailableMB(mem.totalMB) || swapOverLimit(mem);
}

const fmtMB = (mb: number) => `${mb.toLocaleString('en-US')} MB`;

export function formatIdle(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

/**
 * Check the machine before `sessionKey`'s next turn, and ask the chat when it
 * can't be made to fit. Returns at once for a chat with a claude already
 * running, or a guard turned off. `signal` aborts when the message is cancelled.
 */
export async function guardSpawn(
  ctx: Context | undefined,
  sessionKey: string,
  journal: Journal = memoryJournal(),
  signal?: AbortSignal,
): Promise<SpawnGuardOutcome> {
  if (ctx?.api && signal?.aborted) {
    await removeQuestion(exchangeIn(ctx, sessionKey, journal), STOPPED_NOTE);
    return STOPPED;
  }
  const room = await roomFor(sessionKey);
  if (!ctx?.api) return room.fits ? PROCEED : noteSpawn(sessionKey); // nobody to ask, so it goes ahead
  const exchange = exchangeIn(ctx, sessionKey, journal, signal);
  if (!room.fits) return askChat(exchange, room);
  // Room came while the bot was restarting, with the question up.
  await removeQuestion(exchange, '✅ It fits now, so Claude is starting.');
  return PROCEED;
}

type Room = { fits: true } | { fits: false; mem: MemoryReading; starting: number };

/** Whether `sessionKey`'s next turn may go ahead as things are, or once the idle claudes are gone. */
async function roomFor(sessionKey: string): Promise<Room> {
  if (!isMemoryGuardEnabled() || getPtyProvider().hasLiveSession(sessionKey)) return { fits: true };
  const starting = countStarting(sessionKey); // also drops the expired entries
  // Let through a moment ago and not yet live: that is this chat's own spawn.
  if (startingClaudes.has(sessionKey)) return { fits: true };
  const mem = readMemory();
  const room: Room = isTight(mem, starting) ? await roomAfterReap(sessionKey, mem) : { fits: true };
  if (room.fits) noteSpawn(sessionKey);
  return room;
}

/**
 * Make room the cheap way and read the machine again. Idle claudes go first:
 * the chat they belonged to resumes from its transcript next time, which is
 * all the hourly reaper does anyway. Run before the chat is asked, on every
 * "Check again", and on every tick of a wait — so a claude that was busy when
 * the question went up is ended as soon as it has sat idle long enough.
 */
async function roomAfterReap(sessionKey: string, before: MemoryReading): Promise<Room> {
  const reaped = endIdlePtySessions(config.MEMORY_GUARD_REAP_IDLE_MS);
  if (reaped.length > 0) {
    console.log(`[MemoryGuard] ${fmtMB(before.availableMB)} available; ended ${reaped.length} idle claude(s) before starting ${sessionKey}: ${reaped.join(', ')}`);
    // Freed pages take a moment to show in MemAvailable; give it a tick.
    await new Promise((r) => setTimeout(r, 300));
  }
  const starting = countStarting(sessionKey);
  const mem = readMemory();
  return isTight(mem, starting) ? { fits: false, mem, starting } : { fits: true };
}

/**
 * Whether a claude may be started for `sessionKey` before anyone has sent it
 * anything (see prewarm.ts). An early start is a convenience, so it gets the
 * same floor and none of the remedies: nothing is reaped for it and nobody is
 * asked. Under the floor it just doesn't happen, and the first message goes
 * through {@link guardSpawn} as it would have. One that is allowed is counted
 * like any other spawn.
 */
export function allowPrewarm(sessionKey: string): boolean {
  if (!isMemoryGuardEnabled()) return true;
  const starting = countStarting(sessionKey);
  if (isTight(readMemory(), starting)) return false;
  noteSpawn(sessionKey);
  return true;
}

interface OtherClaudes {
  busy: number;
  /** Idle claudes that could be ended, longest idle first. */
  idle: { sessionKey: string; idleMs: number }[];
}

function surveyOthers(): OtherClaudes {
  const idle: OtherClaudes['idle'] = [];
  let busy = 0;
  for (const s of getPtyProvider().describeSessions()) {
    if (s.generating || sessionHasWork(s.sessionKey, s.pid)) busy++;
    else idle.push({ sessionKey: s.sessionKey, idleMs: s.idleMs });
  }
  idle.sort((a, b) => b.idleMs - a.idleMs);
  return { busy, idle };
}

type Shown = ReturnType<EntityText['build']>;

/** The question as the journal has it. */
interface OpenQuestion {
  messageId: number;
  /** The id its buttons carry, and what they say. */
  id: string;
  labels: string[];
  since: number;
  until: number;
  /** The chat chose to wait for room, and it says so with the buttons that stay up meanwhile. */
  waiting: boolean;
  shown: Shown;
}

/** The question to a chat, from its first asking to its answer. */
interface Exchange {
  api: Pick<Api, 'sendMessage' | 'editMessageText' | 'editMessageReplyMarkup' | 'deleteMessage'>;
  sessionKey: string;
  chatId: number;
  threadId?: number;
  responders: number[];
  journal: Journal;
  /** Aborts when the message is cancelled. */
  signal?: AbortSignal;
  /** It was up when the bot restarted, and is to be gone on with. */
  resumed?: OpenQuestion;
}

function exchangeIn(ctx: Context, sessionKey: string, journal: Journal, signal?: AbortSignal): Exchange {
  return {
    api: ctx.api,
    sessionKey,
    ...parseSessionKey(sessionKey),
    // The sender and the admins; in a group, a bystander's tap shouldn't start it.
    responders: [...new Set([ctx.from?.id, ...getAdminIds()].filter((id): id is number => typeof id === 'number'))],
    journal,
    signal,
    resumed: journal.get<OpenQuestion>('open'),
  };
}

const inMinutes = (ms: number): number => Math.max(1, Math.round(ms / 60_000));

/**
 * Put the question to the chat and act on the answer. One Telegram message
 * carries the whole exchange: "Check again" and a wait that runs out re-post
 * the question over it with fresh numbers, so a chat that asks three times
 * doesn't get three questions. The question is registered with `ownerCloses`,
 * so a tap only resolves it and the message stays this function's to edit.
 *
 * Once it's settled the message is deleted: its heading says memory is tight
 * and its figures are a moment's, so left in the chat it reads as current long
 * after it stopped being true. A drop is told by the caller's own notice.
 */
async function askChat(exchange: Exchange, room: { mem: MemoryReading; starting: number }): Promise<SpawnGuardOutcome> {
  const { sessionKey } = exchange;
  let { mem, starting } = room;
  let chosen = exchange.resumed?.waiting ? WAIT : undefined;
  let waitedMin: number | undefined; // the last wait ran out; the re-ask says so

  for (;;) {
    if (chosen === undefined) {
      const others = surveyOthers();
      const labels = others.idle.length > 0 ? [START, END_IDLE, CHECK, WAIT, DROP] : [START, CHECK, WAIT, DROP];
      const question = await openQuestion(exchange, labels, false, ({ until }) => buildMemoryGuardMessage({
        mem, others, starting, waitedMin, timeoutMin: inMinutes(until - Date.now()), swapLimitMB: config.MEMORY_GUARD_MAX_SWAP_USED_MB,
      }));
      if (!question) return noteSpawn(sessionKey); // better one claude too many than a message silently lost
      const answer = await answerOrHangUp(question.answer, exchange.signal);
      if (answer === 'hung-up') {
        withdrawPendingQuestion(question.open.id);
        await removeQuestion(exchange, STOPPED_NOTE);
        return STOPPED;
      }
      if (answer === null) {
        const min = inMinutes(question.open.until - question.open.since);
        await removeQuestion(exchange, `⏱️ No answer within ${min} min, so the message was dropped.`);
        return { proceed: false, message: `🧠 Memory was tight and nobody answered in ${min} min, so that message was dropped.` };
      }
      chosen = answer.label;
    }

    if (chosen === CHECK) {
      const now = await roomAfterReap(sessionKey, mem);
      if (now.fits) {
        await removeQuestion(exchange, '✅ Checked again: it fits now, so Claude is starting.');
        return noteSpawn(sessionKey);
      }
      ({ mem, starting } = now);
      waitedMin = undefined;
      chosen = undefined;
      continue;
    }

    if (chosen === WAIT) {
      console.log(`[MemoryGuard] ${sessionKey} waits for room`);
      const waited = await waitForRoom(exchange, mem, starting);
      if (waited.kind === 'stopped') {
        await removeQuestion(exchange, STOPPED_NOTE);
        return STOPPED;
      }
      if (waited.kind === 'fits') {
        console.log(`[MemoryGuard] room came free after ${formatIdle(waited.waitedMs)}; starting ${sessionKey}`);
        await removeQuestion(exchange, `✅ Room came free after ${formatIdle(waited.waitedMs)}, so Claude is starting.`);
        return noteSpawn(sessionKey);
      }
      if (waited.kind === 'timeout') {
        ({ mem, starting } = waited);
        waitedMin = waited.waitedMin;
        chosen = undefined;
        continue; // ask again rather than drop: the chat said it wanted this message
      }
      chosen = waited.label;
    }

    await removeQuestion(exchange, `✅ Answered: ${chosen}`);
    if (chosen === DROP) return { proceed: false, message: '🧠 Memory was tight, so that message was dropped.' };
    if (chosen === END_IDLE) {
      const ended = getPtyProvider().endLongestIdleSession(sessionHasWork);
      // Everything may have gone busy while the question was open; the tap still meant "go".
      console.log(ended
        ? `[MemoryGuard] ended ${ended} on request before starting ${sessionKey}`
        : `[MemoryGuard] nothing idle left to end; starting ${sessionKey} anyway`);
    }
    return noteSpawn(sessionKey);
  }
}

type WaitOutcome =
  | { kind: 'stopped' }
  | { kind: 'fits'; waitedMs: number }
  | { kind: 'timeout'; waitedMin: number; mem: MemoryReading; starting: number }
  | { kind: 'answer'; label: string };

/**
 * Check the machine every {@link WAIT_POLL_MS} until the claude fits, the
 * question's timeout runs out, the message is cancelled, or the chat taps one of
 * the buttons that stay up meanwhile (start anyway, end the longest-idle one, drop). Each tick reaps
 * and re-reads like the first check did, and the message shows the latest
 * figure. A tap and a tick that both land are settled by whichever came
 * first; the question is withdrawn either way.
 */
async function waitForRoom(exchange: Exchange, mem: MemoryReading, starting: number): Promise<WaitOutcome> {
  const { sessionKey } = exchange;
  const labels = surveyOthers().idle.length > 0 ? [START, END_IDLE, DROP] : [START, DROP];
  const render = ({ since, until }: Pick<OpenQuestion, 'since' | 'until'>): Shown => buildWaitingMessage({
    mem, starting, waitedMs: Date.now() - since, timeoutMin: inMinutes(until - Date.now()),
  });
  const question = await openQuestion(exchange, labels, true, render);
  if (!question) return { kind: 'answer', label: START };
  const { open, answer } = question;

  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  let drawing: Promise<unknown> | undefined;
  const poll = new Promise<WaitOutcome>((resolve) => {
    const tick = async () => {
      const room = await roomAfterReap(sessionKey, mem);
      if (settled) return;
      if (room.fits) {
        resolve({ kind: 'fits', waitedMs: Date.now() - open.since });
        return;
      }
      ({ mem, starting } = room);
      drawing = showQuestion(exchange, { ...open, shown: render(open) });
      await drawing;
      if (!settled) timer = setTimeout(tick, WAIT_POLL_MS);
    };
    timer = setTimeout(tick, WAIT_POLL_MS);
  });
  const tapped = answerOrHangUp(answer, exchange.signal).then((a): WaitOutcome => {
    if (a === 'hung-up') return { kind: 'stopped' };
    return a === null
      ? { kind: 'timeout', waitedMin: inMinutes(open.until - open.since), mem, starting }
      : { kind: 'answer', label: a.label };
  });

  const outcome = await Promise.race([poll, tapped]);
  settled = true;
  if (timer) clearTimeout(timer);
  withdrawPendingQuestion(open.id); // a no-op when a tap already resolved it
  // Landing after the question is taken down, it would put it up again.
  await drawing;
  return outcome;
}

/**
 * Put the question up, over the last one when there was one, and take answers to
 * it. One that was up when the bot restarted keeps the id its buttons carry, so
 * that a tap from meanwhile counts, and the time it had left. Undefined when it
 * couldn't be posted.
 */
async function openQuestion(
  exchange: Exchange,
  labels: string[],
  waiting: boolean,
  render: (times: Pick<OpenQuestion, 'since' | 'until'>) => Shown,
): Promise<{ open: OpenQuestion; answer: Promise<AskUserAnswer | null> } | undefined> {
  const { sessionKey, responders, resumed } = exchange;
  exchange.resumed = undefined;
  const timeoutMs = resumed ? timeLeft(resumed) : questionTimeoutMs();
  const times = { since: resumed?.since ?? Date.now(), until: Date.now() + timeoutMs };
  const said = resumed?.labels ?? labels;
  const { id, promise } = createPendingQuestion(said, timeoutMs, sessionKey, responders, {
    ownerCloses: true,
    ...(resumed ? { id: resumed.id, since: resumed.since } : {}),
  });
  const open = await showQuestion(exchange, { id, labels: said, ...times, waiting, shown: render(times) });
  if (open) return { open, answer: promise };
  withdrawPendingQuestion(id);
  return undefined;
}

/** Show the question as it is now, in its own message. Undefined when it isn't in the chat. */
async function showQuestion(exchange: Exchange, question: Omit<OpenQuestion, 'messageId'>): Promise<OpenQuestion | undefined> {
  const { api, chatId, threadId, sessionKey, journal } = exchange;
  const { shown, id, labels } = question;
  const last = journal.get<OpenQuestion>('open');
  const other = {
    entities: shown.entities,
    reply_markup: { inline_keyboard: labels.map((label, idx) => [{ text: label, callback_data: `q:${id}:${idx}` }]) },
  };
  return uninterrupted(async () => {
    let messageId = last?.messageId;
    if (messageId !== undefined) {
      try {
        await api.editMessageText(chatId, messageId, shown.text, other);
      } catch (err) {
        // The question is live either way, and the old text still answers. Unless it was deleted.
        console.warn('[MemoryGuard] could not update the question:', err instanceof Error ? err.message : err);
        if (isMessageGone(err)) messageId = undefined;
      }
    }
    if (messageId === undefined) {
      try {
        const sent = await api.sendMessage(chatId, shown.text, {
          ...other,
          ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
        });
        messageId = sent.message_id;
        console.log(`[MemoryGuard] asking ${sessionKey} before starting a claude`);
      } catch (err) {
        console.error('[MemoryGuard] failed to post the question:', err instanceof Error ? err.message : err);
        return undefined;
      }
    }
    const open = { ...question, messageId };
    journal.set('open', open);
    return open;
  });
}

/**
 * Take the settled question out of the chat. One that can't be deleted is
 * closed in place instead: the footer says how it ended, and the keyboard
 * comes down.
 */
async function removeQuestion({ api, chatId, journal }: Exchange, footer: string): Promise<void> {
  const open = journal.get<OpenQuestion>('open');
  if (!open) return;
  const { messageId, shown } = open;
  await uninterrupted(async () => {
    try {
      await api.deleteMessage(chatId, messageId);
      return;
    } catch (err) {
      console.warn('[MemoryGuard] could not delete the question:', err instanceof Error ? err.message : err);
    }
    try {
      await api.editMessageText(chatId, messageId, `${shown.text}\n\n${footer}`, { entities: shown.entities });
      return;
    } catch {
      // Losing the footer is cosmetic; a live keyboard on a closed question is not.
    }
    try {
      await api.editMessageReplyMarkup(chatId, messageId);
    } catch (err) {
      console.warn('[MemoryGuard] could not close the question:', err instanceof Error ? err.message : err);
    }
  });
}

/** Take the question out of the chat for a message that won't go on after a restart. `journal` is the guard's. */
export async function dropGuardQuestion(ctx: Context, sessionKey: string, journal: Journal): Promise<void> {
  await removeQuestion(exchangeIn(ctx, sessionKey, journal), '🚫 Nobody waits for an answer any more.');
}

interface WaitParts {
  mem: MemoryReading;
  starting: number;
  waitedMs: number;
  timeoutMin: number;
}

/** What the message says while the chat waits for room. Exported for tests. */
export function buildWaitingMessage(parts: WaitParts): Shown {
  const { mem, starting } = parts;
  const need = resolveMinAvailableMB(mem.totalMB) + starting * SPAWN_RESERVE_MB;
  const b = new EntityText();
  b.add('🧠 ').bold('Waiting for room').newline();
  b.add(`${fmtMB(mem.availableMB)} available of ${fmtMB(mem.totalMB)}; this chat's Claude starts at ${fmtMB(need)}.`);
  if (parts.waitedMs >= 60_000) b.add(` Waited ${formatIdle(parts.waitedMs)} so far.`);
  b.newline().newline();
  b.add(`Checked every ${Math.round(WAIT_POLL_MS / 1000)} s; claudes that go idle meanwhile are ended as they pass ${formatIdle(config.MEMORY_GUARD_REAP_IDLE_MS)}. `);
  b.add('The buttons still work while it waits.');
  b.newline().newline();
  b.italic(`Gives up in ${parts.timeoutMin} min → asks again.`);
  return b.build();
}

interface GuardParts {
  mem: MemoryReading;
  others: OtherClaudes;
  /** Claudes let through in the last half minute that MemAvailable doesn't show yet. */
  starting?: number;
  timeoutMin: number;
  /** MEMORY_GUARD_MAX_SWAP_USED_MB; 0 when swap isn't a trigger. */
  swapLimitMB?: number;
  /** Set when a wait for room just ran out: this is the re-ask. */
  waitedMin?: number;
}

/** Lay out the question. Exported for tests — the wording is the product. */
export function buildMemoryGuardMessage(parts: GuardParts): ReturnType<EntityText['build']> {
  const { mem, others } = parts;
  const b = new EntityText();
  b.add('🧠 ').bold('Memory is tight').newline();
  b.add(`${fmtMB(mem.availableMB)} available of ${fmtMB(mem.totalMB)}`);
  if (mem.swapTotalMB > 0) b.add(`, swap ${fmtMB(mem.swapUsedMB)} in use`);
  b.add('.');
  const swapLimit = parts.swapLimitMB ?? 0;
  if (swapLimit > 0 && mem.swapUsedMB > swapLimit) b.add(` Swap is past the ${fmtMB(swapLimit)} limit.`);
  const starting = parts.starting ?? 0;
  if (starting > 0) {
    b.add(starting === 1
      ? ` 1 more Claude was started just now and isn't in that figure yet.`
      : ` ${starting} more Claudes were started just now and aren't in that figure yet.`);
  }
  if (parts.waitedMin) b.add(` Waited ${parts.waitedMin} min for room and it didn't come.`);
  b.newline().newline();
  b.add('This message starts a new Claude for this chat, which takes a few hundred MB more. ');

  const total = others.busy + others.idle.length;
  if (total === 0) {
    b.add('No other Claude is running here; something else has the memory.');
  } else {
    const parts: string[] = [];
    if (others.busy > 0) parts.push(`${others.busy} busy`);
    if (others.idle.length > 0) {
      const longest = others.idle[0]!;
      parts.push(others.idle.length === 1
        ? `1 idle for ${formatIdle(longest.idleMs)}`
        : `${others.idle.length} idle, the longest for ${formatIdle(longest.idleMs)}`);
    }
    b.add(`${total} other Claude${total === 1 ? ' is' : 's are'} running: ${parts.join(', ')}.`);
  }
  b.newline().newline();
  b.italic(`Ending an idle one costs its chat a few seconds of resume next time. Waiting checks every ${Math.round(WAIT_POLL_MS / 1000)} s and starts Claude when it fits. Times out in ${parts.timeoutMin} min → dropped.`);
  return b.build();
}
