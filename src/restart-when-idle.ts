/**
 * The worker's half of /botrebuild's "when idle" option: restart once there is
 * nothing left that a restart would cut off.
 *
 * The launcher starts it ('drain'), and from then on this worker watches its
 * own work and tells the launcher what is holding it up ('drain_busy') until
 * there is nothing, at which point it says so ('drain_idle') and the launcher
 * restarts it the way it restarts any worker. The bot that ran the command
 * shows the launcher's tally in one message, edited as instances go
 * ('drain_render') — whichever incarnation of that bot is live by then, since
 * it may well have restarted first. When Telegram refused that message, the
 * restart goes ahead without one, and how it ended is said in the end.
 *
 * "Nothing left" is several things, because no one of them sees everything:
 *  - updates still in the middleware chain, such as a bot command that is under
 *    way. When the claudes outlive the restart (claude/pty-backend.ts), what is
 *    in the inbox (bot/inbox.ts) doesn't count: the next bot goes on with that,
 *    be it a message in line, a voice note being transcribed or a turn;
 *  - the Haiku side-call naming a turn's topic, and a thread rename held for
 *    its cooldown or on its way to Telegram: fire-and-forget after the reply,
 *    so nothing above counts them, and a restart over one loses the name;
 *  - unless the claudes outlive the restart, what would end with them: every
 *    turn, and the request queue knows of those no update started (/loop runs);
 *    a turn claude started itself on a background task's result; background
 *    tasks still running, whose results would start one of those; a shell
 *    command claude left running in the background, the same check the PTY idle
 *    reaper makes; and a wake-up still to fire (Claude Code's self-paced /loop).
 */

import { isMainThread, parentPort } from 'worker_threads';
import type { Api, MiddlewareFn } from 'grammy';
import type { Update } from 'grammy/types';
import { goesOnAfterRestart } from './bot/inbox.js';
import { busySessionCount } from './claude/request-queue.js';
import { claudesOutliveRestart } from './claude/pty-backend.js';
import { hasSelfStartedTurn, whenRepliesSent } from './claude/monitor-relay.js';
import { sessionsWithBackgroundShell, sessionsWithOnlyBackgroundShell } from './claude/pty-idle-reaper.js';
import { sessionsWithPendingWakeup } from './claude/session-wakeups.js';
import { topicCallsInFlight } from './claude/auto-topic-haiku.js';
import { taskTracker } from './telegram/task-tracker.js';
import { hold, isRefusedForNow, sendOrHold } from './telegram/outbox.js';
import { renamesOutstanding } from './telegram/thread-titles.js';

/** How often a draining worker looks again. */
const CHECK_MS = 2000;

const updatesInFlight = new Set<Update>();

/**
 * Notes updates from the moment they arrive until their handler returns.
 * Registered first, so an update waiting for the rest of it or behind another in
 * sequentialize counts as much as one being answered.
 */
export const noteUpdatesInFlight: MiddlewareFn = async ({ update }, next) => {
  updatesInFlight.add(update);
  try {
    await next();
  } finally {
    updatesInFlight.delete(update);
  }
};

export interface WorkSnapshot {
  updates: number;
  turns: number;
  selfStartedTurn: boolean;
  backgroundTasks: number;
  /** Live claudes with a shell command running in the background. */
  backgroundShells: number;
  /** Live claudes with a wake-up still to fire (a self-paced /loop). */
  pendingWakeups: number;
  /** Haiku side-calls still naming a topic. */
  topicCalls: number;
  /** Thread renames held for the cooldown or on their way to Telegram. */
  threadRenames: number;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** What is keeping the worker busy, in a few words — or null when nothing is. */
export function describeWork(work: WorkSnapshot): string | null {
  const parts: string[] = [];
  if (work.turns > 0) parts.push(plural(work.turns, 'turn running', 'turns running'));
  // Every turn an update started is an update too, so these only say
  // something when no turn accounts for them.
  else if (work.updates > 0) parts.push(plural(work.updates, 'message being handled', 'messages being handled'));
  if (work.selfStartedTurn) parts.push('answering a background task');
  if (work.backgroundTasks > 0) parts.push(plural(work.backgroundTasks, 'background task', 'background tasks'));
  if (work.backgroundShells > 0) parts.push(plural(work.backgroundShells, 'background shell command', 'background shell commands'));
  if (work.pendingWakeups > 0) parts.push(plural(work.pendingWakeups, '/loop waiting to run again', '/loops waiting to run again'));
  if (work.topicCalls > 0) parts.push(work.topicCalls === 1 ? 'naming the topic' : `naming ${work.topicCalls} topics`);
  if (work.threadRenames > 0) parts.push(work.threadRenames === 1 ? 'renaming a thread' : `renaming ${work.threadRenames} threads`);
  return parts.length > 0 ? parts.join(', ') : null;
}

/** What a restart would cut off now. */
export function workCutOff(): WorkSnapshot {
  const names = { topicCalls: topicCallsInFlight(), threadRenames: renamesOutstanding() };
  if (claudesOutliveRestart()) {
    const updates = [...updatesInFlight].filter((update) => !goesOnAfterRestart(update)).length;
    return { ...names, updates, turns: 0, selfStartedTurn: false, backgroundTasks: 0, backgroundShells: 0, pendingWakeups: 0 };
  }
  return {
    ...names,
    updates: updatesInFlight.size,
    turns: busySessionCount(),
    selfStartedTurn: hasSelfStartedTurn(),
    backgroundTasks: taskTracker.getBackgroundedTotal(),
    backgroundShells: sessionsWithBackgroundShell(),
    pendingWakeups: sessionsWithPendingWakeup(),
  };
}

/**
 * What a full restart (/botrestart full) would cut off in this bot, which ends
 * the claudes along with it, or null when that is nothing.
 */
export function workEndedByFullRestart(): string | null {
  return describeWork({
    turns: busySessionCount(),
    selfStartedTurn: hasSelfStartedTurn(),
    backgroundTasks: taskTracker.getBackgroundedTotal(),
    backgroundShells: sessionsWithOnlyBackgroundShell(),
    pendingWakeups: sessionsWithPendingWakeup(),
    // Not work of the user's, and the command that asks is an update itself.
    updates: 0,
    topicCalls: 0,
    threadRenames: 0,
  });
}

interface LauncherMessage {
  type?: string;
  requestId?: string;
  chatId?: number;
  messageId?: number;
  text?: string;
  buttons?: boolean;
}

/** The status message's buttons: route back through handleBotRebuildCallback. */
export const IDLE_RESTART_BUTTONS = [
  [
    { text: '⚡ Restart the rest now', callback_data: 'botrebuild:idle_force' },
    { text: '✖️ Cancel', callback_data: 'botrebuild:idle_cancel' },
  ],
];

/**
 * What goes to the launcher for the id of a status message that Telegram refused:
 * the thread it was for, as a negative number, or 0 without one. The launcher hands
 * it back with the tally as it does an id, also to the bot that comes after this one,
 * which can tell from it where to say how the restart ended.
 */
export function withoutStatusMessage(threadId: number | undefined): number {
  return threadId ? -threadId : 0;
}

/**
 * Show the launcher's tally. When Telegram takes nothing now, or refused the status
 * message to begin with, only how it ended is worth keeping for later.
 */
async function showTally(api: Api, chatId: number, messageId: number, text: string, waiting: boolean): Promise<void> {
  if (messageId <= 0) {
    if (waiting) return;
    const thread = messageId < 0 ? { message_thread_id: -messageId } : {};
    await sendOrHold(api, { chat_id: chatId, text, ...thread }, () => api.sendMessage(chatId, text, thread));
    return;
  }
  const reply_markup = { inline_keyboard: waiting ? IDLE_RESTART_BUTTONS : [] };
  try {
    await api.editMessageText(chatId, messageId, text, { reply_markup });
  } catch (error) {
    if (waiting || !isRefusedForNow(error)) throw error;
    hold(api, 'editMessageText', { chat_id: chatId, message_id: messageId, text, reply_markup }, error.parameters.retry_after);
  }
}

/**
 * Listen for the launcher's drain messages and say we can take them. Called
 * once the bot is up; a no-op outside multi-instance mode.
 *
 * The 'ready' is what the launcher waits for before sending anything: a
 * worker still starting up has no listener yet, and a 'drain' sent into that
 * gap would leave the launcher waiting on an instance that never heard it.
 */
export function initRestartWhenIdle(api: Api): void {
  if (isMainThread || !parentPort) return;
  const pp = parentPort;

  let timer: NodeJS.Timeout | null = null;
  let lastReported: string | null = null;
  let checking = false;

  const stop = (): void => {
    if (timer) clearInterval(timer);
    timer = null;
    lastReported = null;
  };

  const check = async (): Promise<void> => {
    if (!timer || checking) return;
    const busy = describeWork(workCutOff());
    if (busy) {
      if (busy !== lastReported) pp.postMessage({ type: 'drain_busy', detail: busy });
      lastReported = busy;
      return;
    }
    // A reply the relay has handed on may still be on its way to Telegram.
    // Let it land, then make sure nothing new started while it did.
    checking = true;
    try {
      await whenRepliesSent();
    } finally {
      checking = false;
    }
    if (!timer || describeWork(workCutOff())) return;
    stop();
    console.log('[IdleRestart] Nothing left to finish — asking to be restarted');
    pp.postMessage({ type: 'drain_idle' });
  };

  pp.on('message', (msg: LauncherMessage) => {
    if (msg?.type === 'drain') {
      // A rebuild while one is still pending: the launcher's new tally starts
      // out blank, so say again what is holding this worker up.
      lastReported = null;
      if (timer) return;
      console.log('[IdleRestart] Restart pending — waiting until it cuts nothing off');
      // Not checked straight away: the bot that ran the command is still in
      // that command's handler, and so are the others for a moment if this
      // arrived alongside a message.
      timer = setInterval(() => { void check(); }, CHECK_MS);
      timer.unref();
    } else if (msg?.type === 'drain_cancel') {
      if (timer) console.log('[IdleRestart] Pending restart cancelled');
      stop();
    } else if (msg?.type === 'work_query') {
      pp.postMessage({ type: 'work_report', requestId: msg.requestId, detail: workEndedByFullRestart() ?? undefined });
    } else if (msg?.type === 'drain_render') {
      if (msg.chatId === undefined || msg.messageId === undefined || !msg.text) return;
      showTally(api, msg.chatId, msg.messageId, msg.text, !!msg.buttons).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('message is not modified')) return;
        console.warn('[IdleRestart] Could not update the status message:', message);
      });
    }
  });

  pp.postMessage({ type: 'ready' });
}
