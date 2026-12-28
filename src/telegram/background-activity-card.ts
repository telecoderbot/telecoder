/**
 * One live "background activity" card per session.
 *
 * Async work (monitors, backgrounded Bash, subagents, workflows)
 * reports in from outside any user turn, so every arm, event and completion
 * used to arrive as its own Telegram message — a monitor that fires ten times
 * produced ten messages. This module folds all of it into a single message
 * that is edited in place, the shape `ActionLogger` already gives a turn's
 * tool output.
 *
 * Two things stop it from being a plain edit-forever accumulator:
 *
 *  - Telegram raises no push notification for an edited message. A monitor
 *    exists to tell the user something happened, so a card that only ever
 *    edits goes silent on their phone.
 *  - Once anything else is posted the card is buried up-chat, and edits to a
 *    buried message are invisible.
 *
 * So the card *re-anchors*: it is sealed and re-posted fresh at the bottom
 * when it goes stale (a turn ran) or when something notify-worthy lands and
 * the current card has been on screen a while. Bursts collapse into one
 * message; a genuinely new event still buzzes the phone. REANCHOR_FLOOR_MS is
 * the knob trading notifications against message count. A card nothing was
 * posted below is not sealed for that, but moved: posted again with all it
 * held and the old one deleted, so the buzz doesn't leave two cards in a row.
 *
 * Nothing new may come in for a long while, though: a build in the background
 * says nothing until it ends. So the card is also brought down when a turn
 * closes or a command answers (bringCardDown), silently, as long as tasks run
 * — the user is in the chat then, and a card above what they just read would
 * leave them thinking nothing runs. A card that only listed running tasks is
 * deleted once its successor is up, so the chat keeps one of them; a card
 * with events on it stays where they happened.
 */

import { notInFeed } from './chat-feed.js';
import { GrammyError, type Bot } from 'grammy';
import { blockedUntil, liveGap } from './live-pace.js';
import { EntityText, sliceMessage, type EntityMessage } from './entities.js';
import { isLaterMessage } from './own-threads.js';
import { sendFormatted, editFormatted } from './send.js';
import { parseSessionKey } from '../utils/session-key.js';

export type BackgroundTaskKind = 'monitor' | 'bash_background' | 'subagent' | 'workflow';

/**
 * Minimum gap between edits of one card. Telegram tolerates roughly 20
 * edits/minute per chat; 5s stays well clear while still reading as live.
 */
const MIN_EDIT_INTERVAL_MS = 5_000;

/**
 * How long a card must have been on screen before a notify-worthy event is
 * allowed to re-anchor it. Under this, the event folds into the existing card
 * — the user was pinged recently enough. Raise for a quieter chat, lower for
 * more responsive notifications.
 */
const REANCHOR_FLOOR_MS = 120_000;

/** Telegram refuses to edit messages older than 48h. Re-anchor well before. */
const MAX_CARD_AGE_MS = 24 * 60 * 60 * 1000;

/** Events kept on one card before the oldest scroll off. */
const MAX_EVENTS = 8;

const MAX_CARD_CHARS = 3800;
const MAX_DETAIL_CHARS = 400;
const MAX_TITLE_CHARS = 140;

interface RunningTask {
  kind: BackgroundTaskKind;
  description: string;
  startedAt: number;
}

interface CardEvent {
  at: number;
  icon: string;
  title: string;
  /** Machine payload from the task notification; rendered as a code block. */
  detail?: string;
}

interface CardState {
  sessionKey: string;
  chatId: number;
  threadId?: number;
  /** null when no card is currently anchored; the next flush posts a fresh one. */
  messageId: number | null;
  /** When the current card message was posted. Drives the re-anchor floor and the 48h ceiling. */
  anchoredAt: number;
  running: Map<string, RunningTask>;
  events: CardEvent[];
  lastEditAt: number;
  rateLimitedUntil: number;
  flushTimer: NodeJS.Timeout | null;
  dirty: boolean;
  inFlight: boolean;
  /** Last text successfully placed on the card; skips no-op edits. */
  lastRendered: string;
  /**
   * Bumped whenever the card is cleared. A flush that started before the
   * bump discards its result instead of writing back onto state belonging
   * to a session that has since been torn down.
   */
  epoch: number;
  /**
   * A seal that arrived mid-send, deferred until the send resolves. Sealing
   * immediately would throw away the message id still in flight, orphaning
   * a card in the chat that nothing can ever edit again — it would sit on
   * "running" forever.
   */
  sealPending: boolean;
  /** A move that arrived mid-send, run once the send resolves. */
  movePending: MoveOptions | null;
  /** The last sealed card and what it showed, until the next card is posted. */
  sealedId: number | null;
  sealedEvents: CardEvent[];
  /** Cards to delete once the next one is up: the ones it replaces. */
  retired: number[];
  /** Post the next card without a notification: it moved, nothing happened. */
  silentNext: boolean;
  /** Something was posted in the chat below the current card. */
  buried: boolean;
}

interface MoveOptions extends BringDownOptions {
  /** Moved only to stay in view: post it without a notification. */
  silent: boolean;
}

const cards = new Map<string, CardState>();
let botRef: Bot | null = null;

export function setBackgroundCardBot(bot: Bot | null): void {
  botRef = bot;
}

export interface NoteOptions {
  /** This entry is something the user would want a phone notification for. */
  notify?: boolean;
  /** Notify-worthy enough to ignore REANCHOR_FLOOR_MS (failures). */
  urgent?: boolean;
}

/** Register a newly armed background task so it shows as running on the card. */
export function noteTaskArmed(
  sessionKey: string,
  kind: BackgroundTaskKind,
  description: string,
  toolUseId?: string,
  startedAt = Date.now(),
): void {
  const state = getOrCreate(sessionKey);
  if (!state) return;
  if (toolUseId) {
    state.running.set(toolUseId, { kind, description, startedAt });
  } else {
    // No tool_use_id means no terminal notification can ever be matched to
    // it, so a running row would never clear. Record it as a one-off event
    // instead of leaving a permanent ghost in the running list.
    state.events.push({ at: Date.now(), icon: kindIcon(kind), title: `${kindLabel(kind)} started: ${description}` });
  }
  markDirty(state);
}

/** Retire a running task and record how it ended. */
export function noteTaskFinished(
  sessionKey: string,
  toolUseId: string,
  info: { kind: BackgroundTaskKind; description: string; status: string; elapsedMs: number },
  opts: NoteOptions = {},
): void {
  const state = getOrCreate(sessionKey);
  if (!state) return;
  // Re-anchor while the task is still listed, so a card sealed for it says
  // the task goes on below rather than going on showing it running.
  if (opts.notify) reanchorIfDue(state, opts.urgent === true);
  state.running.delete(toolUseId);
  const verb = info.status === 'failed' ? 'failed'
    : info.status === 'killed' || info.status === 'stopped' ? 'stopped'
    : info.status === 'expired' ? 'expired'
    : info.kind === 'monitor' ? 'ended' : 'done';
  pushEvent(state, {
    at: Date.now(),
    icon: completionIcon(info.kind, info.status),
    title: `${kindLabel(info.kind)} ${verb}: ${info.description} (${formatDuration(info.elapsedMs)})`,
  }, opts);
}

/**
 * Record a monitor firing. What Claude says about it is not the card's: the
 * monitor relay sends that as a reply of its own, which a card could only
 * hold cut short.
 */
export function noteMonitorEvent(
  sessionKey: string,
  summary: string,
  detail: string,
  opts: NoteOptions = {},
): void {
  const state = getOrCreate(sessionKey);
  if (!state) return;
  pushEvent(state, {
    at: Date.now(),
    icon: '📡',
    title: summary ? `Monitor — ${summary}` : 'Monitor',
    detail: detail || undefined,
  }, opts);
}

export interface BringDownOptions {
  /**
   * Take the events of the last sealed card along, and delete it. For a user
   * asking to see the card here; a turn closing leaves them where they were,
   * next to the replies they led to.
   */
  withLog?: boolean;
}

/** Whether the session's card lists tasks still running. */
export function hasRunningTasks(sessionKey: string): boolean {
  return (cards.get(sessionKey)?.running.size ?? 0) > 0;
}

/**
 * Post the card again at the bottom of the chat, silently, if tasks still run.
 * Called after something was posted below it: a turn's reply, a command's.
 * Returns whether there was a card to bring down.
 */
export function bringCardDown(sessionKey: string, opts: BringDownOptions = {}): boolean {
  const state = cards.get(sessionKey);
  if (!state || state.running.size === 0) return false;
  moveCard(state, { withLog: opts.withLog, silent: true });
  return true;
}

/**
 * Post the card again below, and delete the one it replaces once it is up.
 * Waits for a send in flight, whose message id it must know to delete it.
 */
function moveCard(state: CardState, opts: MoveOptions, flushNow = true): void {
  if (state.inFlight) {
    const pending = state.movePending;
    state.movePending = {
      withLog: opts.withLog || pending?.withLog,
      silent: opts.silent && (pending?.silent ?? true),
    };
    return;
  }
  if (state.flushTimer) {
    clearTimeout(state.flushTimer);
    state.flushTimer = null;
  }
  if (state.messageId !== null) {
    // The live card moves as a whole, events and all.
    state.retired.push(state.messageId);
    state.messageId = null;
    state.anchoredAt = 0;
  } else if (opts.withLog && state.sealedId !== null) {
    state.events = [...state.sealedEvents, ...state.events].slice(-MAX_EVENTS);
    state.retired.push(state.sealedId);
    state.sealedId = null;
    state.sealedEvents = [];
  }
  state.lastRendered = '';
  state.silentNext = opts.silent;
  state.dirty = true;
  if (flushNow) scheduleFlush(state);
}

/**
 * Seal the current card and stop editing it. Called at turn boundaries: the
 * turn pipeline is about to post (or has just posted) its own messages, which
 * bury the card, so any later edit would land where nobody is looking.
 *
 * Running tasks survive into the next card; the event list does not — a fresh
 * card is a fresh digest, not a replay of what is already in the scrollback.
 */
export function sealCard(sessionKey: string): void {
  const state = cards.get(sessionKey);
  if (!state) return;
  // Let the in-flight call finish and adopt its message id first; flush()
  // re-enters here from its finally block.
  if (state.inFlight) {
    state.sealPending = true;
    return;
  }
  if (state.flushTimer) {
    clearTimeout(state.flushTimer);
    state.flushTimer = null;
  }
  // Final edit so the sealed card is not left showing a stale intermediate
  // state. Bypasses the throttle — turn boundaries are rare enough. A card
  // with tasks still running gets it even when clean: its bottom line must
  // stop saying they run here, since their end lands on the next card.
  if (state.messageId !== null && (state.dirty || state.running.size > 0)) {
    void editCard(state, state.messageId, renderCard(state, true));
  }
  if (state.messageId !== null) {
    state.sealedId = state.messageId;
    state.sealedEvents = state.events;
  }
  state.messageId = null;
  state.anchoredAt = 0;
  state.events = [];
  state.lastRendered = '';
  state.dirty = false;
}

/** What a restarted bot needs to go on with a card: see keepCard. */
export interface KeptCard {
  messageId: number | null;
  anchoredAt: number;
  running: [string, RunningTask][];
  events: CardEvent[];
  sealedId: number | null;
  sealedEvents: CardEvent[];
  buried: boolean;
  /** It has news the chat hasn't been shown yet. */
  dirty: boolean;
}

/**
 * The session's card as it stands, for the bot after this one: the claude and
 * its tasks may outlive a restart, and the card in the chat should then go on
 * being edited rather than stay behind saying the tasks run.
 */
export function keepCard(sessionKey: string): KeptCard | undefined {
  const state = cards.get(sessionKey);
  if (!state) return undefined;
  const { messageId, anchoredAt, running, events, sealedId, sealedEvents, buried, dirty } = state;
  return { messageId, anchoredAt, running: [...running], events, sealedId, sealedEvents, buried, dirty };
}

/** Go on with the card the bot before this one kept. */
export function restoreCard(sessionKey: string, kept: KeptCard): void {
  const state = getOrCreate(sessionKey);
  if (!state) return;
  Object.assign(state, kept, { running: new Map(kept.running) });
  if (state.dirty) scheduleFlush(state);
}

/** Drop all card state for a session (teardown, /reset). */
export function clearCard(sessionKey: string): void {
  const state = cards.get(sessionKey);
  if (!state) return;
  if (state.flushTimer) clearTimeout(state.flushTimer);
  state.epoch++;
  cards.delete(sessionKey);
}

/**
 * A message landed in a chat: the cards it was posted below are buried, so
 * the next event re-anchors them by sealing rather than moving. A card in a
 * chat's main thread counts every message in the chat, as Telegram sets a
 * thread id on more than forum topics.
 */
export function noteChatMessage(chatId: number, threadId: number | undefined, messageId: number): void {
  for (const state of cards.values()) {
    if (state.chatId !== chatId || state.messageId === null || !isLaterMessage(messageId, state.messageId)) continue;
    if (state.threadId === undefined || state.threadId === threadId) state.buried = true;
  }
}

/** Methods that post a message, besides the send* ones. */
const POSTING_METHODS = new Set(['copyMessage', 'copyMessages', 'forwardMessage', 'forwardMessages']);

/**
 * Note every message the bot posts, and every one it receives, for
 * noteChatMessage. Call once, at startup.
 */
export function trackCardBurial(bot: Bot): void {
  bot.api.config.use(async (prev, method, payload, signal) => {
    const res = await prev(method, payload, signal);
    if (!res.ok || !(method.startsWith('send') || POSTING_METHODS.has(method))) return res;
    const { chat_id: chatId, message_thread_id: threadId } = payload as { chat_id?: unknown; message_thread_id?: unknown };
    const chat = Number(chatId);
    if (!Number.isFinite(chat)) return res;
    const results: unknown[] = Array.isArray(res.result) ? res.result : [res.result];
    for (const sent of results) {
      const id = (sent as { message_id?: unknown } | null)?.message_id;
      if (typeof id === 'number') noteChatMessage(chat, typeof threadId === 'number' ? threadId : undefined, id);
    }
    return res;
  });
  bot.use((ctx, next) => {
    const msg = ctx.message ?? ctx.channelPost;
    if (msg) noteChatMessage(msg.chat.id, msg.message_thread_id, msg.message_id);
    return next();
  });
}

/** Test seam: read the live card state without exporting the map. */
export function _inspectCard(sessionKey: string): {
  messageId: number | null;
  running: number;
  events: number;
  text: string;
} | null {
  const state = cards.get(sessionKey);
  if (!state) return null;
  return {
    messageId: state.messageId,
    running: state.running.size,
    events: state.events.length,
    text: renderCard(state).text,
  };
}

function getOrCreate(sessionKey: string): CardState | null {
  const existing = cards.get(sessionKey);
  if (existing) return existing;
  const { chatId, threadId } = parseSessionKey(sessionKey);
  if (!Number.isFinite(chatId)) return null;
  const state: CardState = {
    sessionKey,
    chatId,
    threadId,
    messageId: null,
    anchoredAt: 0,
    running: new Map(),
    events: [],
    lastEditAt: 0,
    rateLimitedUntil: 0,
    flushTimer: null,
    dirty: false,
    inFlight: false,
    lastRendered: '',
    epoch: 0,
    sealPending: false,
    movePending: null,
    sealedId: null,
    sealedEvents: [],
    retired: [],
    silentNext: false,
    buried: false,
  };
  cards.set(sessionKey, state);
  return state;
}

function pushEvent(state: CardState, event: CardEvent, opts: NoteOptions): void {
  // Re-anchor before appending so the new event lands on the fresh card
  // rather than on the one about to be sealed.
  if (opts.notify) reanchorIfDue(state, opts.urgent === true);
  // Something did happen: whatever posts the card next should buzz.
  if (opts.notify) state.silentNext = false;
  state.events.push(event);
  if (state.events.length > MAX_EVENTS) state.events = state.events.slice(-MAX_EVENTS);
  markDirty(state);
}

/**
 * Make the card's next update a fresh post, which buzzes the phone where an
 * edit doesn't. A card still at the bottom of the chat moves, taking all it
 * shows along; a buried one is sealed where it is, with what happened there.
 */
function reanchorIfDue(state: CardState, urgent: boolean): void {
  if (!shouldReanchor(state, urgent)) return;
  if (state.buried) sealCard(state.sessionKey);
  // The event that moves it comes next, and its markDirty posts it.
  else moveCard(state, { silent: false }, false);
}

function shouldReanchor(state: CardState, urgent: boolean): boolean {
  // Nothing anchored yet — the next flush posts fresh (and notifies) anyway.
  if (state.messageId === null) return false;
  if (urgent) return true;
  return Date.now() - state.anchoredAt >= REANCHOR_FLOOR_MS;
}

function markDirty(state: CardState): void {
  state.dirty = true;
  scheduleFlush(state);
}

function scheduleFlush(state: CardState): void {
  if (state.flushTimer || state.inFlight) return;
  const now = Date.now();
  // The first post of a card lands immediately; only edits are throttled.
  const earliest = state.messageId === null
    ? Math.max(now, state.rateLimitedUntil, blockedUntil(state.chatId))
    : Math.max(state.lastEditAt + liveGap(state.chatId, MIN_EDIT_INTERVAL_MS), state.rateLimitedUntil, blockedUntil(state.chatId));
  const delay = Math.max(0, earliest - now);
  if (delay === 0) {
    void flush(state);
    return;
  }
  state.flushTimer = setTimeout(() => {
    state.flushTimer = null;
    void flush(state);
  }, delay);
  // Never hold the process open for a pending cosmetic edit.
  state.flushTimer.unref?.();
}

async function flush(state: CardState): Promise<void> {
  if (!botRef || state.inFlight || !state.dirty) return;

  // Telegram rejects edits to messages past 48h outright; drop the anchor
  // early so this turns into a fresh post instead of a guaranteed failure.
  if (state.messageId !== null && Date.now() - state.anchoredAt > MAX_CARD_AGE_MS) {
    state.messageId = null;
    state.lastRendered = '';
  }

  const card = renderCard(state);
  const text = card.text;
  if (state.messageId !== null && text === state.lastRendered) {
    state.dirty = false;
    return;
  }

  const epoch = state.epoch;
  state.inFlight = true;
  state.dirty = false;
  try {
    if (state.messageId === null) {
      const messageId = await sendCard(state, card, state.silentNext);
      // Torn down while the send was in flight — the session is gone, so
      // there is nothing left to adopt this message id.
      if (epoch !== state.epoch) return;
      if (messageId !== null) {
        state.messageId = messageId;
        state.anchoredAt = Date.now();
        state.lastEditAt = Date.now();
        state.lastRendered = text;
        state.silentNext = false;
        state.buried = false;
        retireReplaced(state);
      }
    } else {
      const ok = await editCard(state, state.messageId, card);
      if (epoch !== state.epoch) return;
      state.lastEditAt = Date.now();
      if (ok) state.lastRendered = text;
    }
  } finally {
    state.inFlight = false;
    const seal = state.sealPending;
    const move = state.movePending;
    state.sealPending = false;
    state.movePending = null;
    if (seal) sealCard(state.sessionKey);
    // A move only to stay in view has nothing to keep in view once the tasks are done.
    if (move && epoch === state.epoch && (!move.silent || state.running.size > 0)) {
      moveCard(state, move);
    } else if (!seal && state.dirty && epoch === state.epoch) {
      scheduleFlush(state);
    }
  }
}

/**
 * Delete what the card just posted replaces: a card it moved down from, and
 * the last sealed card if all that one held was the running list, which the
 * new card shows as well.
 */
function retireReplaced(state: CardState): void {
  const ids = [...state.retired];
  if (state.sealedId !== null && state.sealedEvents.length === 0) ids.push(state.sealedId);
  state.retired = [];
  state.sealedId = null;
  state.sealedEvents = [];
  const bot = botRef;
  if (!bot) return;
  for (const id of ids) {
    // Past 48h Telegram refuses, and the user may have deleted it already;
    // either way it stays as it is, sealed.
    Promise.resolve()
      .then(() => bot.api.deleteMessage(state.chatId, id))
      .catch((err: unknown) => console.debug('[BackgroundCard] delete failed:', describe(err)));
  }
}

/**
 * Post the card. A card whose formatting Telegram refuses goes out again as
 * plain text (see ./send.ts).
 */
async function sendCard(state: CardState, card: EntityMessage, silent: boolean): Promise<number | null> {
  if (!botRef) return null;
  const { api } = botRef;
  const opts = {
    ...(state.threadId !== undefined ? { message_thread_id: state.threadId } : {}),
    ...(silent ? { disable_notification: true } : {}),
  };
  try {
    const msg = await notInFeed(() => sendFormatted(api, state.chatId, card, opts));
    return msg.message_id;
  } catch (err) {
    if (noteRateLimit(state, err)) return null;
    console.error('[BackgroundCard] send failed:', describe(err));
    return null;
  }
}

async function editCard(state: CardState, messageId: number, card: EntityMessage): Promise<boolean> {
  if (!botRef) return false;
  try {
    await editFormatted(botRef.api, state.chatId, messageId, card);
    return true;
  } catch (err) {
    if (noteRateLimit(state, err)) return false;
    const msg = describe(err).toLowerCase();
    // Already showing this content — the render matched what is on screen.
    if (msg.includes('not modified')) return true;
    // The card was deleted out from under us; drop the anchor so the next
    // flush posts a fresh one rather than retrying a dead message id.
    if (msg.includes('message to edit not found') || msg.includes('message_id_invalid')) {
      state.messageId = null;
      state.lastRendered = '';
      return false;
    }
    console.error('[BackgroundCard] edit failed:', describe(err));
    return false;
  }
}

/** Record Telegram's retry_after so scheduleFlush backs off instead of hammering. */
function noteRateLimit(state: CardState, err: unknown): boolean {
  if (!(err instanceof GrammyError) || err.error_code !== 429) return false;
  const retryAfter = err.parameters.retry_after ?? 60;
  state.rateLimitedUntil = Date.now() + retryAfter * 1000;
  state.dirty = true;
  console.warn(`[BackgroundCard] rate limited, backing off for ${retryAfter}s`);
  return true;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The card's bottom line, under the running list: whether all is done, or,
 * on a sealed card, where the tasks still running go on. The card grows
 * downward, so on a long card the bottom is the only part on screen.
 */
function statusLine(running: number, sealed: boolean, empty: boolean): string | null {
  if (running === 0) return empty ? '✅ Nothing running' : '✅ All done';
  return sealed ? 'Still running · updates continue below' : null;
}

function renderCard(state: CardState, sealed = false): EntityMessage {
  for (let limit = state.events.length; limit >= 0; limit--) {
    const card = renderCardAt(state, limit, sealed);
    if (card.text.length <= MAX_CARD_CHARS) return card;
  }
  return sliceMessage(renderCardAt(state, 0, sealed), 0, MAX_CARD_CHARS);
}

function renderCardAt(state: CardState, eventLimit: number, sealed: boolean): EntityMessage {
  const b = new EntityText().add('📡 ').bold('Background activity');

  const shown = eventLimit > 0 ? state.events.slice(-eventLimit) : [];
  const dropped = state.events.length - shown.length;
  if (dropped > 0) {
    b.newline(2).italic(`… ${dropped} earlier event${dropped === 1 ? '' : 's'}`);
  }

  for (const event of shown) {
    b.newline(2).add(`${event.icon} `).italic(clockTime(event.at)).add(` ${truncate(event.title, MAX_TITLE_CHARS)}`);
    if (event.detail) {
      b.newline().pre(truncate(event.detail, MAX_DETAIL_CHARS));
    }
  }

  // What still runs comes last, under what has happened: the bottom of the
  // card is what stays on screen, and it reads in order.
  const running = [...state.running.values()].sort((a, b) => a.startedAt - b.startedAt);
  if (running.length > 0) {
    b.newline();
    const now = Date.now();
    for (const task of running) {
      const label = `${kindLabel(task.kind)}: ${truncate(task.description, MAX_TITLE_CHARS)}`;
      b.newline().add(`⏳ ${label} · `).italic(`running ${formatDuration(now - task.startedAt)}`);
    }
  }

  const empty = running.length === 0 && shown.length === 0 && dropped === 0;
  const status = statusLine(running.length, sealed, empty);
  if (status) b.newline(2).italic(status);

  return b.build();
}

function kindIcon(kind: BackgroundTaskKind): string {
  return kind === 'monitor' ? '📡'
    : kind === 'bash_background' ? '⚙️'
    : kind === 'workflow' ? '📋'
    : '🤖';
}

function kindLabel(kind: BackgroundTaskKind): string {
  return kind === 'monitor' ? 'Monitor'
    : kind === 'bash_background' ? 'Backgrounded'
    : kind === 'workflow' ? 'Workflow'
    : 'Subagent';
}

function completionIcon(kind: BackgroundTaskKind, status: string): string {
  if (status === 'failed') return '❌';
  if (status === 'killed' || status === 'stopped') return '🛑';
  return kind === 'monitor' ? '📡' : '✅';
}

export function formatDuration(elapsedMs: number): string {
  const seconds = Math.max(0, Math.round(elapsedMs / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' });
}

function truncate(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? trimmed.slice(0, max - 3) + '...' : trimmed;
}
