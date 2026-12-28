import { Context, InputFile, GrammyError } from 'grammy';
import { config } from '../config.js';
import { formatMarkdown, markdownToEntities, splitEntityMessage, MAX_MESSAGE_LENGTH } from './markdown.js';
import { editFormatted, isMessageGone, replyFormatted } from './send.js';
import { blockedUntil, liveGap } from './live-pace.js';
import { notInFeed } from './chat-feed.js';
import { hold, inThreadOf, isRefusedForNow, sendOrHold } from './outbox.js';
import {
  getSpinnerFrame,
  getThinkingVerb,
  getToolIcon,
  getToolAction,
  renderStatusLine,
  renderBackgroundFooter,
  extractToolDetail,
  formatBashCommandBlock,
  elideToolOutput,
  stripAnsi,
  TOOL_ICONS,
} from './terminal-renderer.js';
import { taskTracker } from './task-tracker.js';
import { taskListDisplay } from './task-list.js';
import { EntityText, clip, plain, type EntityMessage } from './entities.js';
import type { ToolResultEvent, EditDiffEvent } from '../providers/types.js';
import { getSessionKeyFromCtx, parseSessionKey } from '../utils/session-key.js';
import { resolveVerbosityFlags } from '../utils/verbosity.js';
import { actionLogger, type StatusSource } from './action-logger.js';
import { sessionManager } from '../claude/session-manager.js';
import { sessionJsonlPath } from '../claude/session-jsonl.js';
import { messageOffsets, countJsonlLines } from '../claude/message-offsets.js';
import { storeSuggestion } from '../claude/pending-suggestions.js';
import {
  SUGGESTION_CARD_BUTTON,
  buildSuggestionCardText,
  flattenSuggestion,
  formatSuggestionLabel,
  suggestionFitsOnButton,
} from './prompt-suggestion.js';
import { hasPendingQuestionForSession } from '../claude/ask-user.js';
import { memoryJournal, scoped, uninterrupted, type Journal } from '../claude/journal.js';
import { TurnCutOffError } from '../claude/turn-cut-off.js';
import { PREMIUM_MODEL_ICON } from '../claude/model-catalog.js';
import { getPremiumModel } from '../providers/provider-router.js';
import * as fs from 'fs';
import * as path from 'path';
import { isClaudeAuthError } from '../claude/claude-auth.js';

export const BRANCH_KEYBOARD = { inline_keyboard: [[{ text: '🌱 Branch', callback_data: 'branch:pick' }]] };

/**
 * The buttons on the banner where a chat switched conversations: branch that
 * point again, or open the tree of branches it belongs to.
 */
export const BRANCH_MARKER_KEYBOARD = {
  inline_keyboard: [[
    { text: '🌱 Branch', callback_data: 'branch:pick' },
    { text: '🌳 Tree', callback_data: 'tree:show' },
  ]],
};

/**
 * Status-bubble text shown while an ask_user question is waiting on a tap.
 * Replaces the spinner: nothing else stops the bubble animating "Thinking…"
 * at a turn that is actually parked on the user.
 */
const AWAITING_ANSWER_LINE = '⏸️ Waiting for your answer — see the question below ↓';

/**
 * The status line's offer to move the running command to the background, for
 * as long as Claude Code's own screen makes it: "(ctrl+b to run in
 * background)" there, the command that presses that key here. A command in a
 * message is one tap to send.
 */
export const BACKGROUND_HINT_LINE = '  ⎿ /ctrlb to run in background';

/**
 * Status-bubble text once the action log has taken the live status line over.
 * The log is posted below the bubble and is usually tall enough to push it off
 * screen, so the status line moves to the bottom of the log, where the user is
 * looking.
 */
const LOG_POINTER_LINE = '⏳ Working — live log below ↓';

/**
 * How long after an answer the turn's live message waits before it moves under
 * it, so the bot's own "✅ You answered" lands above the live message rather
 * than under it.
 */
const ANSWER_SETTLE_MS = 1500;

/**
 * What the live message from before a question reads once the turn has moved
 * on under the answer, should it be impossible to delete.
 */
const MOVED_POINTER_LINE = '↓ The turn carries on below';

/**
 * Cap on a tool's detail in the status line under the action log. Verbose mode
 * shows paths and patterns whole, and the line shares its message with up to
 * ten actions.
 */
const LOG_STATUS_DETAIL_CHARS = 200;

/** A suggestion registered for this turn, and how it is to be offered. */
interface PlannedSuggestion {
  id: string;
  /** Flattened text — what is shown, and what a tap sends. */
  text: string;
  /** True when the text fits on its own button under the response. */
  onButton: boolean;
}

/**
 * Register a suggestion in the pending-suggestions store and decide how it
 * reaches the user: on a button when it fits there whole, otherwise on a card
 * of its own. Returns null when there is no suggestion for this turn (the
 * caller still gets its branch button).
 */
function planSuggestion(
  sessionKey: string,
  suggestion: string | undefined,
): PlannedSuggestion | null {
  const text = flattenSuggestion(suggestion ?? '');
  if (!text) return null;
  const onButton = suggestionFitsOnButton(text);
  const id = storeSuggestion(sessionKey, text, onButton ? 'button' : 'card');
  return { id, text, onButton };
}

export interface ToolOperation {
  name: string;
  detail?: string;
  /**
   * Multi-line command body rendered beneath the status header while the tool
   * runs (Bash only). Shown in a separate block so the header — and its live
   * timer — stay on one clean line.
   */
  commandBlock?: string;
}

/**
 * What the turn's journal has of its live message (claude/journal.ts), for the
 * next bot to go on with it. The text in it isn't here: the provider reads that
 * from the session log again.
 */
interface KeptLive {
  messageId: number;
  overflowIds: number[];
  posts: number;
  lastPostId: number | null;
  operation: ToolOperation | null;
  operationStartTime: number;
  /** It was about to move under an answer. */
  moves?: boolean;
}

interface StreamState {
  /** The turn's own, with the live message in it as a {@link KeptLive}. */
  journal: Journal;
  chatId: number;
  threadId?: number;
  sessionKey: string;
  messageId: number;
  /** The reply as written so far: every text block of the turn, in markdown. */
  content: string;
  /** When `content` last changed: the status line says "Writing" for a while after. */
  contentChangedAt: number;
  /** `content` as the live messages last showed it. */
  shownContent: string;
  /**
   * What each live message last showed, the bubble first, as a key of its text
   * and entities: an edit that would change nothing is skipped.
   */
  shown: string[];
  /** Messages the live reply overflowed into below the bubble, in order. */
  overflowIds: number[];
  /**
   * How many messages were posted under the bubble during the turn: the task
   * list's card, a background task that reported back, a question. With any, the
   * final answer goes out as a new message below them, and the bubble points down
   * at it, so that the answer isn't buried above them. It then notifies by itself
   * too, which makes the "✅ Done" ping redundant.
   */
  posts: number;
  /**
   * The last message this sender posted under the bubble during the turn —
   * prose flushed ahead of a question, mostly. A turn that writes nothing
   * after that puts its branch button here, not on the bubble above it.
   */
  lastPostId: number | null;
  /** A refresh held back by the edit throttle, due when the throttle allows. */
  flushTimer: NodeJS.Timeout | null;
  /** The move under an answer, waiting for the bot's confirmation of it to land first. */
  moveTimer: NodeJS.Timeout | null;
  /** The live message is being posted again further down: live edits wait until it is there. */
  moving: boolean;
  /**
   * Live edits sent and not yet answered. One can outlast the turn: autoRetry
   * holds an edit Telegram rate-limited for up to a minute, then sends it
   * again. finishStreaming and cancelStreaming wait for these before their own
   * edit, so a late "Writing…" can't land on top of the final text.
   */
  liveEdits: Set<Promise<boolean>>;
  /** Set once finish or cancel has begun; no live edit starts after it. */
  ended: boolean;
  /** Usual gap between edits that show new text; see {@link liveGap}. */
  streamIntervalMs: number;
  lastUpdate: number;
  // The live status line
  spinnerIndex: number;
  spinnerInterval: NodeJS.Timeout | null;
  currentOperation: ToolOperation | null;
  operationStartTime: number;
  rateLimitedUntil: number;
  lastRateLimitDurationMs: number;
  // Claude Code's live spinner tip, mirrored under the status line.
  // Null when no tip is currently on screen.
  tip: string | null;
  // Claude Code offers to move the running command to the background; the
  // status line offers /ctrlb for as long as it does.
  backgroundHint: boolean;
  // Action logging for verbose mode
  actionLogEnabled: boolean;
  // What the turn was sent, drawn at the bottom of the action log.
  prompt: string;
  // The premium model the turn runs on, badged on the status line; see premiumBadge.
  premiumModel?: string;
}

const MIN_EDIT_INTERVAL_MS = 10000; // Minimum time between status-only edits (~5 edits/min safe zone)

/**
 * Minimum time between edits that show more of the reply. Telegram allows a
 * bot about one message a second in a private chat and twenty a minute in a
 * group, edits included, and the status line and action log draw on the same
 * allowance. These are the usual gaps; live-pace.ts makes them longer in a busy chat.
 */
const STREAM_EDIT_INTERVAL_MS = 1500;
const GROUP_STREAM_EDIT_INTERVAL_MS = 3500;

/** Longer than this a timer goes off at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A turn that runs without a live message, because Telegram took none. */
interface UnseenTurn {
  journal: Journal;
  timer: NodeJS.Timeout | null;
  /** The live message on its way after all. */
  showing: Promise<void>;
}

/** How long after new text the status line keeps saying "Writing". */
const WRITING_WINDOW_MS = 4000;

/** On the status line while the reply is being written: the text above it isn't final yet. */
const STREAMING_INDICATOR = '✍️ Writing…';

/**
 * Tacked onto the status line's first line while a premium model is on, so a
 * fable picked for one task doesn't go on quietly spending the plan's limits
 * on the next ten.
 */
function premiumBadge(model: string | undefined): string {
  return model ? ` · ${PREMIUM_MODEL_ICON} ${model}` : '';
}

// `mcp__telecoder-tools__telecoder_send_file` → `telecoder_send_file`
function stripMcpServerPrefix(toolName: string): string {
  if (!toolName.startsWith('mcp__')) return toolName;
  const lastSep = toolName.lastIndexOf('__');
  return lastSep > 0 ? toolName.slice(lastSep + 2) : toolName;
}

/**
 * Trim long absolute paths so a diff header reads `src/foo.ts` rather than
 * `/home/rik/dev/telecoder/src/foo.ts`. Falls back to the full path if no
 * prefix matches.
 */
function stripWorkingDir(filePath: string): string {
  const cwd = process.cwd();
  if (filePath.startsWith(cwd + '/')) return filePath.slice(cwd.length + 1);
  const home = process.env.HOME;
  if (home && filePath.startsWith(home + '/')) return '~/' + filePath.slice(home.length + 1);
  return filePath;
}

/** Everything one refresh of the live status bubble shows. */
export interface StatusBubbleView {
  /** An ask_user question is waiting on a tap. */
  awaitingAnswer: boolean;
  /** The tool running now, or null while Claude is thinking. */
  operation: ToolOperation | null;
  spinnerIndex: number;
  /** How long `operation` has been running. */
  elapsedMs: number;
  /** The Telegram rate-limit pause the last edit ran into, if any. */
  pausedMs?: number;
  /** Claude Code's live spinner tip; null when none is on screen. */
  tip: string | null;
  /** Claude Code offers to move what is running to the background. */
  backgroundHint?: boolean;
  /** Background-task footer; null when nothing runs in the background. */
  footer: EntityMessage | null;
  /** The reply has grown in the last few seconds: say "Writing", not "Thinking". */
  writing?: boolean;
  /** The premium model the turn runs on, if any. */
  premiumModel?: string;
}

/**
 * Lay out the live status bubble.
 *
 * A running Bash command goes in a `bash` code block, the way the permission
 * prompt shows one: monospace keeps a long one-liner's pipes and `$(...)`
 * legible, and the block's copy button hands back the bare command.
 *
 * Entities rather than MarkdownV2: the command is the model's own text, and an
 * underscore or backtick in it would break the parse and fail the edit.
 *
 * Exported for tests.
 */
export function renderStatusBubble(view: StatusBubbleView): EntityMessage {
  const b = new EntityText();
  const { operation } = view;

  if (view.awaitingAnswer) {
    // A pending ask_user question outranks the tool/thinking status: the turn
    // is blocked on a button tap, and a spinner here reads as work still in
    // progress, which is exactly the cue that makes a question easy to miss.
    b.add(AWAITING_ANSWER_LINE);
  } else if (operation) {
    b.add(renderStatusLine(
      view.spinnerIndex,
      getToolIcon(operation.name),
      getToolAction(operation.name),
      operation.detail?.trim(),
      view.elapsedMs,
      view.pausedMs,
    ) + premiumBadge(view.premiumModel));
    // Bash commands render their (possibly multi-line) command in a separate
    // block below the header so the timer stays on a clean single line.
    if (operation.commandBlock) b.newline().pre(operation.commandBlock, 'bash');
  } else if (view.writing) {
    b.add(`${getSpinnerFrame(view.spinnerIndex)} ${STREAMING_INDICATOR}${premiumBadge(view.premiumModel)}`);
  } else {
    b.add(`${getSpinnerFrame(view.spinnerIndex)} ${TOOL_ICONS.thinking} ${getThinkingVerb()}...${premiumBadge(view.premiumModel)}`);
  }

  // What can be done about a command that is taking long comes before a tip
  // about something else. Not while a question is pending: the turn is
  // waiting on the answer, not on the command.
  if (view.backgroundHint && !view.awaitingAnswer) b.newline().add(BACKGROUND_HINT_LINE);

  // Mirror Claude Code's live spinner tip under the status line, as the TUI
  // shows it. Suppressed while a question is pending — the tip is whatever was
  // on screen when the model blocked, and it dilutes the one line that matters.
  if (view.tip && !view.awaitingAnswer) b.newline().add(`  ⎿ 💡 ${view.tip}`);

  if (view.footer) b.newline(2).append(view.footer);

  return b.build();
}

/** A message's text and formatting as one comparable string. */
function messageKey(message: EntityMessage): string {
  return `${message.text}\u0000${JSON.stringify(message.entities)}`;
}

export class MessageSender {
  private streamStates: Map<string, StreamState> = new Map();
  private unseen = new Map<string, UnseenTurn>();

  constructor() {
    // A task-list card is posted by a timer as often as by a tool call, so it
    // is counted where it is posted rather than where it was asked for.
    taskListDisplay.onPost((sessionKey) => this.noteInterveningPost(sessionKey));
  }

  /** Something was posted under the turn's live message: its final answer then goes out as a new message, below that. */
  noteInterveningPost(sessionKey: string | undefined): void {
    const state = sessionKey ? this.streamStates.get(sessionKey) : undefined;
    if (!state) return;
    state.posts += 1;
    this.keepLive(state);
  }

  /** Note how things stand with the live message, for the next bot. */
  private keepLive(state: StreamState, moves = state.moveTimer !== null): void {
    const { messageId, overflowIds, posts, lastPostId, currentOperation: operation, operationStartTime } = state;
    state.journal.set('live', {
      messageId, overflowIds: [...overflowIds], posts, lastPostId, operation, operationStartTime, ...(moves ? { moves } : {}),
    } satisfies KeptLive);
  }

  /**
   * Send markdown — the model's own text, usually — as however many messages
   * it takes, with an Instant View link under the last when the reply is long
   * enough to be worth a page. The text always goes out in full: the page is a
   * second way to read it, not a replacement for it.
   *
   * Returns the message_id of the last Telegram message posted, or null if
   * nothing was sent (every attempt failed). Callers that want to attach the
   * /branch button use this to know which message to anchor onto.
   *
   * With a `journal`, the messages it already sent aren't sent again after a
   * restart.
   */
  async sendMessage(ctx: Context, text: string, journal: Journal = memoryJournal()): Promise<number | null> {
    let lastMessageId: number | null = null;
    for (const [i, part] of formatMarkdown(text, config.MAX_MESSAGE_LENGTH).entries()) {
      lastMessageId = await journal.step(`part/${i}`, () => notInFeed(() => this.sendPart(ctx, part))) ?? lastMessageId;
    }
    // Posted during a turn, this is the lowest message of the turn so far:
    // finishStreaming anchors the branch button here when nothing follows it.
    const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
    const state = sessionKey ? this.streamStates.get(sessionKey) : undefined;
    if (state && lastMessageId !== null) {
      state.lastPostId = lastMessageId;
      this.keepLive(state);
    }
    return lastMessageId;
  }

  /** Post one message of a longer text; its id, or null when it couldn't be sent, or waits until Telegram takes it (outbox.ts). */
  private async sendPart(ctx: Context, part: EntityMessage): Promise<number | null> {
    const chatId = ctx.chat?.id;
    try {
      if (chatId === undefined) return (await replyFormatted(ctx, part)).message_id;
      return await sendOrHold(ctx.api, { ...inThreadOf(ctx), chat_id: chatId, text: part.text, entities: part.entities }, () => replyFormatted(ctx, part));
    } catch (error) {
      console.error('[Send] Failed to send part:', error instanceof Error ? error.message : error);
      try {
        return (await ctx.reply('⚠️ Message formatting error')).message_id;
      } catch {
        return null;
      }
    }
  }

  /**
   * Attach a "🌱 Branch" button to a past assistant message and record the
   * JSONL truncation point that corresponds to it. Idempotent: calling this
   * twice on the same message just re-records the offset (Telegram returns
   * "message is not modified" on the second edit, which we swallow).
   *
   * Safe to call when there's no active claudeSessionId or JSONL yet — we
   * silently skip in that case so the assistant turn isn't blocked by a
   * branch-tracking edge case.
   */
  async attachBranchButton(
    ctx: Context,
    sessionKey: string,
    messageId: number | null | undefined,
    suggestion: PlannedSuggestion | null = null,
  ): Promise<void> {
    if (!messageId) return;
    const session = sessionManager.getSession(sessionKey);
    if (!session?.claudeSessionId) return;

    const jsonlPath = sessionJsonlPath(session.workingDirectory, session.claudeSessionId);
    const lineCount = countJsonlLines(jsonlPath);
    if (lineCount === 0) return;

    messageOffsets.record(sessionKey, messageId, {
      claudeSessionId: session.claudeSessionId,
      projectPath: session.workingDirectory,
      lineCount,
      conversationId: session.conversationId,
    });

    // A suggestion short enough to read on a button goes on a row above the
    // branch button, so it is the primary call-to-action and branch stays as the
    // secondary affordance. A longer one is not put here at all — it would
    // arrive clipped — and {@link sendSuggestionCard} gives it its own
    // message instead.
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    if (suggestion?.onButton) {
      rows.push([{
        text: formatSuggestionLabel(suggestion.text),
        callback_data: `sgt:${suggestion.id}`,
      }]);
    }
    rows.push([{ text: '🌱 Branch', callback_data: 'branch:pick' }]);
    const replyMarkup = rows.length === 1 ? BRANCH_KEYBOARD : { inline_keyboard: rows };

    try {
      await ctx.api.editMessageReplyMarkup(
        ctx.chat!.id,
        messageId,
        { reply_markup: replyMarkup },
      );
    } catch (err) {
      // "message is not modified" or "message to edit not found" — non-fatal.
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      if (!msg.includes('not modified') && !msg.includes('not found') && !msg.includes('message_id_invalid')) {
        console.debug('[Branch] attachBranchButton edit failed:', err instanceof Error ? err.message : err);
      }
    }
  }

  /**
   * Post a suggestion that is too wide for a button as its own message: the
   * full prompt in the body, a fixed short label on the button below it.
   *
   * Sent silently — the response it follows has already raised a notification,
   * and a second ping for an optional suggestion is not worth a buzz. No-ops
   * for a suggestion that rode on its button, and for a turn that had none.
   */
  async sendSuggestionCard(ctx: Context, suggestion: PlannedSuggestion | null): Promise<void> {
    if (!suggestion || suggestion.onButton) return;

    const reply_markup = {
      inline_keyboard: [[{ text: SUGGESTION_CARD_BUTTON, callback_data: `sgt:${suggestion.id}` }]],
    };
    try {
      await notInFeed(() => replyFormatted(ctx, buildSuggestionCardText(suggestion.text), {
        reply_markup,
        disable_notification: true,
      }));
    } catch (err) {
      // The answer itself already landed; a missing suggestion is cosmetic.
      console.debug('[Suggestion] card send failed:', err instanceof Error ? err.message : err);
    }
  }

  /**
   * Send a file as a document attachment
   */
  async sendDocument(ctx: Context, filePath: string, caption?: string): Promise<boolean> {
    try {
      if (!fs.existsSync(filePath)) {
        console.error('[Document] File not found:', filePath);
        return false;
      }

      const fileName = path.basename(filePath);
      const fileBuffer = fs.readFileSync(filePath);
      const inputFile = new InputFile(fileBuffer, fileName);

      await ctx.replyWithDocument(inputFile, { caption });

      return true;
    } catch (error) {
      console.error('[Document] Failed to send:', error);
      return false;
    }
  }

  /** Whether a turn has a live message in the chat, going by its journal. */
  hasLive(journal: Journal): boolean {
    return journal.get('live') !== undefined;
  }

  /** Whether a turn's answer is in the chat, going by its journal. */
  hasAnswer(journal: Journal): boolean {
    return scoped(journal, 'answer').get('placed') !== undefined;
  }

  /**
   * Post the turn's live message, which follows the turn until it's over: what
   * Claude is doing, and the reply as it is written. After a restart, `journal`
   * has the one the bot before this posted, and that one goes on.
   */
  async startStreaming(ctx: Context, prompt: string, journal: Journal = memoryJournal()): Promise<void> {
    const keyInfo = getSessionKeyFromCtx(ctx);
    if (!keyInfo) return;
    const { chatId, threadId, sessionKey } = keyInfo;

    const verbosityFlags = resolveVerbosityFlags(chatId);
    const actionLogEnabled = verbosityFlags.useActionLog && (verbosityFlags.showToolResults || verbosityFlags.showDiffs);

    const premiumModel = getPremiumModel(sessionKey);
    const initialText = `${getSpinnerFrame(0)} ${TOOL_ICONS.thinking} ${getThinkingVerb()}...${premiumBadge(premiumModel)}`;
    // No "typing…": the turn has a live status line — in the bubble, then at
    // the bottom of the action log — and Telegram Desktop draws the typing
    // animation on the CPU for as long as it is up, which renewed every few
    // seconds is the whole turn.
    const now = Date.now();
    const kept = journal.get<KeptLive>('live') ?? await uninterrupted(async () => {
      const posted: KeptLive = {
        messageId: (await notInFeed(() => ctx.reply(initialText))).message_id,
        overflowIds: [],
        posts: 0,
        lastPostId: null,
        operation: null,
        operationStartTime: now,
      };
      journal.set('live', posted);
      return posted;
    }).catch((error: unknown) => {
      if (!isRefusedForNow(error)) throw error;
      this.goUnseen(ctx, sessionKey, prompt, journal, error.parameters.retry_after ?? 60);
      return undefined;
    });
    if (!kept) return;
    const live = kept;

    const state: StreamState = {
      journal,
      chatId,
      threadId,
      sessionKey,
      messageId: live.messageId,
      content: '',
      contentChangedAt: 0,
      shownContent: '',
      shown: [],
      overflowIds: [...live.overflowIds],
      posts: live.posts,
      lastPostId: live.lastPostId,
      flushTimer: null,
      moveTimer: null,
      moving: false,
      liveEdits: new Set(),
      ended: false,
      streamIntervalMs: ctx.chat?.type === 'private' ? STREAM_EDIT_INTERVAL_MS : GROUP_STREAM_EDIT_INTERVAL_MS,
      lastUpdate: now,
      spinnerIndex: 0,
      spinnerInterval: null,
      currentOperation: live.operation,
      operationStartTime: live.operationStartTime,
      rateLimitedUntil: 0,
      lastRateLimitDurationMs: 0,
      tip: null,
      backgroundHint: false,
      actionLogEnabled,
      prompt,
      premiumModel,
    };

    // Register before anything else can throw. The typing indicator and the
    // thinking bubble are already live at this point, and the only handle on
    // them is `state` — if we bail out before registering, finish/cancel can't
    // find the stream and the "typing…" interval ticks forever.
    this.streamStates.set(sessionKey, state);
    // The task list's next change posts a fresh card, under this turn's prompt.
    taskListDisplay.startTurn(sessionKey, journal);

    // Initialize action logging if enabled. Cosmetic, so a failure here
    // degrades to a turn without an action log rather than no turn at all.
    if (actionLogEnabled) {
      try {
        await actionLogger.initialize(ctx, sessionKey, this.logStatusSource(state), state.prompt, journal);
      } catch (error) {
        console.error('[ActionLog] initialize failed, continuing without it:', error);
      }
    }

    this.startSpinnerAnimation(ctx, state);
    if (live.moves) this.scheduleMoveDown(ctx, sessionKey);
  }

  /**
   * Telegram takes no live message now, because the bot sent too much. The turn
   * goes on without one, and gets it once Telegram does, if it's still running.
   */
  private goUnseen(ctx: Context, sessionKey: string, prompt: string, journal: Journal, retryAfter: number): void {
    const until = Math.max(blockedUntil(parseSessionKey(sessionKey).chatId), Date.now() + retryAfter * 1000);
    const wait = until - Date.now();
    console.warn(`[Stream] No live message for ${sessionKey}: Telegram takes nothing for ${Math.ceil(wait / 1000)}s`);
    const unseen: UnseenTurn = { journal, timer: null, showing: Promise.resolve() };
    this.unseen.set(sessionKey, unseen);
    unseen.timer = setTimeout(() => {
      if (this.unseen.get(sessionKey) !== unseen) return;
      unseen.showing = this.startStreaming(ctx, prompt, journal).then(
        () => { if (this.unseen.get(sessionKey) === unseen) this.unseen.delete(sessionKey); },
        (error: unknown) => console.error('[Stream] Could not post the live message later on:', error),
      );
    }, Math.min(wait + 1000, MAX_TIMER_MS));
    unseen.timer.unref?.();
  }

  /** The turn that has no live message is over: its journal, or undefined when it has got one after all. */
  private async endUnseen(sessionKey: string): Promise<Journal | undefined> {
    for (let unseen; (unseen = this.unseen.get(sessionKey));) {
      if (unseen.timer) clearTimeout(unseen.timer);
      // It may be on its way to the chat right now, or be refused once more.
      await unseen.showing;
      if (this.unseen.get(sessionKey) !== unseen) continue;
      this.unseen.delete(sessionKey);
      return this.streamStates.has(sessionKey) ? undefined : unseen.journal;
    }
    return undefined;
  }

  /** Periodic refresh so the elapsed timer and spinner update even during long tool runs. */
  private startSpinnerAnimation(ctx: Context, state: StreamState): void {
    if (state.spinnerInterval) clearInterval(state.spinnerInterval);
    state.spinnerInterval = setInterval(() => {
      state.spinnerIndex += 1;
      if (ctx) {
        this.flushLive(ctx, state).catch(() => {});
      }
    }, MIN_EDIT_INTERVAL_MS);
  }

  private stopSpinnerAnimation(state: StreamState): void {
    if (state.spinnerInterval) {
      clearInterval(state.spinnerInterval);
      state.spinnerInterval = null;
    }
    if (state.flushTimer) {
      clearTimeout(state.flushTimer);
      state.flushTimer = null;
    }
    if (state.moveTimer) {
      clearTimeout(state.moveTimer);
      state.moveTimer = null;
      // The turn is over before the move: what the log held back for it goes out now.
      actionLogger.release(state.sessionKey);
    }
  }

  /**
   * Update the current tool operation (terminal UI mode).
   * Event-driven: triggers a status message edit on each tool change.
   */
  updateToolOperation(sessionKey: string, toolName: string, input?: Record<string, unknown>, ctx?: Context): void {
    const state = this.streamStates.get(sessionKey);
    if (!state) return;

    // TaskCreate and TaskUpdate change the task list on disk; its card is
    // redrawn from there once the write has landed.
    if (ctx) {
      taskListDisplay.noteToolStart(ctx.api, sessionKey, toolName, sessionManager.getSession(sessionKey)?.claudeSessionId);
    }

    const { chatId } = parseSessionKey(sessionKey);
    const verbose = resolveVerbosityFlags(chatId).fullToolInputs;
    if (toolName === 'Bash') {
      // Show the full command in a block beneath the header (capped per the
      // verbose flag) instead of just its first line on the `→` row — a leading
      // `cd` otherwise hides the slow work the timer is actually counting.
      const command = typeof input?.command === 'string' ? input.command : undefined;
      state.currentOperation = { name: toolName, commandBlock: formatBashCommandBlock(command, verbose) };
    } else {
      const detail = input ? extractToolDetail(toolName, input, verbose) : undefined;
      state.currentOperation = { name: toolName, detail };
    }
    state.operationStartTime = Date.now();
    state.spinnerIndex += 1;
    this.keepLive(state);

    if (ctx) {
      this.flushLive(ctx, state).catch(() => {});
    }
  }

  /**
   * Clear the current tool operation (terminal UI mode)
   */
  clearToolOperation(sessionKey: string): void {
    taskListDisplay.noteToolEnd(sessionKey);
    const state = this.streamStates.get(sessionKey);
    if (!state?.currentOperation) return;
    state.currentOperation = null;
    this.keepLive(state);
  }

  /**
   * Post the "🔔 Scheduled: …" header that precedes a scheduled-task fire.
   * The scheduled prompt itself is then enqueued through the normal turn
   * pipeline; this header just makes the unprompted message obvious so the
   * user understands why a turn appeared with no input from them.
   */
  async postScheduledFire(ctx: Context, label: string, prompt: string): Promise<void> {
    const preview = prompt.length > 100 ? prompt.substring(0, 97) + '...' : prompt;
    const b = new EntityText().add('🔔 ');
    if (label) b.bold('Scheduled').add(` — ${label}`);
    else b.bold('Scheduled fire');
    b.newline().code(preview);
    try {
      await notInFeed(() => replyFormatted(ctx, b.build()));
    } catch (error) {
      console.error('[Schedule] Failed to post scheduled header:', error instanceof Error ? error.message : error);
    }
    this.noteInterveningPost(getSessionKeyFromCtx(ctx)?.sessionKey);
  }

  /**
   * If action-log mode is on for this chat AND the verbosity tier shows tool
   * output, lazily initialize the logger and hand off to `forward`. Returns
   * true when the action log took the message — callers fall through to the
   * direct-post path when it returns false.
   */
  private async routeToActionLog(
    ctx: Context,
    forward: (sessionKey: string) => Promise<void>,
  ): Promise<boolean> {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return false;
    const flags = resolveVerbosityFlags(chatId);
    if (!flags.useActionLog || !(flags.showToolResults || flags.showDiffs)) return false;
    const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
    if (!sessionKey) return false;
    // Nobody can see what this turn does now, and in messages of their own these would pile up.
    if (this.unseen.has(sessionKey)) return true;
    if (!actionLogger.isActive(sessionKey)) {
      // No log for this session. Only open one if a turn is actually
      // streaming — otherwise this is a straggler arriving after the turn
      // ended and the log was collapsed and cleaned up (5s after finishStream),
      // and initializing here would start a *second*, live-looking action log
      // below the collapsed summary. Stragglers post as their own message
      // instead.
      const stream = this.streamStates.get(sessionKey);
      if (!stream) {
        console.debug(`[ActionLog] Straggler for ${sessionKey} after log cleanup — posting directly instead of opening a new log`);
        return false;
      }
      await actionLogger.initialize(ctx, sessionKey, this.logStatusSource(stream), stream.prompt, stream.journal);
    }
    await forward(sessionKey);
    return true;
  }

  /**
   * Post a truncated preview of a tool's result. In action log mode, adds to
   * the consolidated log; otherwise sends as its own Telegram message.
   * Sent only when the chat's verbosity tier resolves `showToolResults: true`
   * (caller is responsible for the gate). Plain text: tool output is shown as
   * it came. The streaming bubble is pushed below via `noteInterveningPost`.
   */
  async postToolResult(
    ctx: Context,
    event: ToolResultEvent,
    maxLines: number,
    maxChars: number,
  ): Promise<void> {
    if (await this.routeToActionLog(ctx, (sk) => actionLogger.addToolResult(sk, event, maxLines, maxChars))) {
      return;
    }

    // Fall back to original behavior
    const cleaned = stripAnsi(event.content).replace(/\s+$/u, '');
    if (!cleaned && !event.isError) return;

    const icon = event.toolName ? getToolIcon(event.toolName) : '🔹';
    const label = event.toolName ? stripMcpServerPrefix(event.toolName) : 'tool';
    const verb = event.isError ? 'error' : 'result';

    // Tail-biased for errors (failures land at the end), head-biased for
    // success — middle elided either way (see elideToolOutput).
    const body = elideToolOutput(cleaned || '(no output)', maxLines, maxChars, { isError: event.isError });

    const detail = event.toolName && event.input
      ? extractToolDetail(event.toolName, event.input, true)
      : undefined;
    const detailLine = detail
      ? `${event.toolName === 'Bash' ? '$ ' : ''}${detail}\n`
      : '';

    const text = `${icon} ${label} ${verb}\n${detailLine}${body}`;
    try {
      await notInFeed(() => replyFormatted(ctx, text));
      this.noteInterveningPost(getSessionKeyFromCtx(ctx)?.sessionKey);
    } catch (err) {
      console.error('[ToolResult] Failed to post:', err instanceof Error ? err.message : err);
    }
  }

  /**
   * Post a before/after preview for a successful Edit or Write call. In action
   * log mode, adds to the consolidated log; otherwise sends as its own message.
   * Each side is independently capped at `maxLines` and prefixed with `-`/`+`.
   * Write (new file) skips the `-` side. Plain text, shown as it came.
   */
  async postEditDiff(ctx: Context, event: EditDiffEvent, maxLines: number): Promise<void> {
    if (await this.routeToActionLog(ctx, (sk) => actionLogger.addEditDiff(sk, event, maxLines))) {
      return;
    }

    // Fall back to original behavior
    const fileLabel = stripWorkingDir(event.filePath);
    const headerIcon = event.toolName === 'Write' ? '✏️' : '🔧';
    const lines: string[] = [`${headerIcon} ${event.toolName} ${fileLabel}`];

    if (typeof event.oldString === 'string' && event.oldString.length > 0) {
      const oldLines = event.oldString.split('\n');
      const oldShown = oldLines.slice(0, maxLines).map((l) => `- ${l}`);
      if (oldLines.length > maxLines) {
        oldShown.push(`- [+${oldLines.length - maxLines} more lines]`);
      }
      lines.push(...oldShown);
    }

    const newLines = event.newString.split('\n');
    const newShown = newLines.slice(0, maxLines).map((l) => `+ ${l}`);
    if (newLines.length > maxLines) {
      newShown.push(`+ [+${newLines.length - maxLines} more lines]`);
    }
    lines.push(...newShown);

    const text = lines.join('\n');
    try {
      await notInFeed(() => replyFormatted(ctx, text));
      this.noteInterveningPost(getSessionKeyFromCtx(ctx)?.sessionKey);
    } catch (err) {
      console.error('[EditDiff] Failed to post:', err instanceof Error ? err.message : err);
    }
  }

  /** What the status line shows right now. */
  private statusView(state: StreamState): StatusBubbleView {
    return {
      awaitingAnswer: hasPendingQuestionForSession(state.sessionKey),
      operation: state.currentOperation,
      spinnerIndex: state.spinnerIndex,
      elapsedMs: Date.now() - state.operationStartTime,
      pausedMs: state.lastRateLimitDurationMs > 0 ? state.lastRateLimitDurationMs : undefined,
      tip: state.tip,
      backgroundHint: state.backgroundHint,
      footer: renderBackgroundFooter(taskTracker.getTasks(state.sessionKey)),
      writing: Date.now() - state.contentChangedAt < WRITING_WINDOW_MS,
      premiumModel: state.premiumModel,
    };
  }

  /**
   * The status line as the action log draws it at its bottom.
   *
   * It shares a message with up to ten actions, so a long command is clipped
   * as compact mode clips it — verbose mode allows 3,500 characters — and a
   * long detail is cut short. The bubble's rate-limit note is left off: it is
   * about the bubble's own edits, which have stopped.
   */
  private logStatusSource(state: StreamState): StatusSource {
    return () => {
      const view = this.statusView(state);
      const operation = view.operation && {
        ...view.operation,
        detail: view.operation.detail && clip(view.operation.detail, LOG_STATUS_DETAIL_CHARS),
        commandBlock: formatBashCommandBlock(view.operation.commandBlock, false),
      };
      return renderStatusBubble({ ...view, operation, pausedMs: undefined });
    };
  }

  /**
   * The line under the live reply that says it isn't final: the status line,
   * or a pointer down to the action log once that carries the status line.
   */
  private liveFooter(state: StreamState): EntityMessage {
    if (actionLogger.showsStatus(state.sessionKey)) return plain(LOG_POINTER_LINE);
    return renderStatusBubble(this.statusView(state));
  }

  /**
   * The live messages: the reply so far, split where it outgrows one message,
   * with `footer` under the last. The bubble shows the first; the rest
   * overflow into messages of their own below it.
   */
  private liveMessages(state: StreamState, footer: EntityMessage): EntityMessage[] {
    const prose = state.content.trim();
    if (!prose) return [footer];
    const room = MAX_MESSAGE_LENGTH - footer.text.length - 2;
    const parts = splitEntityMessage(markdownToEntities(prose), room, { markers: false });
    if (parts.length === 0) return [footer];
    const last = parts.length - 1;
    return parts.map((part, i) => (i === last ? new EntityText().append(part).newline(2).append(footer).build() : part));
  }

  /**
   * Bring the live messages up to date: the bubble, and any it overflowed
   * into. An edit that only moves the status line waits
   * {@link MIN_EDIT_INTERVAL_MS} since the last; one that shows more of the
   * reply waits the much shorter stream interval, and is scheduled for when
   * that has passed rather than dropped. `immediate` skips the wait, for a
   * change the user has to see now.
   */
  private async flushLive(ctx: Context, state: StreamState, immediate = false): Promise<void> {
    // Verify state is still active
    const currentState = this.streamStates.get(state.sessionKey);
    if (!currentState || currentState !== state || state.ended || state.moving) return;

    // Once the action log is in the chat it carries the status line, which it
    // redraws on its own throttle. The bubble's footer just points down at it.
    if (actionLogger.showsStatus(state.sessionKey)) {
      await actionLogger.refreshStatus(state.sessionKey, immediate);
      // The turn may have ended while the log was drawn, or its live message begun to move.
      if (state.ended || state.moving) return;
    }

    const now = Date.now();
    const newText = state.content !== state.shownContent;
    const interval = liveGap(state.chatId, newText ? state.streamIntervalMs : MIN_EDIT_INTERVAL_MS);
    const blocked = Math.max(state.rateLimitedUntil, blockedUntil(state.chatId));
    const wait = Math.max(blocked - now, immediate ? 0 : state.lastUpdate + interval - now);
    if (wait > 0) {
      // New text is worth coming back for; a status-only change is picked up
      // by the next spinner tick.
      if (newText) this.scheduleFlush(ctx, state, wait);
      return;
    }

    const content = state.content;
    state.lastUpdate = now;
    const edit = this.showLive(ctx, state, this.liveMessages(state, this.liveFooter(state)));
    state.liveEdits.add(edit);
    const shown = await edit.finally(() => state.liveEdits.delete(edit));
    if (state.ended) return;
    if (shown) {
      state.shownContent = content;
      // Successful edit — clear any rate-limit annotation after it's been shown once
      state.lastRateLimitDurationMs = 0;
    } else if (newText && state.rateLimitedUntil > Date.now()) {
      // The reply may have stopped growing, so nothing else would bring the
      // text that was refused back once the backoff is over.
      this.scheduleFlush(ctx, state, state.rateLimitedUntil - Date.now());
    }
  }

  private scheduleFlush(ctx: Context, state: StreamState, wait: number): void {
    if (state.flushTimer) return;
    state.flushTimer = setTimeout(() => {
      state.flushTimer = null;
      this.flushLive(ctx, state).catch(() => {});
    }, wait);
  }

  /**
   * Edit the bubble and its overflow messages to `messages`, posting overflow
   * messages that don't exist yet and deleting ones no longer needed. False if
   * Telegram rate-limited us; the caller's next refresh tries again.
   */
  private async showLive(ctx: Context, state: StreamState, messages: EntityMessage[]): Promise<boolean> {
    try {
      for (let i = 0; i < messages.length; i++) {
        const key = messageKey(messages[i]);
        if (state.shown[i] === key) continue;
        const id = i === 0 ? state.messageId : state.overflowIds[i - 1];
        if (id) {
          await this.editLive(ctx, state.chatId, id, messages[i]);
        } else {
          await uninterrupted(async () => {
            // Silent: the bubble above already raised the turn's notification,
            // and the final reply raises its own.
            const sent = await notInFeed(() => replyFormatted(ctx, messages[i], { disable_notification: true }));
            state.overflowIds[i - 1] = sent.message_id;
            this.keepLive(state);
          });
        }
        state.shown[i] = key;
      }
      await this.dropOverflow(ctx, state, messages.length - 1);
      return true;
    } catch (error) {
      if (error instanceof GrammyError && error.error_code === 429) {
        const retryAfter = error.parameters.retry_after ?? 60;
        state.rateLimitedUntil = Date.now() + retryAfter * 1000;
        state.lastRateLimitDurationMs = retryAfter * 1000;
        console.warn(`[Stream] Rate limited, backing off for ${retryAfter}s (session:${state.sessionKey})`);
        return false;
      }
      // The bubble was deleted, or the turn ended under us: cosmetic either way.
      if (!isMessageGone(error)) console.error('[Stream] Error updating live message:', error);
      return false;
    }
  }

  /**
   * Stop live edits and wait out the ones already sent, so the turn's last
   * edit is the one the bubble keeps. Edits land in the order Telegram gets
   * them, and an edit autoRetry is holding after a 429 gets there late.
   */
  private async endLiveEdits(state: StreamState): Promise<void> {
    state.ended = true;
    await Promise.allSettled([...state.liveEdits]);
  }

  /** Edit one message, treating "message is not modified" as done. */
  private async editLive(ctx: Context, chatId: number, messageId: number, message: EntityMessage): Promise<void> {
    try {
      await editFormatted(ctx.api, chatId, messageId, message);
    } catch (error) {
      if (error instanceof Error && error.message.includes('message is not modified')) return;
      throw error;
    }
  }

  /** Give the live message its last text once Telegram takes it, so that it doesn't look like a turn that runs. */
  private editLater(ctx: Context, state: StreamState, message: EntityMessage, refusal?: GrammyError): void {
    const { text, entities } = message;
    const retryAfter = refusal?.parameters.retry_after ?? Math.ceil((state.rateLimitedUntil - Date.now()) / 1000);
    hold(ctx.api, 'editMessageText', { chat_id: state.chatId, message_id: state.messageId, text, entities }, retryAfter);
  }

  private deleteLater(ctx: Context, chatId: number, messageId: number, refusal: GrammyError): void {
    hold(ctx.api, 'deleteMessage', { chat_id: chatId, message_id: messageId }, refusal.parameters.retry_after);
  }

  /** Delete the overflow messages past the first `keep`. */
  private async dropOverflow(ctx: Context, state: StreamState, keep: number): Promise<void> {
    while (state.overflowIds.length > keep) {
      const id = state.overflowIds.at(-1)!;
      try {
        await ctx.api.deleteMessage(state.chatId, id);
      } catch (error) {
        // Or it is gone already.
        if (isRefusedForNow(error)) this.deleteLater(ctx, state.chatId, id, error);
      }
      state.overflowIds.pop();
      state.shown.length = Math.min(state.shown.length, state.overflowIds.length + 1);
      this.keepLive(state);
    }
  }

  /**
   * The reply so far — the whole of it, every text block of the turn in
   * markdown — shown live in the bubble above the status line, and updated as
   * it grows until {@link finishStreaming} puts the final text in its place.
   */
  updateStream(ctx: Context, content: string): void {
    const keyInfo = getSessionKeyFromCtx(ctx);
    if (!keyInfo) return;

    const state = this.streamStates.get(keyInfo.sessionKey);
    if (!state || content === state.content) return;

    state.content = content;
    state.contentChangedAt = Date.now();
    this.flushLive(ctx, state).catch(() => {});
  }

  /**
   * Mirror Claude Code's live spinner tip under the status line.
   * Pass null to clear it. Attempts an immediate flush so the tip appears
   * promptly; the flush respects the normal edit throttle, and the periodic
   * spinner refresh picks it up otherwise.
   */
  updateTip(ctx: Context, tip: string | null): void {
    const keyInfo = getSessionKeyFromCtx(ctx);
    if (!keyInfo) return;

    const state = this.streamStates.get(keyInfo.sessionKey);
    if (!state || state.tip === tip) return;

    state.tip = tip;
    this.flushLive(ctx, state).catch(() => {});
  }

  /**
   * Show or drop the status line's offer to move the running command to the
   * background, as Claude Code's own screen starts or stops making it.
   */
  updateBackgroundHint(ctx: Context, offered: boolean): void {
    const keyInfo = getSessionKeyFromCtx(ctx);
    if (!keyInfo) return;

    const state = this.streamStates.get(keyInfo.sessionKey);
    if (!state || state.backgroundHint === offered) return;

    state.backgroundHint = offered;
    this.flushLive(ctx, state).catch(() => {});
  }

  /**
   * An ask_user question has just been posted to the chat.
   *
   * Counts it as an intervening post so finishStreaming publishes the final
   * answer as a fresh message at the bottom. Without this the counter stays at
   * 0 and the answer is edited into the status bubble — which sits *above* the
   * question — and a Telegram edit neither notifies nor re-orders, so the
   * question remains the last thing in the chat while the answer lands
   * silently upstream where it is easy to never see.
   *
   * Also repoints the status bubble at the user; see {@link AWAITING_ANSWER_LINE}.
   */
  async noteQuestionPosted(ctx: Context, sessionKey: string): Promise<void> {
    this.noteInterveningPost(sessionKey);
    await this.refreshQuestionStatus(sessionKey, ctx);
  }

  /**
   * Counterpart to {@link noteQuestionPosted}, called once the question is
   * resolved — by a tap or by timing out — so the bubble drops the waiting
   * notice and goes back to reporting progress.
   *
   * What the turn does next shows under the question and the answer: the live
   * message moves there ({@link moveLiveDown}), and the next action opens a new
   * action log below it ({@link ActionLogger.startNewMessage}).
   */
  async noteQuestionAnswered(ctx: Context, sessionKey: string): Promise<void> {
    actionLogger.startNewMessage(sessionKey);
    await this.refreshQuestionStatus(sessionKey, ctx);
    this.scheduleMoveDown(ctx, sessionKey);
  }

  /**
   * Move the live message under the answer once the bot's confirmation of it
   * has had time to land, then let the new action log post below. Not awaited
   * by the caller: the answer is on its way to Claude meanwhile.
   */
  private scheduleMoveDown(ctx: Context, sessionKey: string): void {
    const state = this.streamStates.get(sessionKey);
    if (!state || state.ended) return;
    // One move for a run of answers: each screen of a dialog settles on its own.
    if (state.moveTimer) clearTimeout(state.moveTimer);
    state.moveTimer = setTimeout(() => {
      state.moveTimer = null;
      // Taken now, before the move is one of them.
      const editsUnderWay = [...state.liveEdits];
      const move = uninterrupted(() => this.moveLiveDown(ctx, state, editsUnderWay)).then(
        () => true,
        (error: unknown) => {
          console.error('[Stream] Failed to move the live message under the answer:', error);
          return false;
        },
      );
      // finishStreaming and cancelStreaming wait for it like any live edit,
      // so they write on the message the turn ends up with.
      state.liveEdits.add(move);
      void move.finally(() => {
        state.liveEdits.delete(move);
        actionLogger.release(sessionKey);
        // What the move left out: the rest of a reply too long for one message.
        this.flushLive(ctx, state).catch(() => {});
      });
    }, ANSWER_SETTLE_MS);
    this.keepLive(state);
  }

  /**
   * Post the turn's live message again at the bottom of the chat, and take
   * the one above away.
   *
   * A question doesn't end the turn, and the live message — the reply as it is
   * written, the status line — was posted before the question went up. Once
   * the user answered, the turn carried on up there: thinking, running a
   * command, writing, all above the question and the answer, while the bottom
   * of the chat, where the user had just tapped, showed nothing happening.
   *
   * The old message is deleted rather than left as a pointer. By the time a
   * question is asked the prose before it has gone out as its own message
   * (turn-prose-flush.ts), so all it holds is a status line that is now below.
   *
   * Skipped while another question is up: the message would land under it,
   * pointing down at nothing, and that question's answer moves it anyway.
   */
  private async moveLiveDown(ctx: Context, state: StreamState, editsUnderWay: Promise<boolean>[]): Promise<void> {
    const live = () => this.streamStates.get(state.sessionKey) === state && !state.ended;
    if (!live() || state.moving) return;
    if (hasPendingQuestionForSession(state.sessionKey)) return;

    state.moving = true;
    try {
      // An edit still on its way would land on the old message after its text
      // was copied down, or be marked as shown on the new one.
      await Promise.allSettled(editsUnderWay);
      if (!live()) return;

      const content = state.content;
      const messages = this.liveMessages(state, this.liveFooter(state));
      const first = messages[0];
      // Silent: the user is looking at the chat, having just answered.
      const sent = await notInFeed(() => replyFormatted(ctx, first, { disable_notification: true }));
      const old = [state.messageId, ...state.overflowIds];
      state.messageId = sent.message_id;
      state.overflowIds = [];
      state.shown = [messageKey(first)];
      // A reply that ran into further messages has those posted by the next refresh.
      state.shownContent = messages.length === 1 ? content : '';
      state.lastUpdate = Date.now();
      // The refreshes count from the new message, as they did from the first:
      // left on their old beat, the next one could fall inside the edit
      // throttle and leave what the turn does next unshown for two beats.
      // Not for a turn that ended meanwhile and has stopped them.
      if (state.spinnerInterval) this.startSpinnerAnimation(ctx, state);
      // Nothing is under the live message any more: a final answer can be
      // edited into it again, as in a turn that asked nothing.
      state.posts = 0;
      this.keepLive(state);

      for (const [i, id] of old.entries()) {
        try {
          await ctx.api.deleteMessage(state.chatId, id);
        } catch {
          if (i > 0) continue;
          await editFormatted(ctx.api, state.chatId, id, MOVED_POINTER_LINE).catch(() => {});
        }
      }
    } finally {
      state.moving = false;
    }
  }

  /**
   * Re-render the bubble to match the session's current pending-question
   * state. Reads the registry rather than tracking a flag of its own, so the
   * bubble cannot disagree with it — overlapping asks and timeouts both land
   * on the right text without extra bookkeeping.
   */
  private async refreshQuestionStatus(sessionKey: string, ctx: Context): Promise<void> {
    const state = this.streamStates.get(sessionKey);
    if (!state) return;
    // Bypass the edit throttle: the point of the notice is that it lands
    // now, not up to MIN_EDIT_INTERVAL_MS later on the next spinner tick.
    await this.flushLive(ctx, state, true).catch(() => {});
  }

  /**
   * The turn is over: put `finalContent` where the live reply was, or under what
   * was posted since. Every message it sends is a step of the turn's journal, so
   * a restart halfway through a long answer goes on with the rest of it. Without
   * content the live message says how the turn ended: `stopped` when by the user.
   */
  async finishStreaming(
    ctx: Context,
    finalContent: string,
    options: { nextPromptSuggestion?: string; stopped?: boolean } = {},
  ): Promise<void> {
    const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
    if (!sessionKey) return;
    const unseen = await this.endUnseen(sessionKey);
    if (unseen) {
      const journal = scoped(unseen, 'answer');
      // Where the answer goes, also for a bot after this one that can post a live message.
      await journal.step('below', () => true);
      const ending = options.stopped ? '🛑 Cancelled' : '✅ Done';
      await journal.wait('placed', () => this.sendMessage(ctx, finalContent.trim() ? finalContent : ending, journal));
      return;
    }
    const state = this.streamStates.get(sessionKey);
    if (!state) return;
    const journal = scoped(state.journal, 'answer');

    // Stop the spinner and any held-back refresh
    this.stopSpinnerAnimation(state);
    state.currentOperation = null;
    await this.endLiveEdits(state);

    // Registered once, past the early return above: an entry planned for a
    // turn that never renders would sit in the store until its TTL with no
    // button pointing at it.
    const suggestion = await journal.step('suggestion', () => planSuggestion(sessionKey, options.nextPromptSuggestion));

    // A card posted at the very end of the turn still counts as an intervening post.
    await taskListDisplay.flush(sessionKey);

    // If the action log was used OR other messages interrupted the flow,
    // post the final answer as a new message for better visibility.
    const below = await journal.step('below', () => state.posts > 0 || actionLogger.isActive(sessionKey));
    const ending = options.stopped ? '🛑 Cancelled' : '✅ Done';
    // The last message of the turn, which the branch button goes on, so that a
    // tap branches AT that point and not at some earlier chunk. Noted once the
    // answer is there: editing it in again would take the button off.
    let lastMessageId = await journal.wait('placed', () => (below
      ? this.answerBelow(ctx, state, finalContent, ending, journal)
      : this.answerInPlace(ctx, state, finalContent.trim() ? finalContent : ending, journal)));

    // Everything the turn had to say went out before a question was asked,
    // and the answer ended it: the final text is empty, and the branch button
    // belongs under that prose, not on the "Done" bubble above it and the
    // question.
    if (!finalContent.trim() && state.lastPostId !== null) lastMessageId = state.lastPostId;

    await journal.step('branch', () => this.attachBranchButton(ctx, sessionKey, lastMessageId, suggestion));
    await journal.step('card', () => this.sendSuggestionCard(ctx, suggestion));

    this.streamStates.delete(sessionKey);

    // Draw the live log one last time once any remaining tool results have
    // landed.
    actionLogger.endTurn(sessionKey);
  }

  /** The answer as new messages, with the live message above them pointing down. The id of the last. */
  private async answerBelow(ctx: Context, state: StreamState, text: string, ending: string, journal: Journal): Promise<number> {
    await this.dropOverflow(ctx, state, 0);
    const pointer = plain(text.trim() ? '✅ Done — full response below ↓' : ending);
    try {
      await this.editLive(ctx, state.chatId, state.messageId, pointer);
    } catch (err) {
      if (isRefusedForNow(err)) this.editLater(ctx, state, pointer, err);
      console.debug('[Stream] Pointer edit failed:', err instanceof Error ? err.message : err);
    }
    const sentId = text.trim() ? await this.sendMessage(ctx, text, journal) : null;
    return sentId ?? state.messageId;
  }

  /** The answer in the live messages, which nothing was posted under. The id of the last. */
  private async answerInPlace(ctx: Context, state: StreamState, text: string, journal: Journal): Promise<number | null> {
    const { chatId } = state;
    let lastMessageId: number | null = state.messageId;
    if (!journal.get('refused')) {
      const parts = formatMarkdown(text, config.MAX_MESSAGE_LENGTH);
      try {
        const ids = [state.messageId, ...state.overflowIds];
        for (const [i, part] of parts.entries()) {
          if (i < ids.length) {
            await this.editLive(ctx, chatId, ids[i], part);
            lastMessageId = ids[i];
          } else {
            lastMessageId = await journal.step(`rest/${i}`, async () => (await replyFormatted(ctx, part)).message_id);
          }
        }
        await this.dropOverflow(ctx, state, parts.length - 1);
        return lastMessageId;
      } catch (error) {
        console.error('[Stream] Final edit failed, sending the answer fresh:', error);
        journal.set('refused', true);
      }
    }
    await this.dropOverflow(ctx, state, 0);
    try {
      await ctx.api.deleteMessage(chatId, state.messageId);
    } catch (error) {
      if (isRefusedForNow(error)) this.deleteLater(ctx, chatId, state.messageId, error);
    }
    return this.sendMessage(ctx, text, journal);
  }

  /**
   * Put a cancel/error banner where the status line was, under whatever of the
   * reply had been written, and tear down the per-turn streaming state.
   * `reason` is either an explicit banner string or the Error that ended the
   * turn; an Error whose `name` is `ClaudeApiError` gets a distinct banner so
   * users can tell a Claude Code API failure apart from a /cancel they initiated
   * themselves, and so does a turn that ended with its claude.
   */
  async cancelStreaming(ctx: Context, reason: string | Error = '⚠️ Request cancelled'): Promise<void> {
    const banner = typeof reason === 'string'
      ? reason
      : isClaudeAuthError(reason?.message) || reason?.name === 'ClaudeNotLoggedInError'
        ? "🔑 Claude Code isn't logged in — turn aborted"
        : reason instanceof TurnCutOffError
          ? '⚠️ Interrupted'
          : (reason?.name === 'ClaudeApiError' ? '⚠️ Claude API error — turn aborted' : '⚠️ Request cancelled');

    const keyInfo = getSessionKeyFromCtx(ctx);
    if (!keyInfo) return;
    const { sessionKey } = keyInfo;

    await this.endUnseen(sessionKey);
    const state = this.streamStates.get(sessionKey);
    if (state) {
      this.stopSpinnerAnimation(state);
      await this.endLiveEdits(state);

      // Shown in full, unthrottled: this is the last edit the turn makes.
      state.shown = [];
      const messages = this.liveMessages(state, plain(banner));
      if (!await this.showLive(ctx, state, messages) && state.rateLimitedUntil > Date.now()) {
        this.editLater(ctx, state, messages[0]);
      }
    }

    this.streamStates.delete(sessionKey);

    // Draw the live log one last time once any remaining tool results have
    // landed.
    actionLogger.endTurn(sessionKey);
  }

  /**
   * Send a brief new message to trigger a push notification after a long task.
   * Telegram only notifies on new messages, not edits — so streaming mode
   * needs this to alert the user when a long task finishes.
   *
   * Suppressed when anything was posted under the live message during the turn:
   * the answer then went out as a new message below it, which triggers a
   * notification on its own. The turn's `journal` still has that.
   */
  async sendCompletionNotification(ctx: Context, elapsedMs: number, journal: Journal = memoryJournal()): Promise<void> {
    if (!config.NOTIFICATION_ENABLED) return;
    if (elapsedMs < config.NOTIFICATION_THRESHOLD_SECONDS * 1000) return;

    const chatId = ctx.chat?.id;
    if (chatId !== undefined && !resolveVerbosityFlags(chatId).sendCompletionPing) return;

    // Also when it had no live message: then its answer is a message of its own, or waits.
    if (blockedUntil(ctx.chat?.id ?? 0) > Date.now()) return;
    if ((journal.get<KeptLive>('live')?.posts ?? 0) > 0) return;

    try {
      const seconds = Math.round(elapsedMs / 1000);
      const duration = seconds >= 60
        ? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
        : `${seconds}s`;
      await notInFeed(() => ctx.reply(`✅ Done (${duration})`));
    } catch (error) {
      console.error('[Notification] Failed to send completion notification:', error);
    }
  }

  // Send typing indicator for a specific chat (useful for long operations)
  async sendTyping(ctx: Context): Promise<void> {
    try {
      await ctx.api.sendChatAction(ctx.chat!.id, 'typing');
    } catch (error) {
      console.error('Error sending typing:', error);
    }
  }
}

export const messageSender = new MessageSender();
