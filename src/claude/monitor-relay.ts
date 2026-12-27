import * as fs from 'fs';
import type { Bot } from 'grammy';
import { finish, journalIn, scoped, type Journal, type JournalEntries } from './journal.js';
import { extractText, sessionJsonlPath, turnRecordOf, type JsonlRecord } from './session-jsonl.js';
import { isSubagentTool } from './subagent-tools.js';
import { buildSyntheticCtx } from './synthetic-ctx.js';
import { logTurn } from './turn-log.js';
import { parseSessionKey } from '../utils/session-key.js';
import { sendMarkdown } from '../telegram/send.js';
import { taskTracker, type TaskState } from '../telegram/task-tracker.js';
import {
  setBackgroundCardBot,
  noteTaskArmed,
  noteTaskFinished,
  noteMonitorEvent,
  sealCard,
  clearCard,
  keepCard,
  restoreCard,
  type KeptCard,
} from '../telegram/background-activity-card.js';
import { config } from '../config.js';

/**
 * The Monitor relay. When claude calls its built-in Monitor tool, events
 * that fire later (after our user-turn has ended) show up as new assistant
 * records appended to the session JSONL. Without this module those records
 * would never reach Telegram — the turn pipeline only forwards content
 * while a turn is active.
 *
 * Mechanism: per-session JSONL watcher armed on the first Monitor PreToolUse.
 * Tracks byte position; on file change, reads new bytes and parses them.
 * Suppresses relay while a user turn is active so the turn's own response
 * doesn't double-post — the turn pipeline delivers that directly.
 *
 * Between those turns, claude answers a task that reports back by starting a
 * turn of its own. Nothing streams that turn, so the relay collects its prose
 * and, when claude closes the turn, sends it as the turn pipeline sends a
 * reply: whole, in one go. That is usually the answer the background work was
 * for, and often longer than a card can hold. It ends the way a reply of the
 * turn pipeline's does too, with the status line under it.
 *
 * State is per-sessionKey and torn down with the session. When the claude
 * outlives a restart of the bot (host/claude-host.ts), its state does too: see
 * keepRelay and restoreRelay.
 *
 * This module is also what feeds `taskTracker`. Nothing else tells the bot a
 * task started or ended — so without this, /tasks and the streaming footer's
 * 🔄/📡 counters would read "nothing running" while monitors and subagents
 * were live. The arm/terminal-notification pair already tracked here for
 * message editing is exactly that lifecycle, so it drives both.
 *
 * Chat output is not one message per event. Arms, monitor firings and
 * completions are all folded into a single re-anchoring card per session
 * (src/telegram/background-activity-card.ts); this module supplies the
 * entries, and the turn boundaries that tell the card when to re-post.
 */

interface MonitorState {
  sessionKey: string;
  cwd: string;
  claudeSessionId: string;
  jsonlPosition: number;
  watcher: fs.FSWatcher | null;
  /** Looking for a log that isn't on disk yet, to watch it once it is. See startWatching. */
  lookingForLog: NodeJS.Timeout | null;
  /**
   * The turn of the chat's that is under way, which the turn pipeline brings
   * to the chat. Null between those, when all that claude does is its own.
   */
  ours: OurTurn | null;
  /**
   * The turn claude started itself that is underway: something arrived between
   * our turns and claude hasn't closed the turn it started on it yet.
   */
  selfTurn: SelfTurn | null;
  /** Coalesce rapid-fire change events into one read. */
  pendingRead: NodeJS.Timeout | null;
  /**
   * The prose of a turn claude started itself, one entry per assistant text
   * record, held until the turn closes. Lives across handleChange calls
   * because a turn that runs tools spans many of them.
   */
  reply: string[];
  /**
   * The replies on their way to the chat, in order. One leaves once it's there, so
   * whatever a bot that stops hasn't sent is still in here for the next one.
   */
  outbox: OutgoingReply[];
  /** Resolves once everything in the outbox is in the chat. */
  replySent: Promise<void>;
  /** Called once the turn of the chat's that is over has been delivered. */
  onDelivered: (() => void)[];
  /**
   * The turn claude started itself has put something in the chat: its prose,
   * or a tool's post it made way for. Such a turn takes the status line when
   * it closes, even with nothing more to say by then.
   */
  postedInTurn: boolean;
  /**
   * Armed-task bookkeeping keyed by tool_use_id. Populated by
   * onAsyncToolArmed when an async tool fires; consumed by handleChange
   * when the matching terminal task-notification arrives — the only place
   * the task's kind, description and start time are still available to
   * render its completion.
   */
  armedTasks: Map<string, ArmedTask>;
  /**
   * The line Claude Code shows above a turn a wake-up started ("Claude
   * resuming /loop wakeup (Dec 10 12:06pm)"), held until the turn writes
   * something. A pass with nothing to say posts nothing, as Claude Code folds
   * such a pass away.
   */
  wakeHeader?: string;
}

/** What claude wrote in a turn it started itself, on its way to the chat. */
export interface OutgoingReply {
  text: string;
  /** The turn is over and has put something in the chat, so the status line goes under it. */
  closes: boolean;
  /** Its journal: what of it is in the chat. */
  done: JournalEntries;
}

interface SelfTurn {
  /** When it began, by claude's log. Unknown for what is left of a turn of the chat's that nobody goes on with. */
  since?: number;
  /** The last claude said in it is that its request failed. */
  failed?: boolean;
}

/** How far the log has a turn of the chat's. */
interface OurTurn {
  /** It has the turn's prompt. A turn that ends before that is another one. */
  prompted: boolean;
  /**
   * The turn has ended, and nothing after that point has been read. Claude can
   * have gone on with a turn of its own by then, which is read once ours has
   * been delivered, so that it comes below it.
   */
  over: boolean;
}

interface ArmedTask {
  kind: AsyncToolKind;
  description: string;
  startedAt: number;
  /** See TaskState.claudeTaskId. */
  claudeTaskId?: string;
  /**
   * The subagent that started it, by claude's id for the agent; unset for a
   * task of the chat's own claude. How such a task ends is told to the
   * subagent, not in this log's turns: see retireAgentsTask.
   */
  agentId?: string;
}

interface TaskNotification {
  taskId: string;
  toolUseId: string;
  status: string;
  summary: string;
  event: string;
}

function parseTaskNotification(rec: { origin?: { kind?: string }; message?: { content?: unknown } }): TaskNotification | null {
  // origin.kind is the cleanest discriminator when the field is present;
  // fall back to the wrapper tag in older records that don't carry it.
  const isNotif = rec.origin?.kind === 'task-notification';
  const content = rec.message?.content;
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    const textBlock = content.find((b: unknown) =>
      !!b && typeof b === 'object'
      && (b as { type?: string }).type === 'text'
      && typeof (b as { text?: unknown }).text === 'string',
    ) as { text: string } | undefined;
    if (!textBlock) return null;
    text = textBlock.text;
  } else {
    return null;
  }

  // The tag has to open the text: a prompt that only mentions it (Claude
  // Code's /loop instructions do, so every wake-up's turn would read as a
  // monitor firing) isn't one.
  if (!isNotif && !text.trimStart().startsWith('<task-notification>')) return null;

  const taskIdMatch = text.match(/<task-id>([^<]*)<\/task-id>/);
  const toolUseIdMatch = text.match(/<tool-use-id>([^<]*)<\/tool-use-id>/);
  const statusMatch = text.match(/<status>([^<]*)<\/status>/);
  const summaryMatch = text.match(/<summary>([\s\S]*?)<\/summary>/);
  const eventMatch = text.match(/<event>([\s\S]*?)<\/event>/);

  const event = eventMatch?.[1].trim() ?? '';
  return {
    taskId: taskIdMatch?.[1].trim() ?? '',
    toolUseId: toolUseIdMatch?.[1].trim() ?? '',
    status: statusMatch?.[1].trim() || (MONITOR_EXPIRED.test(event) ? 'expired' : ''),
    summary: summaryMatch?.[1].trim() ?? '',
    event,
  };
}

/**
 * The notice a Monitor gets when its timeout runs out. It is the Monitor's
 * last, but it reads like any of its events: no `<status>`, and no
 * `<tool-use-id>` either, only claude's own task id. "[Monitor expired after
 * 9m with no events delivered. …]", or "with 3 events delivered" (2.1.332).
 */
const MONITOR_EXPIRED = /^\[Monitor expired after /;

interface QueuedCommandAttachment {
  type?: string;
  prompt?: unknown;
  origin?: { kind?: string };
}

/**
 * A task-notification claude delivered into a turn that was already running.
 * It gets no user record of its own: the queue logs it as removed with reason
 * `absorbed_mid_turn`, and the turn carries it as a `queued_command`
 * attachment.
 */
function parseAbsorbedNotification(attachment: QueuedCommandAttachment | undefined): TaskNotification | null {
  if (attachment?.type !== 'queued_command') return null;
  return parseTaskNotification({ origin: attachment.origin, message: { content: attachment.prompt } });
}

const states = new Map<string, MonitorState>();
let botRef: Bot | null = null;
let keepForNextBot: (sessionKey: string) => boolean = () => false;

/**
 * How to have a session's relay kept for the next bot at once. Gives false when no
 * next bot goes on with the session, as when its claude ends with this one.
 */
export function setRelayKeeper(keep: (sessionKey: string) => boolean): void {
  keepForNextBot = keep;
}

function keep(state: MonitorState): boolean {
  return states.get(state.sessionKey) === state && keepForNextBot(state.sessionKey);
}

/**
 * Send a relay message, its markdown converted to entities (split if long;
 * a part Telegram refuses the formatting of goes out as plain text). Mirrors
 * the turn pipeline in messageSender.sendMessage so monitor/push messages
 * render bold, code, links, etc.
 */
async function sendFormatted(
  chatId: number,
  threadOpts: { message_thread_id?: number },
  text: string,
  context: string,
): Promise<void> {
  if (!botRef) return;
  try {
    await sendMarkdown(botRef.api, chatId, text, threadOpts);
  } catch (err) {
    console.error(`[Monitor] send failed (${context}):`, err instanceof Error ? err.message : err);
  }
}

const COALESCE_MS = 200;
/** How often to look for a session log that isn't on disk yet. */
const LOG_LOOK_EVERY_MS = 250;

export function setMonitorRelayBot(bot: Bot): void {
  botRef = bot;
  setBackgroundCardBot(bot);
}

export type AsyncToolKind = 'monitor' | 'bash_background' | 'subagent' | 'workflow';

/**
 * Kind → the `taskType` string /tasks groups on: Claude Code's own names for
 * the kinds of task.
 */
const TASK_TYPE_BY_KIND: Record<AsyncToolKind, string> = {
  monitor: 'monitor_mcp',
  bash_background: 'local_bash',
  subagent: 'local_agent',
  workflow: 'local_workflow',
};

/**
 * Which tool calls are backgrounded — i.e. PostToolUse fires almost at once,
 * the user-turn returns, and the real outcome arrives later as a
 * task-notification. Returns null for everything synchronous.
 *
 * A tool missing from this list is invisible twice over: its completion never
 * reaches Telegram, and it never appears in /tasks. Add new backgrounded
 * tools here.
 */
export function classifyAsyncTool(
  toolName: string,
  toolInput: Record<string, unknown>,
): AsyncToolKind | null {
  if (toolName === 'Monitor') return 'monitor';
  // Bash is only async on the explicit opt-in; the common case is synchronous.
  if (toolName === 'Bash') return toolInput.run_in_background === true ? 'bash_background' : null;
  if (toolName === 'Workflow') return 'workflow';
  if (isSubagentTool(toolName)) return 'subagent';
  return null;
}

/**
 * A plain Bash call claude moved to the background partway through. A command
 * that runs into the 10-minute foreground cap isn't killed: the call returns
 * with a `backgroundTaskId`, and the command finishes later the way a
 * run_in_background one does, with a task-notification. classifyAsyncTool saw
 * an ordinary call at PreToolUse, so only the response tells.
 */
export function movedToBackground(
  toolName: string,
  toolInput: Record<string, unknown>,
  toolResponse: unknown,
): boolean {
  if (toolName !== 'Bash' || classifyAsyncTool(toolName, toolInput) !== null) return false;
  return !!toolResponse && typeof toolResponse === 'object'
    && typeof (toolResponse as { backgroundTaskId?: unknown }).backgroundTaskId === 'string';
}

/**
 * The session's relay state, made and its log watched if it has none yet.
 * `inOurTurn` is for a new state: whether a turn is running that the turn
 * pipeline streams, which every caller is inside of but a turn claude started
 * itself.
 */
function watchedState(sessionKey: string, cwd: string, claudeSessionId: string, inOurTurn: boolean): MonitorState {
  let state = states.get(sessionKey);
  if (!state) {
    state = {
      sessionKey,
      cwd,
      claudeSessionId,
      jsonlPosition: 0,
      watcher: null,
      lookingForLog: null,
      ours: inOurTurn ? { prompted: true, over: false } : null,
      selfTurn: null,
      pendingRead: null,
      reply: [],
      outbox: [],
      replySent: Promise.resolve(),
      onDelivered: [],
      postedInTurn: false,
      armedTasks: new Map(),
    };
    states.set(sessionKey, state);
    startWatching(state);
  }
  // claudeSessionId can change if the session was reset between turns;
  // refresh so the watcher tracks the correct log on the next arm.
  if (state.claudeSessionId !== claudeSessionId) {
    state.claudeSessionId = claudeSessionId;
    stopWatcher(state);
    startWatching(state);
  }
  return state;
}

/**
 * Claude set a wake-up (ScheduleWakeup, Claude Code's self-paced /loop). It
 * fires inside claude as a prompt of its own, a turn claude starts itself
 * like the one a finished task starts, so the log is watched from now on to
 * bring that turn to the chat. Nothing is tracked as a task: the wake-up is
 * not running, and session-wakeups.ts keeps the claude alive for it.
 */
export function watchForWakeup(sessionKey: string, cwd: string, claudeSessionId: string, inOurTurn: boolean): void {
  watchedState(sessionKey, cwd, claudeSessionId, inOurTurn);
}

/**
 * Register that an async tool was invoked (see classifyAsyncTool). Arms the
 * JSONL watcher on first call per session so future task-notifications and
 * their assistant responses get relayed to Telegram, and records the task
 * with `taskTracker` so /tasks and the footer counters can see it.
 *
 * Idempotent — multiple async tool calls in one session share one watcher.
 *
 * `startedAt` is for a task that was already running when it was armed — see
 * movedToBackground. `agentId` is the subagent that started it, if one did.
 */
export function onAsyncToolArmed(
  kind: AsyncToolKind,
  sessionKey: string,
  cwd: string,
  claudeSessionId: string,
  description: string,
  toolUseId?: string,
  startedAt = Date.now(),
  command?: string,
  agentId?: string,
): void {
  const state = watchedState(sessionKey, cwd, claudeSessionId, true);
  // Register before the Telegram round-trip, not after it. These entries are
  // what /tasks and the footer counters read, so a failed sendMessage must
  // not render a live background task invisible.
  //
  // A task without a tool_use_id is untrackable rather than merely unposted:
  // the terminal task-notification identifies itself by that id, so there'd
  // be nothing to match the completion against and the entry would leak as a
  // permanently-"running" ghost. Relay it to chat, but don't track it.
  if (toolUseId) {
    state.armedTasks.set(toolUseId, {
      kind,
      description,
      startedAt,
      ...(agentId !== undefined ? { agentId } : {}),
    });
    taskTracker.start(sessionKey, {
      taskId: toolUseId,
      toolUseId,
      description,
      ...(command !== undefined ? { command } : {}),
      taskType: TASK_TYPE_BY_KIND[kind],
      startedAt,
    });
  }

  noteTaskArmed(sessionKey, kind, description, toolUseId, startedAt);
}

/**
 * The launching call has returned claude's own id for a backgrounded task
 * (`backgroundTaskId` in a Bash response, `taskId` in a Monitor's). Remember
 * it: TaskStop names the task by that id, and so does the notice of a Monitor
 * that expired, neither carrying the tool_use_id everything else is keyed by.
 */
export function noteClaudeTaskId(sessionKey: string, toolUseId: string, claudeTaskId: string): void {
  const armed = states.get(sessionKey)?.armedTasks.get(toolUseId);
  if (armed) armed.claudeTaskId = claudeTaskId;
  taskTracker.setClaudeTaskId(sessionKey, toolUseId, claudeTaskId);
}

/**
 * Claude called TaskStop on a task. The task is killed, but claude writes no
 * task-notification for a task it stopped itself, so the completion path
 * never fires and the entry would stay "running" until the bot restarts, the
 * footer saying so under every reply. Retire it here instead, as stopped.
 *
 * Returns false for a task this relay never armed (one claude started between
 * turns, or before the last restart), which has nothing to retire.
 */
export function onTaskStopped(sessionKey: string, claudeTaskId: string): boolean {
  const state = states.get(sessionKey);
  if (!state) return false;
  const entry = [...state.armedTasks].find(([, armed]) => armed.claudeTaskId === claudeTaskId);
  if (!entry) return false;
  const [toolUseId, armed] = entry;
  retireTask(state, toolUseId, armed, 'stopped');
  return true;
}

/** What a subagent call returns when the agent went on in the background: its outcome comes later, as a task-notification. */
const SUBAGENT_LAUNCH_STATUSES = new Set(['async_launched', 'remote_launched', 'teammate_spawned']);

/**
 * How a subagent call that has returned left its agent: 'running' when it
 * went on in the background, otherwise the status it finished with. A call
 * claude waited on returns once the agent is done (status "completed"), and
 * no task-notification follows it, so its task must be retired from here.
 */
export function subagentOutcome(toolResponse: unknown): 'running' | string {
  const status = toolResponse && typeof toolResponse === 'object'
    ? (toolResponse as { status?: unknown }).status
    : undefined;
  if (typeof status !== 'string' || SUBAGENT_LAUNCH_STATUSES.has(status)) return 'running';
  return status;
}

/**
 * Retire what a subagent left running when it was stopped, or when the call
 * claude waited on it with returned: its tasks end with it, and nothing in any
 * log says so (2.1.358). An agent that went on in the background and finished
 * is another matter: its tasks can outlive its report, and each still gets a
 * notice of its own.
 */
export function onSubagentGone(sessionKey: string, agentId: string): void {
  const state = states.get(sessionKey);
  if (!state || !agentId) return;
  for (const [toolUseId, armed] of [...state.armedTasks]) {
    if (armed.agentId === agentId) retireTask(state, toolUseId, armed, 'stopped');
  }
}

/** Take a task that is over off every list, and record on the card how it ended. */
function retireTask(
  state: MonitorState,
  toolUseId: string,
  armed: ArmedTask,
  status: string,
  attention?: Parameters<typeof noteTaskFinished>[3],
): void {
  state.armedTasks.delete(toolUseId);
  taskTracker.remove(state.sessionKey, toolUseId);
  noteTaskFinished(
    state.sessionKey,
    toolUseId,
    { kind: armed.kind, description: armed.description, status, elapsedMs: Date.now() - armed.startedAt },
    attention,
  );
}

/**
 * An async tool's call returned with the task already over: a subagent claude
 * waited on, or one whose call failed. Retire it as the completion path would
 * have. No notification: it ended inside the turn, which reports it itself.
 *
 * Returns false for a task this relay never armed.
 */
export function onAsyncToolReturned(sessionKey: string, toolUseId: string, status: string): boolean {
  const state = states.get(sessionKey);
  const armed = state?.armedTasks.get(toolUseId);
  if (!state || !armed) return false;
  retireTask(state, toolUseId, armed, status);
  return true;
}

/** A turn of the chat's begins. Again, after a restart of the bot, when it was under way already. */
export function markTurnStart(sessionKey: string): void {
  const state = states.get(sessionKey);
  if (state?.ours) return;
  if (state) {
    // A turn claude started itself may not be read to the end yet, or not
    // closed. What it wrote goes out now, ahead of this turn, instead of
    // being skipped as this turn's. Without a status line, even if the log
    // turns out to have closed it: this turn is under way and ends with one.
    drain(state, false);
    void sendReply(state);
    state.postedInTurn = false;
    state.ours = { prompted: false, over: false };
    endSelfTurn(state, 'not seen to end');
    state.wakeHeader = undefined;
  }
  // The user's own message has just buried any card left over from the
  // previous quiet window; start a fresh one rather than going on editing
  // where nobody is looking.
  sealCard(sessionKey);
}

/** Its prompt goes in now. Whatever the log has up to here isn't about it. */
export function markTurnSent(sessionKey: string): void {
  const state = states.get(sessionKey);
  if (!state?.ours) return;
  drain(state);
  state.ours.prompted = false;
}

/**
 * Claude is done with it, and the turn pipeline goes on to deliver what came of
 * it. A turn whose end isn't in the log, as when a slash command never reached
 * the model, ends where the log does now.
 */
export function markTurnOver(sessionKey: string): void {
  const state = states.get(sessionKey);
  if (!state?.ours) return;
  // Read what is pending while the turn is still ours, so terminal
  // task-notifications that landed in it get edit-in-place treatment.
  drain(state);
  state.ours.over = true;
  // The turn pipeline posts its reply as soon as this returns, so whatever
  // is on the card is about to be buried. Seal it — with the completions
  // drained above already on it.
  sealCard(sessionKey);
}

/** It has been delivered. What claude has done since it ended is its own, and goes below it. */
export function markTurnEnd(sessionKey: string): void {
  const state = states.get(sessionKey);
  if (!state) return;
  if (state.ours && !state.ours.over) markTurnOver(sessionKey);
  state.ours = null;
  drain(state);
  for (const delivered of state.onDelivered.splice(0)) delivered();
}

/**
 * Bring the chat up to date ahead of something a tool posts in a turn claude
 * started itself — a question, a file. Nothing streams such a turn, so what
 * it has written so far goes out first, and the card is sealed: both stay
 * above the post, and what the turn writes after it lands below rather than
 * on a card the post has buried.
 *
 * Claude can be this far while the reply to the chat's own message is still on its
 * way. That goes above it all.
 */
export async function settleBeforePost(sessionKey: string): Promise<void> {
  const state = states.get(sessionKey);
  if (state) {
    drain(state);
    if (state.ours?.over) await new Promise<void>((resolve) => { state.onDelivered.push(resolve); });
    if (!state.ours) {
      // The post counts as the turn's, with or without prose ahead of it.
      state.postedInTurn = true;
      await sendReply(state);
    }
  }
  sealCard(sessionKey);
}

/**
 * A turn claude started itself has just been interrupted. The log can't be left
 * to say so: an Esc that lands before any output writes no record at all, so
 * going by the log alone would leave the turn open until the next one of ours.
 */
export function markSelfTurnInterrupted(sessionKey: string): void {
  const state = states.get(sessionKey);
  if (!state || state.ours) return;
  drain(state);
  endSelfTurn(state, 'stopped');
  void sendReply(state);
  // Cut short rather than closed, and by someone looking at the chat.
  state.postedInTurn = false;
}

/** The turn claude started itself is over, if one was open: `at` when, by claude's log. */
function endSelfTurn(state: MonitorState, ended: string, at = Date.now()): void {
  const { sessionKey, claudeSessionId, selfTurn } = state;
  if (!selfTurn) return;
  state.selfTurn = null;
  const { since, failed } = selfTurn;
  logTurn({
    sessionKey,
    turn: "a turn of Claude's own",
    ended: ended === 'done' && failed ? 'failed (ClaudeApiError)' : ended,
    tookMs: since && at - since,
    claudeSessionId,
  });
}

/** The sessions to look at: the one asked about, or all of them. */
function statesFor(sessionKey?: string): MonitorState[] {
  if (sessionKey === undefined) return [...states.values()];
  const state = states.get(sessionKey);
  return state ? [state] : [];
}

/**
 * Whether a turn claude started itself is still going, or its reply hasn't
 * been handed on yet. Nothing in the request queue knows about such a turn.
 */
export function hasSelfStartedTurn(sessionKey?: string): boolean {
  return statesFor(sessionKey).some((state) => state.selfTurn !== null || state.reply.length > 0);
}

/**
 * How long claude must sit at its prompt, with its log not growing, before a
 * turn it started itself counts as over though the log never closed it.
 */
export const STALE_SELF_TURN_MS = 2 * 60_000;

/** Per open self-started turn: since when claude was seen idle at its prompt, and the log's size then. */
const atPromptSince = new Map<string, { since: number; logSize: number }>();

/**
 * Close the turns claude started itself that are plainly over, though nothing
 * in the log closed them. A turn opens on a record the watcher reads and only
 * a record closes it, so any record that opens one by mistake, with no turn
 * behind it, holds it open until the bot restarts: /botrebuild's "when idle"
 * waits on it, the idle reaper spares its claude, and a message waits behind
 * it. Idle compaction did that on 11-23, and two bots sat "answering a
 * background task" for two days.
 *
 * So a self-started turn whose claude has sat at its input box, generating
 * nothing and asking nothing, with the log not growing, for STALE_SELF_TURN_MS
 * is closed here, and whatever it wrote goes out. Called every so often with
 * a check of claude's screen; returns the sessions it closed.
 */
export function closeStaleSelfTurns(isAtPrompt: (sessionKey: string) => boolean, now = Date.now()): string[] {
  for (const key of atPromptSince.keys()) {
    if (!states.get(key)?.selfTurn) atPromptSince.delete(key);
  }
  const closed: string[] = [];
  for (const state of states.values()) {
    if (!state.selfTurn || state.ours) continue;
    const key = state.sessionKey;
    if (!isAtPrompt(key)) {
      atPromptSince.delete(key);
      continue;
    }
    let logSize: number;
    try {
      logSize = fs.statSync(sessionJsonlPath(state.cwd, state.claudeSessionId)).size;
    } catch {
      continue;
    }
    const seen = atPromptSince.get(key);
    if (!seen || seen.logSize !== logSize) {
      atPromptSince.set(key, { since: now, logSize });
      continue;
    }
    if (now - seen.since < STALE_SELF_TURN_MS) continue;
    atPromptSince.delete(key);
    // Whatever the watcher hasn't read yet first: a close in there ends the
    // turn the ordinary way.
    drain(state);
    if (!state.selfTurn) continue;
    console.warn(
      `[Monitor] ${key}: closing a turn claude started itself that the log never closed — `
      + `claude has sat at its prompt for ${Math.round((now - seen.since) / 1000)}s`,
    );
    endSelfTurn(state, 'not seen to end', now);
    void sendReply(state, true);
    closed.push(key);
  }
  return closed;
}

/** Resolves once every reply already handed on is in its chat. */
export async function whenRepliesSent(sessionKey?: string): Promise<void> {
  await Promise.all(statesFor(sessionKey).map((state) => state.replySent));
}

/**
 * What the relay knows about a session, for the bot after this one. Read from
 * `jsonlPosition` on, the log tells the rest: a task that finished while no bot
 * was there, and what claude said to it.
 */
export interface KeptRelay {
  cwd: string;
  claudeSessionId: string;
  jsonlPosition: number;
  ours?: OurTurn | null;
  selfTurnOpen: boolean;
  /** SelfTurn.since */
  selfTurnSince?: number;
  reply: string[];
  outbox?: OutgoingReply[];
  postedInTurn: boolean;
  wakeHeader?: string;
  armedTasks: [string, ArmedTask][];
  tasks: TaskState[];
  card?: KeptCard;
}

export function keepRelay(sessionKey: string): KeptRelay | undefined {
  const state = states.get(sessionKey);
  if (!state) return undefined;
  const { cwd, claudeSessionId, jsonlPosition, ours, selfTurn, reply, outbox, postedInTurn, wakeHeader, armedTasks } = state;
  return {
    cwd,
    claudeSessionId,
    jsonlPosition,
    ours,
    selfTurnOpen: selfTurn !== null,
    selfTurnSince: selfTurn?.since,
    reply,
    outbox,
    postedInTurn,
    wakeHeader,
    armedTasks: [...armedTasks],
    tasks: taskTracker.getTasks(sessionKey),
    card: keepCard(sessionKey),
  };
}

/**
 * Go on where the bot before this one stopped, starting with what the log says
 * happened since. `ourTurnGoesOn` is whether the turn of the chat's it was in,
 * if any, is this bot's to finish. Otherwise what claude still does in it comes
 * to the chat the way a turn of claude's own does.
 */
export function restoreRelay(sessionKey: string, kept: KeptRelay, ourTurnGoesOn: boolean): void {
  taskTracker.restore(sessionKey, kept.tasks);
  if (kept.card) restoreCard(sessionKey, kept.card);
  const state = watchedState(sessionKey, kept.cwd, kept.claudeSessionId, false);
  // Making the state put it at the end of the log.
  state.jsonlPosition = kept.jsonlPosition;
  state.ours = ourTurnGoesOn ? kept.ours ?? null : null;
  const selfTurnOpen = kept.ours && !ourTurnGoesOn ? !kept.ours.over : kept.selfTurnOpen;
  state.selfTurn = selfTurnOpen ? { since: kept.selfTurnSince } : null;
  state.reply = kept.reply;
  state.postedInTurn = kept.postedInTurn;
  state.wakeHeader = kept.wakeHeader;
  state.armedTasks = new Map(kept.armedTasks);
  for (const reply of kept.outbox ?? []) send(state, reply);
  handleChange(state);
}

/** Read no more: this bot is on its way out, and the next one reads on from here. */
export function suspendRelays(): void {
  for (const state of states.values()) {
    stopWatcher(state);
    if (state.pendingRead) clearTimeout(state.pendingRead);
    state.pendingRead = null;
  }
}

export function teardown(sessionKey: string): void {
  const state = states.get(sessionKey);
  if (!state) return;
  stopWatcher(state);
  // A turn claude started itself and never got to close — it crashed, or was
  // cleared or restarted mid-turn. What it wrote is still the user's to read.
  // No status line under it: the session it would describe is going away.
  drain(state, false);
  endSelfTurn(state, 'ended with its claude');
  states.delete(sessionKey);
  void sendReply(state);
  for (const delivered of state.onDelivered.splice(0)) delivered();
  clearCard(sessionKey);
  // This relay owns the tracker entries (_cleanupSession is teardown's sole
  // caller). Drop them with the session so a respawned one doesn't inherit
  // tasks that died with the old process.
  taskTracker.clear(sessionKey);
}

/**
 * Watch the session's log from where it ends now. A log that isn't on disk
 * yet is looked for until it is, and then read from its start: the session
 * Claude Code's /clear moves to has no log until its first record, and a
 * background task that outlived the /clear reports in that one.
 */
function startWatching(state: MonitorState): void {
  const filePath = sessionJsonlPath(state.cwd, state.claudeSessionId);
  try {
    state.jsonlPosition = fs.statSync(filePath).size;
  } catch {
    state.jsonlPosition = 0;
    state.lookingForLog = setInterval(() => {
      if (!fs.existsSync(filePath)) return;
      stopWatcher(state);
      watchLog(state, filePath);
      handleChange(state);
    }, LOG_LOOK_EVERY_MS);
    state.lookingForLog.unref();
    return;
  }
  watchLog(state, filePath);
}

function watchLog(state: MonitorState, filePath: string): void {
  try {
    state.watcher = fs.watch(filePath, { persistent: false }, () => {
      // fs.watch can fire repeatedly for a single append (rename + change
      // on some platforms). Coalesce so we don't read partial JSON lines.
      if (state.pendingRead) return;
      state.pendingRead = setTimeout(() => {
        state.pendingRead = null;
        handleChange(state);
      }, COALESCE_MS);
    });
  } catch (err) {
    console.error(`[Monitor] failed to watch JSONL for ${state.sessionKey}:`, err);
  }
}

/**
 * Watch the session's log in its new directory: Claude Code's /cd moved it
 * there (session-move.ts). What was appended in between isn't read again.
 */
export function onSessionMoved(sessionKey: string, cwd: string): void {
  const state = states.get(sessionKey);
  if (!state || state.cwd === cwd) return;
  state.cwd = cwd;
  stopWatcher(state);
  startWatching(state);
}

/**
 * Watch the log of the session the chat's claude is in now: Claude Code's own
 * /clear, /resume or /branch moved it there (session-switch.ts). The tasks
 * armed so far stay armed. A background task outlives the switch and reports
 * in the session its claude is in by then.
 */
export function onSessionSwitched(sessionKey: string, claudeSessionId: string): void {
  const state = states.get(sessionKey);
  if (!state || state.claudeSessionId === claudeSessionId) return;
  // What the session it leaves wrote last is still this relay's to read.
  drain(state);
  state.claudeSessionId = claudeSessionId;
  stopWatcher(state);
  startWatching(state);
}

function stopWatcher(state: MonitorState): void {
  if (state.lookingForLog) {
    clearInterval(state.lookingForLog);
    state.lookingForLog = null;
  }
  if (state.watcher) {
    try { state.watcher.close(); } catch { /* already gone */ }
    state.watcher = null;
  }
}

/**
 * Read now whatever the watcher has been told about but not read yet.
 * Cancels the coalesce timer so it doesn't fire later with the position
 * already past the data.
 *
 * `closes` is whether a turn found closed in what's read still ends with the
 * status line. Not when the caller is ending the relay's part itself.
 */
function drain(state: MonitorState, closes = true): void {
  if (state.pendingRead) {
    clearTimeout(state.pendingRead);
    state.pendingRead = null;
  }
  handleChange(state, closes);
}

function handleChange(state: MonitorState, closes = true): void {
  if (state.ours?.over) return;
  const filePath = sessionJsonlPath(state.cwd, state.claudeSessionId);
  let chunk: Buffer;
  try {
    const size = fs.statSync(filePath).size;
    if (size <= state.jsonlPosition) return;
    chunk = Buffer.alloc(size - state.jsonlPosition);
    const fd = fs.openSync(filePath, 'r');
    try { fs.readSync(fd, chunk, 0, chunk.length, state.jsonlPosition); }
    finally { fs.closeSync(fd); }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[Monitor] read failed:', err);
    return;
  }

  // Whole lines only: the last one may still be on its way in.
  for (let start = 0, newline = chunk.indexOf(0x0a); newline !== -1; start = newline + 1, newline = chunk.indexOf(0x0a, start)) {
    state.jsonlPosition += newline + 1 - start;
    handleLine(state, chunk.toString('utf-8', start, newline), closes);
    if (state.ours?.over) return;
  }
}

function handleLine(state: MonitorState, line: string, closes: boolean): void {
  if (!line.trim()) return;
  let rec: unknown;
  try { rec = JSON.parse(line); } catch { return; }
  if (!rec || typeof rec !== 'object') return;
  const typed = rec as JsonlRecord & { origin?: { kind?: string }; attachment?: QueuedCommandAttachment };
  const { ours } = state;

  // Where a turn begins and ends, by the rules the reply to one of ours is read by.
  const record = turnRecordOf(typed);
  const at = Date.parse(typed.timestamp ?? '') || Date.now();
  if (ours && record?.kind === 'prompt') ours.prompted = true;
  if (record?.kind === 'end') {
    if (ours) {
      ours.over = ours.prompted;
      return;
    }
    // Cut short, by someone looking at the chat, it gets no status line.
    const interrupted = typed.type === 'user';
    endSelfTurn(state, interrupted ? 'stopped' : 'done', at);
    state.wakeHeader = undefined;
    void sendReply(state, closes && !interrupted);
    if (interrupted) state.postedInTurn = false;
    return;
  }

  if (typed.type === 'user') {
    // The summary a compaction leaves, filed as a user record too. When
    // claude compacts an idle session by itself ("Compacted while idle")
    // no turn follows, so nothing would ever close one opened here.
    if (typed.isCompactSummary) return;
    if (!ours) state.selfTurn ??= { since: at };
    const notif = parseTaskNotification(typed);
    // Terminal notifications (status set + matching armed entry) always
    // get edit-in-place treatment, even during an active user-turn.
    // A backgrounded task can complete at any moment; without this, a
    // completion that lands mid-turn would leave the armed message stuck
    // on "in progress" forever, since the log is read once.
    if (!notif || handleTerminalNotification(state, notif)) return;
    // Non-terminal event notifications stay gated on it not being our turn:
    // during one the turn pipeline owns the model's response, and the
    // watcher must not race it.
    if (!ours) postMonitorEvent(state.sessionKey, notif);
  } else if (typed.type === 'attachment') {
    // A task that finishes while claude is mid-turn never gets the user
    // record above; its completion only arrives folded into that turn. Left
    // unread, the task stays "running" in the footer and /tasks for the rest
    // of the session. Only the completion is taken from here — the model's
    // reply to it belongs to the turn that absorbed it.
    const notif = parseAbsorbedNotification(typed.attachment);
    if (notif) handleTerminalNotification(state, notif);
  } else if (typed.type === 'queue-operation') {
    retireAgentsTask(state, typed.content);
  } else if (typed.type === 'assistant') {
    // Assistant text during an active turn belongs to the turn pipeline.
    if (ours) return;
    if (state.selfTurn) state.selfTurn.failed = typed.isApiErrorMessage;
    // A request that failed says so in the reply's place, and there's nobody
    // else to pass that on.
    const text = typed.isApiErrorMessage ? extractText(typed.message?.content)
      : record?.kind === 'text' ? record.text
        : '';
    if (text) {
      if (state.wakeHeader) state.reply.push(state.wakeHeader);
      state.wakeHeader = undefined;
      state.reply.push(text);
    }
  } else if (typed.type === 'system' && typed.subtype === 'scheduled_task_fire') {
    // A wake-up fired (ScheduleWakeup, the self-paced /loop): the turn it
    // starts follows as a user record. Claude Code heads it with this line.
    if (!ours && typeof typed.content === 'string' && typed.content.trim()) {
      state.wakeHeader = `⏰ _${typed.content.trim().replace(/[_*`\[\]]/g, '')}_`;
    }
  }
}

/**
 * Send what claude has written in a turn it started itself, the way the turn
 * pipeline sends a reply: whole, split across messages only where Telegram
 * needs it, with an Instant View link when it runs long. Joined as
 * readLastAssistantTurnText joins a turn's text records.
 *
 * `turnClosed` is for the send that follows claude closing the turn. A turn
 * that put anything in the chat then ends as one of ours does, with the status
 * line under it. A send for any other reason gets none: the turn is still
 * going, or was cut short, or a turn of ours is taking over and will end with
 * its own.
 *
 * Resolves once all of it is in the chat, so a tool can post below it.
 */
function sendReply(state: MonitorState, turnClosed = false): Promise<void> {
  const text = state.reply.join('\n\n');
  state.reply = [];
  if (text) state.postedInTurn = true;
  const closes = turnClosed && state.postedInTurn;
  if (turnClosed) state.postedInTurn = false;
  if (!text && !closes) return state.replySent;
  // What the card shows happened before this. Sealed, the card stays above
  // it, and whatever happens next starts a fresh card below.
  sealCard(state.sessionKey);
  send(state, { text, closes, done: {} });
  return state.replySent;
}

/** Put a reply in the outbox, to go once those ahead of it are in the chat. */
function send(state: MonitorState, reply: OutgoingReply): void {
  state.outbox.push(reply);
  state.replySent = state.replySent.then(() => deliver(state, reply));
}

async function deliver(state: MonitorState, reply: OutgoingReply): Promise<void> {
  const { sessionKey, outbox } = state;
  const post = async (): Promise<void> => {
    const journal = journalIn(reply.done, () => { keep(state); });
    if (reply.text) await postReply(sessionKey, reply.text, scoped(journal, 'reply'));
    if (reply.closes) await postStatusLine(sessionKey, journal);
  };
  // With no next bot to go on with it, it is finished even when this one is stopping.
  await (keep(state) ? post() : finish(post));
  outbox.splice(outbox.indexOf(reply), 1);
  keep(state);
}

async function postReply(sessionKey: string, text: string, journal: Journal): Promise<void> {
  if (!botRef) return;
  const ctx = buildSyntheticCtx({ api: botRef.api, sessionKey, syntheticText: '' });
  try {
    // Imported lazily, as mcp-bridge does: this module is loaded from
    // pty-provider at module scope, where every eager edge is a chance to
    // close a cycle back through it.
    const { messageSender } = await import('../telegram/message-sender.js');
    const lastMessageId = await messageSender.sendMessage(ctx, text, journal);
    // A reply like any other, so it branches like any other: the button goes
    // under its last message, as the turn pipeline puts it under a reply of
    // TeleCoder's.
    await journal.step('branch', () => messageSender.attachBranchButton(ctx, sessionKey, lastMessageId));
  } catch (err) {
    console.error('[Monitor] reply send failed:', err instanceof Error ? err.message : err);
  }
}

/** Close a turn claude started itself the way the turn pipeline closes one of ours. */
async function postStatusLine(sessionKey: string, journal: Journal): Promise<void> {
  if (!botRef) return;
  const ctx = buildSyntheticCtx({ api: botRef.api, sessionKey, syntheticText: '' });
  try {
    // Lazy like the import above, and with more reason: the handler layer
    // imports the provider that loads this module.
    const { closeSelfStartedTurn } = await import('../bot/handlers/message/turn-notify.js');
    await journal.step('closed', () => closeSelfStartedTurn(ctx, sessionKey));
  } catch (err) {
    console.error('[Monitor] status line send failed:', err instanceof Error ? err.message : err);
  }
}

/**
 * Relay claude's PushNotification tool to Telegram. The native tool fires
 * an OS-level notification on the bot host (no real user is sitting there)
 * so the only useful surface is Telegram. Called from PreToolUse and treated
 * independently of the JSONL watcher — push notifications are single-shot
 * and don't need turn-end pairing.
 */
export function relayPushNotification(sessionKey: string, message: string): void {
  if (!botRef) return;
  const trimmed = message.trim();
  if (!trimmed) return;
  const { chatId, threadId } = parseSessionKey(sessionKey);
  const threadOpts = threadId !== undefined ? { message_thread_id: threadId } : {};
  const preview = trimmed.length > 500 ? trimmed.slice(0, 497) + '...' : trimmed;
  sendFormatted(chatId, threadOpts, `🔔 ${preview}`, 'push').catch(() => {});
}

/**
 * Called when a task-notification's status indicates the task is done.
 * Retires the task from the card's running list and records how it ended.
 *
 * Whether that gets the user's attention is the card's call: a failure is
 * urgent enough to re-post immediately, a task that ran past the notification
 * threshold is worth a ping if the card has been sitting a while, and a quick
 * success just folds into the card silently.
 *
 * Returns true when the notification was consumed as a completion; the caller
 * then skips the monitor-event path so we don't double-report.
 */
function handleTerminalNotification(
  state: MonitorState,
  notif: TaskNotification,
): boolean {
  if (!notif.status) return false;
  const toolUseId = armedToolUseId(state, notif);
  const armed = toolUseId ? state.armedTasks.get(toolUseId) : undefined;
  if (!toolUseId || !armed) return false;

  const elapsedMs = Date.now() - armed.startedAt;
  const isError = notif.status === 'failed' || notif.status === 'killed';
  const longRunning = elapsedMs >= config.NOTIFICATION_THRESHOLD_SECONDS * 1000;

  retireTask(state, toolUseId, armed, notif.status, { notify: isError || longRunning, urgent: isError });
  // A subagent that was stopped took its own tasks with it.
  if (armed.kind === 'subagent' && notif.status === 'killed') onSubagentGone(state.sessionKey, notif.taskId);
  return true;
}

/**
 * Retire a subagent's own background task, from claude's record of queueing
 * the notice. The notice goes to the subagent and lands in its log, so this
 * record is all the session's log has of it: unread, the task stayed "running"
 * for good (2026-12-25, commands four subagents had run).
 *
 * Only for a subagent's task. One of the chat's own claude is queued the same
 * way, and is retired when the notice reaches a turn. Without a ping: what the
 * command came to is the subagent's to deal with, and its report's to tell.
 */
function retireAgentsTask(state: MonitorState, content: unknown): void {
  if (typeof content !== 'string') return;
  const notif = parseTaskNotification({ message: { content } });
  if (!notif?.status) return;
  const toolUseId = armedToolUseId(state, notif);
  const armed = toolUseId ? state.armedTasks.get(toolUseId) : undefined;
  if (!toolUseId || armed?.agentId === undefined) return;
  retireTask(state, toolUseId, armed, notif.status);
}

/**
 * The armed task a notification is about: by its tool_use_id, or, for a
 * notice that has none (a Monitor's expiry), by claude's own task id. Missed,
 * the task stays "running" for good, and with it the footer's count, the idle
 * reaper's reason to keep the claude, and /botrebuild idle's wait.
 */
function armedToolUseId(state: MonitorState, notif: TaskNotification): string | undefined {
  if (notif.toolUseId) return state.armedTasks.has(notif.toolUseId) ? notif.toolUseId : undefined;
  if (!notif.taskId) return undefined;
  return [...state.armedTasks].find(([, armed]) => armed.claudeTaskId === notif.taskId)?.[0];
}

function stripSummaryPrefix(summary: string): string {
  // Claude code formats summaries as `Monitor event: "<desc>"` — strip the
  // boilerplate so the header isn't redundant with the "📡 Monitor" prefix.
  return summary.replace(/^Monitor event:\s*/i, '').replace(/^"(.*)"$/, '$1').trim();
}

/**
 * Put a monitor firing on the card as it lands. What claude says about it is
 * its turn's reply, sent when the turn closes.
 */
function postMonitorEvent(sessionKey: string, notif: TaskNotification): void {
  const summary = notif.summary ? stripSummaryPrefix(notif.summary) : '';
  // The footer under a running turn's status line shows it too, beside
  // the task it came from.
  taskTracker.noteUpdate(sessionKey, notif.toolUseId, summary || notif.event.split('\n')[0]);
  // A monitor firing is the whole reason the user armed it, so it always
  // wants the user's attention — the card decides whether that means a fresh
  // message or a silent edit onto one it posted moments ago.
  noteMonitorEvent(
    sessionKey,
    summary,
    notif.event,
    { notify: true },
  );
}
