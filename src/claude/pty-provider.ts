import { claudesOutliveRestart, keepWithClaude, leaveClaudeHost, spawnPty, type Pty, type RunningClaude } from './pty-backend.js';
import { KEPT_VERSION, launchFingerprint, type KeptSession } from './kept-session.js';
import headless from '@xterm/headless';
import { watchData, watchRegister, watchUnregister } from './pty-watch.js';
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { config } from '../config.js';
import { sessionManager } from './session-manager.js';
import { claudeSessionFileExists, describeLogTail, hasForeignThinkingSignatures, sessionJsonlPath, readCommandReply, readCommandReplySince, readLastApiErrorFromJsonl, readLastAssistantTurnText, readLastCompactionFromJsonl, readLastUsageFromJsonl, readLastUserPromptMarker, readTurnEnded, readTurnInterrupted, sessionJsonlMtimeMs, sessionJsonlSize, type CompactionInfo, type UserPromptMarker } from './session-jsonl.js';
import { clearDeliveredProse, getDeliveredProse, splitDelivered } from './turn-prose.js';
import { dialogHooks } from './turn-prose-flush.js';
import { pausedTurnRemainder, type PausedTurn } from './paused-turn.js';
import { PtyTurnStream, TurnProseReader } from './pty-stream.js';
import { isNativeCompactCommand } from './command-parser.js';
import { isCancelled } from './request-queue.js';
import { getWorkspaceRoot } from '../utils/workspace-guard.js';
import { parseSessionKey, type SettingsScope } from '../utils/session-key.js';
import { formatCompactionConfirmation } from '../utils/format.js';
import { envWithoutParentSession } from '../utils/claude-env.js';
import { legacyEnv } from '../utils/legacy-env.js';
import { hasGuestUsers } from '../utils/admins.js';
import { userPreferences } from '../providers/user-preferences.js';
import {
  aliasSession,
  forgetSessionAliases,
  getIpcPort,
  getIpcToken,
  IPC_STARTED_AS_ENV,
  IPC_TOKEN_ENV,
  registerActiveTurn,
  registerIpcHandler,
  registerSessionChat,
  sessionAliasesOf,
  unregisterActiveTurn,
  unregisterSessionChat,
  type ActiveTurn,
} from './ipc-server.js';
// Side-effect import: registers /mcp/* IPC handlers that bridge the standalone
// MCP subprocess back to bot-side state (Telegram API, session topic, …).
import './mcp-bridge.js';
import { noteSessionCrons, forgetWakeups, restoreWakeups, wakeupsToKeep } from './session-wakeups.js';
import { whenStepsDone } from './journal.js';
import { onAsyncToolArmed, watchForWakeup, markTurnStart, markTurnEnd, markSelfTurnInterrupted, teardown as teardownMonitorRelay, keepRelay, restoreRelay, suspendRelays, whenRepliesSent, relayPushNotification, classifyAsyncTool, movedToBackground, noteClaudeTaskId, onTaskStopped, onAsyncToolReturned, onSubagentGone, subagentOutcome, type AsyncToolKind } from './monitor-relay.js';
import { isSubagentTool } from './subagent-tools.js';
import { relayUpdateBanner, scrapeUpdateBanner } from './update-banner-relay.js';
import { gateToolCall, isPermissionGateEnabled, ALLOW_MARKER, DENY_MARKER_START, DENY_MARKER_END } from './permission-gate.js';
import { sanitizeError } from '../utils/sanitize.js';
import { isRenameCommand, renameCommand, renamedTo } from './session-name.js';
import { setSessionTopic } from '../bot/handlers/command/topic-store.js';
import { midTurnHookAnswer } from './mid-turn-messages.js';
import {
  buildSettingsJson,
  buildMcpConfigJson,
  buildMcpEnv,
  buildPtySystemPromptNote,
  MCP_SERVER_JS,
  loadsUserSetup,
  NATIVE_SCHEDULING_BLOCKED,
  userSetupIsolationArgs,
} from './pty-spawn-config.js';
import { getModelsForBinary } from './model-catalog.js';
import { scrapePromptSuggestion } from './prompt-suggestion-scraper.js';
import { scrapeTip } from './tip-scraper.js';
import { scrapeBackgroundHint, backgroundKeystroke } from './background-hint.js';
import {
  clearPresses,
  hasInputBox,
  inputBoxHolds,
  inputBoxPastePlaceholders,
  inputBoxText,
  isGenerating,
  newPastePlaceholder,
  pastePlaceholderIds,
  pastePlaceholders,
  replyFromScreen,
  screenSignature,
  tailLines,
} from './tui-state.js';
import { stageImagesForPty } from './stage-images.js';
import {
  blockingModal, dialogLeftOpen, relayDialog, type ModalPty, type RelayStage,
} from './modal-relay.js';
import { questionTimeoutMs } from './ask-user.js';
import {
  ensurePermissionMode,
  approvesPlan,
  modeClaudeChose,
  parsePermissionMode,
  permissionModeInfo,
  defaultPermissionMode,
  launchesBypassed,
  type AppliedMode,
  type ModePty,
  type PermissionModeId,
} from './permission-mode.js';
import { parseModal } from './tui-modal.js';
import { btwCommand, readOsc52, scrapeBtwPanel } from './btw-panel.js';
import { screenMarks } from './screen-marks.js';
import { restoredPromptNeedle, restoresConversation, rewindFailure, rewindIn, rewindReport, type Rewind } from './rewind.js';
import { claudeSetupScreen, ClaudeNotLoggedInError } from './claude-auth.js';
import { dialogResumeState, turnHold } from './turn-end.js';
import { isSuggestionsEnabled } from '../telegram/suggestions-settings.js';
import { resolveClaudeBin } from '../utils/resolve-claude-bin.js';
import { hasBackgroundWork } from './background-work.js';
import { withPendingCarryOver } from './carry-over.js';
import { onSessionMove } from './session-move.js';
import { onSessionSwitch, type SwitchSource } from './session-switch.js';
import { UndeliveredError } from './undelivered.js';
import type { Context } from 'grammy';
import { type AgentOptions, type AgentResponse, type Provider, type ProviderName, type ModelInfo, type AgentUsage, type EditDiffEvent, type ToolResultEvent } from '../providers/types.js';

const { Terminal } = headless;

// ---- Config from prototype --------------------------------------------------

/**
 * Resolved, not left bare, so the exec finds it in a service's PATH too; see
 * resolveClaudeBin. CCR's wrapper script takes its place for a chat on CCR
 * (AgentOptions.executableOverride).
 */
const CLAUDE_BIN = resolveClaudeBin();

// dist/claude/pty-provider.js → sibling dist/bin/mcp-server.js

/**
 * How many lines of a stuck TUI to log. Enough for a dialog's title, its rows
 * and its footer — the shape that says why the input box never came back.
 */
const STUCK_SCREEN_LINES = 12;
/** How many log records to describe when a finished turn has no reply text. */
const NO_REPLY_LOG_RECORDS = 8;
const COLS = 120;
const ROWS = 40;
/**
 * Characters claude fits on one row of the input box, after the `❯ ` glyph and
 * its right margin. Measured against a live pty at COLS: a 115-character row
 * fits, a 117-character one wraps.
 */
const INPUT_BOX_COLS = COLS - 5;
/** Gap between the Ctrl+U presses of one clear, so claude takes them as keys and not as a paste. */
const CLEAR_PRESS_GAP_MS = 20;
/** How long the TUI gets to redraw an emptied box before it's read or typed into. */
const CLEAR_SETTLE_MS = 150;
/** How long a prompt `/rewind` hands back gets to show up in the input box. */
const REWIND_PROMPT_WAIT_MS = 2_000;
/** Rows of input box a restored prompt nobody saw is assumed to fill, for the clear before the next message. */
const MAX_RESTORED_PROMPT_ROWS = 16;
const IDLE_MS = 1200;
/** How often what the Claude host keeps of each claude is brought up to date. See _keep. */
const KEEP_EVERY_MS = 2_000;
/** How long a shutdown waits for what the bot is halfway through, such as posting a question (journal.ts). */
const STEPS_GET_MS = 3_000;

/**
 * Short window we wait *after* the Stop hook fires before extracting the
 * screen. Stop fires when claude finishes the response, but the TUI is
 * still redrawing the input box at that point. Without a settle, we'd
 * sometimes capture a half-rendered screen. 200ms is enough in practice.
 */
const POST_STOP_SETTLE_MS = 200;

/**
 * How long the pty has to stay quiet before a turn ends without Stop, when the
 * session log doesn't show the turn's end either. Stop comes within a moment
 * of claude writing its reply, so a turn that runs its course never waits this
 * out. It bounds the wait for a Stop hook that was lost: the hook is a curl
 * call fired and forgotten. Too short, and a pause in the middle of a reply
 * ends the turn before the reply is written.
 */
const STOP_WAIT_MS = 15_000;

/**
 * How often a running turn's live prose is brought up to date (pty-stream.ts).
 * Often enough to catch a streaming block's growth before its head scrolls off
 * the screen; the Telegram side throttles the edits on its own.
 */
const STREAM_TICK_MS = 500;
/**
 * When a turn that hasn't ended is looked at again — the backstop for an end
 * the bot missed. Stop and the idle path end every turn that does end; this
 * catches the one neither did (lost hooks, say), so the chat's queue isn't
 * held behind it forever.
 *
 * It is not a limit on how long Claude may work. A terminal has none, and a
 * turn that is plainly still going — the spinner and the interrupt hint on
 * screen — is given another TURN_RECHECK_MS each time, however long it runs.
 * Failing it instead left claude working with nothing listening: a two-hour
 * walkthrough with a user had its questions still reaching the chat through
 * telecoder_ask_user, and its closing answer would have gone nowhere. Only a
 * turn past the cap with claude not working is failed.
 */
const MAX_TURN_MS = config.CLAUDE_PTY_HARD_TIMEOUT_MS;
const TURN_RECHECK_MS = 5 * 60_000;
const STARTUP_MAX_MS = 15_000;
/**
 * Readiness thresholds for the first turn on a pty spawned with `--resume`.
 * Claude replays the whole transcript on resume, and a long conversation takes
 * minutes of near-continuous rendering — during which it draws the input glyph
 * early, pauses, and keeps going. The normal 1.2s/15s pair reads one of those
 * pauses as "ready", the prompt is pasted into an editor that isn't listening
 * yet, and the Enter that submits it is swallowed. Demand a longer quiet period
 * and allow far longer to reach it: waiting out the replay beats submitting
 * into it. Still capped, so a genuinely stuck TUI can't hang the bot.
 */
const RESUME_SETTLE_IDLE_MS = 3_000;
const RESUME_STARTUP_MAX_MS = 180_000;
/**
 * Absolute ceilings for the readiness wait. The `MAX` values above bound how
 * long we tolerate *silence*; these bound the wait as a whole. A host under
 * memory pressure replays a transcript in slow bursts, and a cap counted from
 * the moment we started waiting expires mid-replay even though claude is
 * plainly still coming up — we then paste into an editor that isn't listening
 * and the turn dies with "Claude never received your message". So long as
 * bytes keep arriving we keep waiting; reaching one of these means the TUI is
 * genuinely stuck rather than merely slow.
 */
const STARTUP_READY_CEILING_MS = 60_000;
const RESUME_READY_CEILING_MS = 600_000;
/**
 * How long a prompt waits for a turn that is already running in the pty.
 *
 * Separate from the ceilings above because it bounds something different:
 * those cover a TUI that may never open its input box, this covers one that
 * is plainly working and will. Waiting is the right answer — the prompt goes
 * in when the turn ends, which is what a person at the terminal would get —
 * but not forever, so a turn that outlives this reports the delay honestly
 * rather than the bot sitting mute on it.
 */
const BUSY_READY_CEILING_MS = 30 * 60_000;
/** Poll interval for the readiness wait. */
const READY_POLL_MS = 50;
/**
 * How long a press gets to close the dialog it answered, or move it on to
 * another screen, before the dialog counts as still open. Generous because
 * the key that answers one can start work — a trust dialog releases a session
 * that then loads its project — and the alternative to waiting is telling the
 * chat the message failed when it is about to succeed.
 */
const DIALOG_CLEAR_MS = 20_000;
/**
 * How long the screen a press led to must stand still before it is relayed
 * as the dialog's next one: `/mcp`'s server screen after a server was picked,
 * the list it steps back to on Esc. Claude draws those in well under this, so
 * it only costs a beat per screen; reading sooner risks a half-drawn frame.
 */
const DIALOG_SETTLE_MS = 500;
/**
 * How often the end-of-turn check re-reads the screen while claude is plainly
 * still generating. The default re-arm is a 50ms tick meant to catch a turn
 * ending between chunks; holding that rate through a silent tool call would
 * scan the whole xterm buffer twenty times a second for as long as the call
 * runs. Any new output re-arms the timer anyway, so this only paces the wait.
 */
const GENERATING_RECHECK_MS = 500;
/**
 * How often a turn looks for a dialog on a screen that stands still while the
 * pty keeps writing: see _watchForDialog. A read of the whole buffer each
 * time, so no faster than it has to be.
 */
const DIALOG_WATCH_MS = 500;

/**
 * How long a turn waits for claude to pick itself back up after a dialog was
 * answered, before the ordinary end-of-turn rules apply again.
 *
 * Generous on purpose. Claude draws its spinner within a moment of resuming,
 * so the honest cases clear this in well under a second; the window only has
 * to outlast a pause long enough to look idle. Getting it wrong in this
 * direction costs a few seconds on a turn that really did end with the
 * dialog. Getting it wrong the other way is what this exists to prevent, and
 * costs the whole session: a turn resolved while claude was still working
 * leaves its hooks arriving with no active turn to attach to, its output
 * going nowhere, and every later message held against a screen that says it
 * is generating.
 */
const DIALOG_RESUME_GRACE_MS = 15_000;
/** How often to look for claude resuming, while inside that grace window. */
const DIALOG_RESUME_POLL_MS = 250;

/**
 * What the chat is told when a prompt can't be delivered because the session
 * is still working. Names the real cause: the earlier version of this path
 * blamed transcript replay for every unmet readiness wait, which sent people
 * looking at session size when the session was simply mid-turn.
 */
function stillWorkingError(): string {
  const minutes = Math.round(BUSY_READY_CEILING_MS / 60_000);
  return `Claude is still working on an earlier message — it's been going for over ${minutes} minutes, `
    + "so this one wasn't delivered. Send it again once that turn finishes, or /cancel to cut it short.";
}

/**
 * After writing \r we confirm claude actually took the prompt — it appears in
 * the session log as a user record. Until that lands (or we give up), re-send
 * \r periodically as long as our text is still sitting in the input box: a
 * swallowed keystroke is invisible otherwise, and the turn would resolve on
 * stale log content. Skipped for slash commands, which need not write a record.
 */
const SUBMIT_CONFIRM_CAP_MS = 30_000;
const SUBMIT_RETRY_EVERY_MS = 3_000;

/**
 * Timings for runOverlayCommand. An `immediate` slash command renders locally
 * with no API call, so it draws in well under a second — these only need to
 * outlast one render, not a model turn. The paste settle mirrors the gap
 * _runPtyTurn leaves between pasting text and pressing Enter.
 */
const OVERLAY_PASTE_SETTLE_MS = 300;
const OVERLAY_IDLE_MS = 700;
const OVERLAY_MAX_MS = 8_000;
/**
 * Gap between a keystroke into an open overlay and reading the screen. The
 * overlay redraws a few hundred ms after a ↓ or Enter; a quiet-wait alone
 * returns at once when stdout was already idle, and reads the old screen.
 */
const OVERLAY_KEY_SETTLE_MS = 400;

/** How often a `/btw` looks at its panel. */
const BTW_POLL_MS = 200;
/** How long the panel has to open after Enter before the command counts as not taken. */
const BTW_OPEN_MS = 8_000;
/** How long a `/btw` waits for a turn to finish typing its prompt. */
const BTW_TYPING_WAIT_MS = 60_000;
/** How long an answer may take: three minutes, as when /btw ran on a fork of the session. */
const BTW_ANSWER_MS = 180_000;
/** How long the OSC 52 copy of the answer may take after `c`. */
const BTW_COPY_MS = 2_000;
/** How long one Esc may take to close the panel. */
const BTW_CLOSE_MS = 1_500;

/**
 * How long moveToBackground watches for Claude Code's hint to leave the screen
 * after the key press. The task row is redrawn within a few hundred ms.
 */
const BACKGROUND_KEY_MS = 3_000;
const BACKGROUND_POLL_MS = 100;

/**
 * Outcome of moveToBackground. Each failure reads differently to the user:
 * nothing is running here at all, nothing that can be moved, a dialog has the
 * keys, the key is one the bot can't press, or it was pressed and the task
 * stayed where it was.
 */
export type MoveToBackgroundResult =
  | { ok: true }
  | { ok: false; reason: 'no-session' | 'not-offered' | 'dialog-open' | 'still-running' }
  | { ok: false; reason: 'unknown-key'; key: string };

/**
 * Outcome of runOverlayCommand. The failures are all "ask again later"
 * conditions rather than errors, and each maps to different user-facing
 * advice, so they stay distinguishable instead of collapsing to null.
 */
export type OverlayResult =
  | { ok: true; screen: string }
  | { ok: false; reason: 'no-session' | 'turn-active' | 'not-ready' };

/**
 * What Claude Code's own `/btw` answered. `complete` is false when only the
 * part the panel showed could be read, the top of an answer taller than it.
 */
export type BtwResult =
  | { ok: true; answer: string; complete: boolean }
  | { ok: false; reason: 'no-session' | 'busy' | 'dialog-open' | 'not-opened' | 'closed' | 'timeout' };

/**
 * The slice of a prompt we look for on the rendered screen: leading
 * non-whitespace of the first line, long enough to be distinctive. The box may
 * wrap it across rows, which inputBoxHolds sees through. Undefined when the
 * prompt is too short to match meaningfully — callers treat that as "can't tell".
 */
function promptNeedle(prompt: string): string | undefined {
  const firstLine = prompt.replace(/^\s+/, '').split(/\r?\n/, 1)[0] ?? '';
  const needle = firstLine.slice(0, 24);
  return needle.length < 4 ? undefined : needle;
}

/**
 * Newlines in `prompt` the way claude's editor counts them: it folds CRLF and
 * bare CR to LF before counting, and the result is roughly the `+N lines` it
 * writes into a collapsed paste's placeholder.
 *
 * Roughly, and for the log only. This once identified our own placeholder among
 * the ones on screen, which it cannot do: claude rewrites a paste before
 * drawing it — an image path becomes an `[Image #N]` chip — so what it reports
 * is short of what we sent, and a prompt written with 10 newlines comes back
 * `+7 lines`. Every photo upload failed on that. Identity is the id;
 * newPastePlaceholder says so too.
 */
function pasteLineCount(prompt: string): number {
  return (prompt.replace(/\r\n|\r/g, '\n').match(/\n/g) ?? []).length;
}

/**
 * Idle + prompt-visible safety net for prompts that produce no JSONL activity.
 * Most prompts (model turns, /compact, /clear, …) write at least one
 * record to the session log, so the JSONL-mtime gate resolves them cleanly.
 * Slash commands like /cost or /config emit purely TUI output without touching
 * the log; without this fallback those would hang until MAX_TURN_MS. 5s of
 * confirmed idle with the input prompt back on screen is well past any
 * realistic typing latency from claude itself.
 */
const NO_JSONL_FALLBACK_MS = 5_000;

/**
 * Thrown by sendToAgent when Claude Code wrote a synthetic API-error record to
 * the session log for the just-finished turn (socket dropped, rate limit, …).
 * Surfaced as a distinct class so message handlers can show an API-error
 * banner instead of the generic "⚠️ Request cancelled" used for user /cancel.
 */
export class ClaudeApiError extends Error {
  constructor(public detail: string) {
    super(`Claude Code API error: ${detail}`);
    this.name = 'ClaudeApiError';
  }
}

function resolveCwd(sessionKey: string): string {
  const session = sessionManager.getSession(sessionKey);
  if (!session) {
    throw new Error('No active session. Use /dir to set working directory.');
  }
  const cwd = session.workingDirectory;
  if (cwd && fs.existsSync(cwd)) return cwd;
  const fallback = process.env.HOME || process.cwd();
  console.warn(`[PtyProvider] Working directory does not exist: ${cwd}, falling back to ${fallback}`);
  return fallback;
}


interface PtySession {
  term: Pty;
  xterm: headless.Terminal;
  cwd: string;
  /**
   * The binary this pty runs: claude itself, or CCR's wrapper around it. A
   * turn for the other one respawns, the way a workspace change does.
   */
  executable: string;
  /**
   * Whether this pty was spawned with the account's own Claude Code setup
   * (loadsUserSetup). That is decided at spawn and follows the roster, so a
   * pty that predates the first guest is replaced at its next turn rather
   * than left holding the owner's connectors.
   */
  userSetup: boolean;
  /**
   * Whether this pty was launched with `--dangerously-skip-permissions`, which
   * only a chat in bypass gets (launchesBypassed). A chat that has moved into
   * bypass or out of it since gets a new claude at its next turn.
   */
  bypassLaunch: boolean;
  /** What it was launched with (launchFingerprint). */
  launch: string;
  /**
   * It has outlived a restart onto a build or settings that would launch it
   * differently: a new Claude Code, another MCP tool, a token changed in .env. Replaced at a turn that finds it with
   * nothing to lose.
   */
  outdated: boolean;
  /**
   * The session this claude is in. It starts as `startedAs`, and Claude Code's
   * own /clear, /resume and /branch move it on (session-switch.ts): the log to
   * read is this one's.
   */
  claudeSessionId: string;
  /**
   * The session id this claude was started with: a pre-minted UUID passed to
   * `claude --session-id`, or the one resumed. It is the key the turn and the
   * chat are registered under for hook and MCP dispatch, and it stays that
   * for the life of the process. The MCP subprocess sends it, and so do the
   * hooks, beside the `session_id` of their payload.
   */
  startedAs: string;
  lastChunkAt: number;
  /** When a turn last picked this session up; with screenChangedAt, how long it has sat idle. */
  lastUsedAt: number;
  /** The screen as _idleMs last saw it; null until it first looks. */
  screenSeen: string | null;
  /** When _idleMs last found the screen changed (spawn time until then). */
  screenChangedAt: number;
  endOfTurnResolver: ((text: string) => void) | null;
  endOfTurnRejector: ((err: Error) => void) | null;
  idleTimer: NodeJS.Timeout | null;
  hardTimer: NodeJS.Timeout | null;
  /**
   * Receives the turn's assistant prose so far, whole each time, while the
   * turn runs. Fed by `stream` below, never by a raw screen diff.
   */
  onProgress?: (progress: string) => void;
  /** The running turn's live prose, and the timer that keeps it current. */
  stream: { prose: PtyTurnStream; timer: NodeJS.Timeout } | null;
  /** Forwards Claude Code's live spinner tip to the Telegram status line. */
  onTip?: (tip: string | null) => void;
  /** Last tip value pushed via onTip; gates redundant callbacks. */
  lastTip: string | null;
  /** Told when Claude Code starts or stops offering its move-to-background key. See background-hint.ts. */
  onBackgroundHint?: (offered: boolean) => void;
  /** Whether the key was on offer when onBackgroundHint was last told. */
  lastBackgroundHint: boolean;
  /**
   * True once the current turn's Stop hook has fired. While true, the
   * end-of-turn check uses POST_STOP_SETTLE_MS instead of IDLE_MS and stops
   * requiring the input prompt glyph to be visible (Stop is itself the
   * authoritative signal; the prompt-visible check was only a heuristic).
   */
  stopReceived: boolean;
  /**
   * In-flight tool count for the active turn. Bumped on PreToolUse hooks,
   * decremented on PostToolUse/PostToolUseFailure. While >0 we refuse the
   * idle-fallback end-of-turn (a long-running tool like telecoder_ask_user
   * can pause the pty for minutes with no output). Stop is still authoritative
   * — it only fires after all tools complete, so it can resolve regardless.
   */
  inflightTools: number;
  /**
   * Wall-clock time we wrote the current turn's prompt to the pty. Used by
   * the idle fallback together with the JSONL-mtime snapshot below to decide
   * whether claude has done any work for this prompt yet. Also drives the
   * NO_JSONL_FALLBACK_MS safety net for slash commands that produce no
   * JSONL records (e.g. /cost).
   */
  submitTimeMs: number;
  /**
   * Session-log mtime captured immediately before we submitted the prompt.
   * The idle fallback refuses to resolve until the current mtime exceeds
   * this value — claude flushes a record to the log for every assistant
   * message, tool call, system event, and compact_boundary, so a moving
   * mtime is a reliable "claude actually did something" signal. Replaces
   * the older bullet-count heuristic, which silently hung on /compact and
   * other slash commands that don't emit a `●` glyph.
   */
  jsonlMtimeAtSubmit: number;
  /**
   * Session-log size captured at the same moment: where this turn's records
   * begin. A slash command is answered from those alone (see sendToAgent).
   */
  jsonlSizeAtSubmit: number;
  /**
   * Identity of the last user prompt in the session log at submit time. If it
   * hasn't changed by end-of-turn, claude never took delivery of our prompt —
   * a moving mtime isn't proof it did, because `--resume` alone rewrites
   * bookkeeping records (system, last-prompt) on spawn. Without this check the
   * turn resolves on that mtime bump and the JSONL read returns the *previous*
   * turn's answer, which the user sees as a fresh reply to a question the model
   * never saw.
   */
  promptMarkerAtSubmit: UserPromptMarker | undefined;
  /**
   * True when the submitted prompt was a slash command. Those can legitimately
   * finish without adding a prompt record to the log (purely-TUI ones like
   * /cost render to screen only), so the prompt-landed check above is skipped
   * for them and the NO_JSONL_FALLBACK_MS path still applies.
   */
  submittedSlashCommand: boolean;
  /**
   * How this turn moved claude to another session, if it did: Claude Code's
   * own /clear, /resume or /branch, or a plan approved with "clear context".
   * The turn's records from then on are in that session's log.
   */
  switchedThisTurn: SwitchSource | null;
  /**
   * Id of the collapsed paste carrying the current turn's prompt, when claude
   * swallowed it into a `[Pasted text #N]` placeholder rather than drawing the
   * text. Undefined when the prompt is on screen literally. _screenHasPromptText
   * needs it to tell an unsubmitted prompt from a submitted one: with the text
   * itself never rendered, the placeholder's id is the only handle on it.
   */
  submittedPasteId: number | undefined;
  /** The prompt last typed into the input box, which sizes a clear of it. */
  lastTypedPrompt: string | undefined;
  /**
   * That prompt, once an Esc to interrupt has been pressed since it was typed.
   * An Esc that lands before a turn has any output puts its prompt back in the
   * input box, where whatever is typed next joins onto it and goes out with it.
   * Measured against a live pty: a prompt /cancel had stopped reached claude
   * stuck to the front of the next message. The box can't be read to find out,
   * because a suggestion's ghost text looks just the same there, but clearing an
   * empty box does nothing. So this says to clear before typing anything else.
   */
  boxMayHold: string | undefined;
  /**
   * True between spawning this pty with `--resume` and its first submitted
   * prompt. While set, readiness uses RESUME_SETTLE_IDLE_MS/RESUME_STARTUP_MAX_MS
   * so we wait out the transcript replay instead of pasting into it.
   */
  awaitingResumeReplay: boolean;
  /**
   * True for a claude started ahead of its first prompt (see prewarm) on a
   * session id the bot's session doesn't carry yet. Until a prompt goes in
   * there is no conversation under that id — claude writes no transcript
   * before one — and everything that asks "has this chat a conversation?"
   * asks the bot's session. The first turn to use this pty records the id.
   */
  idUnclaimed: boolean;
  /**
   * Set to true after we've scanned this pty's startup output for Claude
   * Code's update banner. The banner only renders during the first TUI draw,
   * but it lingers in the xterm scrollback for the lifetime of the pty — so
   * without a guard we'd re-detect and re-post the same notice on every
   * subsequent turn. Re-check happens on /clear (cleanupSession destroys
   * this state) or after any spawn-triggering event.
   */
  updateBannerChecked: boolean;
  /**
   * Who to ask when a dialog opens *during* the turn, set for as long as one
   * is in flight.
   *
   * A dialog before the prompt is submitted has the caller's arguments right
   * there; one that opens two tool calls later does not, and the end-of-turn
   * check that notices it runs off a timer with nothing but the session. Any
   * mode that asks — auto, manual, accept-edits meeting a Bash command —
   * produces those, so this is what makes those modes usable at all rather
   * than a way to hang a turn until the hard ceiling.
   */
  turnRelay: { sessionKey: string; options: AgentOptions | undefined } | null;
  /**
   * The turn the bot stopped waiting on with its dialog still open, until the
   * input box is back and what it went on to write has been posted. See
   * paused-turn.ts.
   */
  pausedTurn: PausedTurn | null;
  /**
   * True while a mid-turn dialog is out for an answer. The end-of-turn timer
   * keeps ticking underneath, and without this it would relay the same dialog
   * again on every pass.
   */
  relayingModal: boolean;
  /**
   * When the relay last answered a dialog and saw it clear, or null once
   * claude has visibly picked the turn back up.
   *
   * Answering a dialog is the middle of a turn, never the end of one, and for
   * a moment afterwards the screen cannot tell the difference: the dialog is
   * gone, the input box is back, the spinner is not drawn yet, and the JSONL
   * was written before the dialog ever opened. That is every condition the
   * idle end-of-turn path asks for, so a turn resolved in the gap — and left
   * claude working with nobody listening.
   */
  dialogAnsweredAt: number | null;
  /** A dialog was answered and closed since this turn began. See turnHold. */
  dialogClosedThisTurn: boolean;
  /**
   * The `/rewind` this turn carried out, and whether the prompt it handed
   * back has been taken out of the input box yet. The turn's reply is made
   * from it, in place of the one the command never writes. See rewind.ts.
   */
  rewound: { rewind: Rewind; promptCleared: boolean } | null;
  /**
   * The permission mode the bot last established here, or null before the
   * first turn. A different mode on screen later is one Claude Code moved to
   * itself. See modeClaudeChose.
   */
  appliedMode: AppliedMode | null;
  /** A turn is being run on this pty, from before its prompt is typed until it has settled. */
  inTurn: boolean;
  /**
   * The turn is at the keyboard: from the end of its readiness wait until its
   * prompt is in. A `/btw` waits for it, and it waits for a `/btw`
   * (keyboardLocks).
   */
  typing: boolean;
  /**
   * Claude Code's `/btw` panel is up, or about to be (btw-panel.ts). It sits
   * between the transcript and the input box while the turn goes on, so the
   * live prose doesn't read the screen and the end-of-turn check waits.
   */
  btwOpen: boolean;
}

/** A claude nothing has happened in yet, as far as the turn driving goes. */
function newSessionState() {
  const now = Date.now();
  return {
    lastChunkAt: now,
    lastUsedAt: now,
    screenSeen: null,
    screenChangedAt: now,
    endOfTurnResolver: null,
    endOfTurnRejector: null,
    idleTimer: null,
    hardTimer: null,
    stream: null,
    lastTip: null,
    lastBackgroundHint: false,
    stopReceived: false,
    inflightTools: 0,
    submitTimeMs: 0,
    jsonlMtimeAtSubmit: 0,
    jsonlSizeAtSubmit: 0,
    promptMarkerAtSubmit: undefined,
    submittedSlashCommand: false,
    switchedThisTurn: null,
    submittedPasteId: undefined,
    lastTypedPrompt: undefined,
    boxMayHold: undefined,
    updateBannerChecked: false,
    turnRelay: null,
    pausedTurn: null,
    relayingModal: false,
    dialogAnsweredAt: null,
    dialogClosedThisTurn: false,
    rewound: null,
    appliedMode: null,
    inTurn: false,
    typing: false,
    btwOpen: false,
  };
}

function transcriptSavingDisabled(screenText: string): boolean {
  return /transcript saving is off/i.test(screenText);
}

/**
 * How long a shutdown waits for a hung-up claude to exit on its own before it
 * is killed. Its own clean shutdown takes under a second when idle, and this
 * stays inside the 5s the bot allows its whole shutdown.
 */
const CLOSE_WAIT_MS = 4_000;

export class PtyProvider implements Provider {
  readonly name: ProviderName = 'claude';

  private sessions = new Map<string, PtySession>();
  /** Set by closeAll: from then on no claude is started, and none that exits fails its turn. */
  private closing = false;
  /**
   * Last-known usage per sessionKey, refreshed at end-of-turn from claude's
   * on-disk JSONL log. Surfaced via getCachedUsage for the status line and
   * the usage footer.
   */
  private usageCache = new Map<string, AgentUsage>();
  /**
   * A `/rename` that `/topic` asked for while there was no input box free to
   * type it at, and the session it was meant for. See renameSession.
   */
  private heldRenames = new Map<string, { command: string; claudeSessionId: string | undefined }>();
  /**
   * Who has a chat's keyboard outside a turn: a `/btw` until its panel is
   * closed again, an overlay command (`/tasks`, `/cost`) or a rename until it
   * is done. Nothing else types there meanwhile: the `/btw` panel takes `c`,
   * `f` and `x` as its own keys, and a prompt pasted at it would fork the
   * conversation. A turn waits for it before typing its prompt (`typing`).
   */
  private keyboardLocks = new Map<string, Promise<void>>();

  constructor() {
    // Claude Code's /cd moved a live pty's session: it runs in the new
    // directory now, and the next turn's directory check shouldn't take that
    // for a workspace change and restart it, background work and all.
    onSessionMove((sessionKey, cwd) => {
      const live = this.sessions.get(sessionKey);
      if (live) live.cwd = cwd;
    });
    // Claude Code's own /clear, /resume or /branch put a live pty on another
    // session. Its hooks name that one from here on, and its log is where the
    // rest of this turn, and every later one, is written.
    onSessionSwitch((sessionKey, claudeSessionId, source) => {
      const live = this.sessions.get(sessionKey);
      if (!live) return;
      aliasSession(claudeSessionId, live.startedAs);
      live.claudeSessionId = claudeSessionId;
      // The usage of the conversation that was left.
      this.usageCache.delete(sessionKey);
      if (!live.inTurn) return;
      // What was measured at submit was measured in the other log.
      live.switchedThisTurn = source;
      live.jsonlSizeAtSubmit = sessionJsonlSize(live.cwd, claudeSessionId);
      live.promptMarkerAtSubmit = undefined;
      if (live.stream) this._startStream(live, sessionKey);
    });
  }

  getSessionPid(sessionKey: string): number | undefined {
    // 0 is a claude the host is still starting, and never a pid to act on.
    return this.sessions.get(sessionKey)?.term.pid || undefined;
  }

  /**
   * Live session keys belonging to `chatId` — the chat itself plus any forum
   * topics under it. Spawn-time settings changed for a whole chat have to
   * reach every one of them, and only this map knows which exist.
   */
  listSessionKeysForChat(chatId: number): string[] {
    return [...this.sessions.keys()].filter((key) => parseSessionKey(key).chatId === chatId);
  }

  /** Every live session key on this bot, for a setting changed bot-wide. */
  listSessionKeys(): string[] {
    return [...this.sessions.keys()];
  }

  /**
   * End the claudes that have sat idle for `maxIdleMs` or longer, skipping any
   * session `isBusy` vouches for. Nothing of the conversation is lost: the
   * next turn in that session resumes it from the transcript in a new claude,
   * as it does after a restart. Returns the session keys that were ended.
   */
  endIdleSessions(maxIdleMs: number, isBusy: (sessionKey: string, pid: number) => boolean): string[] {
    const now = Date.now();
    const ended: string[] = [];
    for (const [sessionKey, session] of [...this.sessions]) {
      if (this._idleMs(session, now) < maxIdleMs) continue;
      if (session.endOfTurnResolver || isGenerating(this._getScreenText(session))) continue;
      if (isBusy(sessionKey, session.term.pid)) continue;
      this._cleanupSession(sessionKey);
      ended.push(sessionKey);
    }
    return ended;
  }

  /** Whether this session has a claude running right now. */
  hasLiveSession(sessionKey: string): boolean {
    return this.sessions.has(sessionKey);
  }

  /**
   * Every live claude, with how long it has sat idle and whether its TUI shows
   * it generating. For the memory guard and /info.
   */
  describeSessions(): { sessionKey: string; pid: number; idleMs: number; generating: boolean }[] {
    const now = Date.now();
    return [...this.sessions].map(([sessionKey, session]) => ({
      sessionKey,
      pid: session.term.pid,
      idleMs: this._idleMs(session, now),
      generating: !!session.endOfTurnResolver || isGenerating(this._getScreenText(session)),
    }));
  }

  /**
   * End the one claude that has sat idle the longest, whatever its idle time,
   * skipping any that is generating or that `isBusy` says still has work.
   * Returns its session key, or null when every claude is busy.
   */
  endLongestIdleSession(isBusy: (sessionKey: string, pid: number) => boolean): string | null {
    const candidates = this.describeSessions()
      .filter((s) => !s.generating && !isBusy(s.sessionKey, s.pid))
      .sort((a, b) => b.idleMs - a.idleMs);
    const victim = candidates[0];
    if (!victim) return null;
    this._cleanupSession(victim.sessionKey);
    return victim.sessionKey;
  }

  /**
   * Whether claude is generating in this session right now, whoever started the
   * turn. The bot's own bookkeeping can't answer that for a turn claude started
   * itself; the TUI's footer can.
   */
  isSessionGenerating(sessionKey: string): boolean {
    const session = this.sessions.get(sessionKey);
    return session !== undefined && isGenerating(this._getScreenText(session));
  }

  /**
   * Whether this session's claude sits at its input box doing nothing: no turn
   * of ours, not generating, no dialog up. For telling a turn claude started
   * itself that was never closed in the log from one still going.
   */
  isSessionAtPrompt(sessionKey: string): boolean {
    const session = this.sessions.get(sessionKey);
    if (!session || session.endOfTurnResolver) return false;
    const screenText = this._getScreenText(session);
    return !isGenerating(screenText) && hasInputBox(screenText) && !parseModal(screenText, screenMarks(session.xterm));
  }

  /**
   * Stop a turn the bot holds no handle on, which is one claude started itself.
   * A turn the bot started goes through its abort controller instead. Returns
   * whether there was a generation to interrupt.
   */
  interruptOwnTurn(sessionKey: string): boolean {
    const session = this.sessions.get(sessionKey);
    if (!session || !isGenerating(this._getScreenText(session))) return false;
    try {
      this._pressEscToInterrupt(session);
    } catch {
      return false; // pty already gone
    }
    markSelfTurnInterrupted(sessionKey);
    return true;
  }

  /**
   * Press Claude Code's move-to-background key (Ctrl+B) for this session: the
   * shell command or subagent running in the foreground carries on in the
   * background, and the turn goes on without waiting for it.
   *
   * Only while Claude Code offers the key on screen, and with the key it
   * names; see background-hint.ts. Whose turn it is doesn't matter, so this
   * works in one claude started itself too. Done once the offer has left the
   * screen: the tool call then returns with a background task id, which the
   * PostToolUse hook picks up for /tasks.
   */
  async moveToBackground(sessionKey: string): Promise<MoveToBackgroundResult> {
    await this._keyboardFree(sessionKey);
    const session = this.sessions.get(sessionKey);
    if (!session) return { ok: false, reason: 'no-session' };
    const key = scrapeBackgroundHint(session.xterm);
    if (key === null) return { ok: false, reason: 'not-offered' };
    // A dialog over the running task takes the keys, and Ctrl+B means
    // something else in it or nothing.
    if (parseModal(this._getScreenText(session), screenMarks(session.xterm))) {
      return { ok: false, reason: 'dialog-open' };
    }
    const keystroke = backgroundKeystroke(key);
    if (keystroke === null) return { ok: false, reason: 'unknown-key', key };

    try {
      session.term.write(keystroke);
    } catch {
      return { ok: false, reason: 'no-session' }; // pty already gone
    }
    const deadline = Date.now() + BACKGROUND_KEY_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, BACKGROUND_POLL_MS));
      if (scrapeBackgroundHint(session.xterm) === null) return { ok: true };
    }
    return { ok: false, reason: 'still-running' };
  }

  /**
   * Start this chat's claude now, ahead of the message that would otherwise
   * start it, so that message finds the input box already open. Spawns and
   * nothing more: the readiness wait a turn runs reads the screen as it
   * stands, so the first prompt waits out whatever is left of the startup,
   * and a dialog claude opened on the way (folder trust) is relayed then, as
   * it always was. A chat that already has a claude is left alone — a turn
   * may be using it. Returns whether one was started.
   */
  prewarm(sessionKey: string, options?: Pick<AgentOptions, 'executableOverride' | 'providerName' | 'telegramCtx'>): boolean {
    if (this.closing || this.sessions.has(sessionKey)) return false;
    const session = this._getOrCreateSession(sessionKey, options, true);
    // Claude can start a turn of its own before the first prompt (a resumed
    // session reporting a task that ended while it was down), and a tool
    // called there needs the chat.
    if (options?.telegramCtx) registerSessionChat(session.startedAs, sessionKey, options.telegramCtx);
    return true;
  }

  async sendToAgent(sessionKey: string, message: string, options?: AgentOptions): Promise<AgentResponse> {
    // A provider switch or a cross-backend /resume may have queued a recap of
    // the conversation this fresh session continues.
    const { prompt: promptToSend, tempPaths } = stageImagesForPty(withPendingCarryOver(sessionKey, message), options?.images);

    // Timestamp of the newest compaction already on disk before this turn.
    // Any compaction with a later timestamp afterward was produced by this turn
    // — a manual `/compact` or an auto-compaction that fired near the limit —
    // and we surface it to the caller (compaction renders no `●`, so it's
    // invisible to screen scraping otherwise). See _resolveCompaction below.
    const preCompact = this._readLastCompaction(sessionKey);
    const compactionBeforeMs = preCompact?.timestampMs ?? 0;

    let finalScreenText: string;
    try {
      finalScreenText = await this._runPtyTurn(sessionKey, promptToSend, options);
    } catch (err) {
      // If the user cancelled (/cancel), the pty kill in the abort
      // path was deliberate. Return a graceful "cancelled" response instead
      // of bubbling the error up to handleMessage — handleCancel already
      // showed the user a "🛑 Cancelled" banner; we just need this promise
      // to settle cleanly so subsequent queued messages can proceed.
      if (isCancelled(sessionKey)) {
        return { text: '🛑 Cancelled.', toolsUsed: [] };
      }
      throw err;
    } finally {
      // Best-effort cleanup of staged image temp files. Claude has already
      // attached them by the time the turn ends; leaving them around would
      // just accumulate cruft in /tmp. Usually empty — an upload the caller
      // saved itself is never staged.
      for (const p of tempPaths) {
        try { fs.unlinkSync(p); } catch { /* already gone */ }
      }
    }
    // Prefer the JSONL session log over screen scraping. A single turn can
    // emit multiple `●` text blocks separated by tool calls (e.g. "let me
    // check X" → Bash → "found it, here's the answer"); replyFromScreen only
    // sees the last bullet because it reads the final screen. The JSONL log has
    // every text block as a structured record, so joining them gives the user
    // the full reply. The screen is only used when the log has no record of the
    // prompt at all — see below.
    // Before reading anything out of the log, prove claude actually took
    // delivery of this prompt. A pty respawned against a large session spends
    // its first seconds replaying the transcript, and the Enter that submits
    // our prompt gets swallowed while the editor is still coming up. The turn
    // resolves anyway — `--resume` rewrites bookkeeping records on spawn, so
    // the mtime gate in _checkEndOfTurn reads that as "claude did something" —
    // and the JSONL read below then returns the PREVIOUS turn's answer. The
    // user gets a stale reply to a question the model never saw, and every
    // retry repeats it. Only bail when the log demonstrably still ends on the
    // turn it ended on before we submitted; a missing log or missing baseline
    // falls through to the screen-scrape guards below.
    const turnSession = this.sessions.get(sessionKey);
    const markerNow = this._currentPromptMarker(sessionKey);
    const markerAtSubmit = turnSession?.promptMarkerAtSubmit;
    if (
      turnSession
      && !turnSession.submittedSlashCommand
      && markerNow && markerAtSubmit
      && markerNow.id === markerAtSubmit.id
    ) {
      // Distinguish the two ways the log can fail to move. If claude says it
      // isn't saving the transcript, the prompt was almost certainly answered
      // — we simply can't read it — and the cure is environmental, not a retry.
      if (transcriptSavingDisabled(finalScreenText)) {
        throw new Error(
          "Claude Code isn't saving this session's transcript, so the bot can't read its replies. It inherited a parent Claude session's environment — restart the bot from a shell that isn't inside a Claude Code session.",
        );
      }
      throw new UndeliveredError(
        "Claude never received your message — the TUI was still busy (this happens on the first message after a restart, while a long session is replayed). Please send it again.",
      );
    }

    // A slash command is answered from the records it wrote, and nothing
    // older. Most commands never reach the model: `/mcp` and the other menus
    // print a line as they close and write no reply at all, so the reader for
    // prompts — which goes back to the latest reply in the log — found the one
    // before the command and sent it again, as though the menu had said it.
    // Nor does the screen scrape below stand in for one: the last `●` on
    // screen is that same reply. An empty answer reads as "Done".
    //
    // A command that moved claude to another session wrote its records in
    // that session's log, and most print nothing: what it did is the answer.
    const fromJsonl = !turnSession?.submittedSlashCommand
      ? this._readAssistantResponseFromJsonl(sessionKey)
      : turnSession.switchedThisTurn
        ? this._readCommandReplySince(sessionKey, turnSession.submitTimeMs)
          ?? switchNote(turnSession.switchedThisTurn, turnSession.claudeSessionId)
        : this._readCommandReply(sessionKey, turnSession.jsonlSizeAtSubmit) ?? '';

    // First-turn-in-fresh-cwd failure: claude's TUI is still rendering the
    // welcome banner when _waitForReady's ❯ check trips, our prompt+Enter
    // gets swallowed by the not-yet-receptive editor, the NO_JSONL_FALLBACK
    // timer resolves the turn after 5s, and the screen scrape returns the
    // welcome banner as if it were a reply. Refuse to do that — throw a
    // clear error so the user sees a retry-worthy failure instead of
    // "Done — full response below ↓" followed by `Welcome back Rik!`.
    if (!fromJsonl && looksLikeWelcomeBanner(finalScreenText)) {
      throw new UndeliveredError(
        "Claude TUI was still on the welcome screen at end-of-turn — your message wasn't received. Please send it again.",
      );
    }

    // Prose already pushed to the chat mid-turn (an ask_user question flushes
    // its own set-up text above the buttons) would otherwise be repeated here,
    // since the JSONL read returns every text record of the turn. Strip it and
    // retire the marker — see turn-prose.ts.
    //
    // A log that holds this prompt but no text after it has already answered:
    // there's nothing to send yet, and the screen can't do better. All it has
    // is older output and chrome, which once went out as the reply. An empty
    // answer reads as "Done". The screen is for a log with no record of the
    // prompt, where it's the only source there is.
    //
    // Nor is there anything to look into when the turn was stopped before it
    // wrote any: a dialog answered No, or Esc. The log says so itself.
    if (fromJsonl === undefined && !this._turnInterrupted(sessionKey)) {
      this._logNoReplyInLog(sessionKey, turnSession, !!markerNow, finalScreenText);
    }
    const { text: assistantResponse, sentEarlier } = splitDelivered(
      fromJsonl ?? (markerNow ? '' : replyFromScreen(finalScreenText)),
      getDeliveredProse(sessionKey),
    );
    clearDeliveredProse(sessionKey);

    const usage = this._refreshUsageFromJsonl(sessionKey);

    // If Claude Code's in-flight request died this turn it appended a
    // synthetic `isApiErrorMessage:true` record to the session log. The JSONL
    // readers above already filter that record out (so `assistantResponse` and
    // `usage` reflect the last *real* assistant turn, not the zeroed
    // synthetic), but we still need to surface the failure to the caller — a
    // silent successful return would fire "✅ Done" as if the turn succeeded.
    const botSession = sessionManager.getSession(sessionKey);
    if (botSession?.claudeSessionId) {
      const apiError = readLastApiErrorFromJsonl(botSession.workingDirectory, botSession.claudeSessionId);
      if (apiError) throw new ClaudeApiError(apiError);
    }

    const nextPromptSuggestion = await this._awaitPromptSuggestion(sessionKey);

    // Did a compaction land this turn? A newer compact_boundary than the one we
    // saw at submit time means yes. `/compact` writes no assistant prose, so
    // `assistantResponse` would otherwise be the *previous* turn's reply scraped
    // back out of the JSONL — the "I get the same response again" symptom. For a
    // manual compact we replace that stale text with a real confirmation; for an
    // auto-compaction that rode along with a normal turn we keep the assistant's
    // reply and just attach the notification via `compaction`.
    const postCompact = this._readLastCompaction(sessionKey);
    const compactedThisTurn =
      !!postCompact && postCompact.timestampMs > compactionBeforeMs;
    const isManualCompact = isNativeCompactCommand(message);

    let text = assistantResponse;
    // `/rewind` writes nothing to the log. What it did is known from the
    // dialog the relay answered for it, and that is the reply.
    if (turnSession?.rewound) {
      const report = await this._rewindReport(turnSession, turnSession.rewound);
      turnSession.rewound = null;
      text = text ? `${report}\n\n${text}` : report;
    }
    let compaction: { trigger: 'manual' | 'auto'; preTokens: number } | undefined;
    if (compactedThisTurn && postCompact) {
      compaction = { trigger: postCompact.trigger, preTokens: postCompact.preTokens };
      if (isManualCompact) {
        text = formatCompactionConfirmation(postCompact);
        // The confirmation text already carries the token detail; drop the
        // separate generic notification so the user gets one clean message.
        compaction = undefined;
      }
    } else if (isManualCompact) {
      // Command ran but no boundary was recorded — Claude Code skips compaction
      // when the context is already small. Say so instead of echoing stale text.
      text = 'ℹ️ Nothing to compact — the context is already small enough.';
    }

    // `/rename` named the session, and the chat's topic is the same name.
    const renamed = renamedTo(message, text);
    if (renamed) setSessionTopic(sessionKey, renamed);

    return {
      text,
      ...(sentEarlier ? { sentEarlier } : {}),
      toolsUsed: [], // PTY provider does not have tool usage information
      usage,
      ...(compaction ? { compaction } : {}),
      ...(nextPromptSuggestion ? { nextPromptSuggestion } : {}),
    };
  }

  /** Newest compaction boundary on disk for this session, if any. */
  private _readLastCompaction(sessionKey: string): CompactionInfo | undefined {
    const botSession = sessionManager.getSession(sessionKey);
    if (!botSession?.claudeSessionId) return undefined;
    return readLastCompactionFromJsonl(botSession.workingDirectory, botSession.claudeSessionId);
  }


  /**
   * After end-of-turn extraction completes, poll the xterm buffer briefly
   * for Claude Code's ghost-text prompt suggestion. The probe showed it
   * arrives within ~500ms of the last byte; we already waited
   * POST_STOP_SETTLE_MS (200ms) before reaching here, so a single fast poll
   * with a short cap is plenty. Returns null when:
   *   - the chat hasn't opted in (we never set the env var, so claude won't
   *     have generated one)
   *   - the suggestion didn't arrive within the deadline (rate limit, growth-
   *     book gate off, API error during speculation, etc.)
   *   - the input box is showing the deterministic "Try ..." placeholder
   */
  private async _awaitPromptSuggestion(sessionKey: string): Promise<string | null> {
    if (!isSuggestionsEnabled(sessionKey)) return null;
    const session = this.sessions.get(sessionKey);
    if (!session) return null;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const found = scrapePromptSuggestion(session.xterm);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  }

  /**
   * Read the last assistant turn's full text from the JSONL session log.
   * Returns undefined when there's no session yet or the log hasn't been
   * written — sendToAgent falls back to screen scrape in that case.
   */
  private _readAssistantResponseFromJsonl(sessionKey: string): string | undefined {
    const botSession = sessionManager.getSession(sessionKey);
    if (!botSession?.claudeSessionId) return undefined;
    return readLastAssistantTurnText(botSession.workingDirectory, botSession.claudeSessionId);
  }

  /** Whether the session's log ends on a turn that was stopped (see readTurnInterrupted). */
  private _turnInterrupted(sessionKey: string): boolean {
    const botSession = sessionManager.getSession(sessionKey);
    return !!botSession?.claudeSessionId
      && readTurnInterrupted(botSession.workingDirectory, botSession.claudeSessionId);
  }

  /**
   * Record why a finished turn had no reply text in the log. This can't be
   * worked out afterwards: whether Stop had arrived separates a turn that
   * ended without text from one the bot ended before the text was written,
   * and the log and screen have both moved on by the next look.
   */
  private _logNoReplyInLog(
    sessionKey: string, session: PtySession | undefined, logHasPrompt: boolean, screenText: string,
  ): void {
    const botSession = sessionManager.getSession(sessionKey);
    const logTail = botSession?.claudeSessionId
      ? describeLogTail(botSession.workingDirectory, botSession.claudeSessionId, NO_REPLY_LOG_RECORDS)
      : [];
    const elapsed = session ? `${Math.round((Date.now() - session.submitTimeMs) / 1000)}s` : 'unknown';
    console.warn(
      `[PtyProvider] ${sessionKey}: no reply text in the log ${elapsed} after submitting `
      + `(stop received: ${session?.stopReceived ?? 'unknown'}, tools in flight: ${session?.inflightTools ?? 'unknown'}, `
      + `log has this prompt: ${logHasPrompt}) — ${logHasPrompt ? 'sending an empty reply' : 'reading the reply off the screen'}`,
    );
    console.warn(
      `[PtyProvider] ${sessionKey}: last log records:\n`
      + (logTail.length ? logTail.map((l) => `  | ${l}`).join('\n') : '  | (none)'),
    );
    console.warn(
      `[PtyProvider] ${sessionKey}: last screen lines:\n`
      + tailLines(screenText, STUCK_SCREEN_LINES).map((l) => `  | ${l.trimEnd()}`).join('\n'),
    );
  }

  /** What a slash command answered with, from the records it wrote after `fromByte`. */
  private _readCommandReply(sessionKey: string, fromByte: number): string | undefined {
    const botSession = sessionManager.getSession(sessionKey);
    if (!botSession?.claudeSessionId) return undefined;
    return readCommandReply(botSession.workingDirectory, botSession.claudeSessionId, fromByte);
  }

  /** {@link _readCommandReply} for a command that moved claude to another session: what it wrote there since `sinceMs`. */
  private _readCommandReplySince(sessionKey: string, sinceMs: number): string | undefined {
    const botSession = sessionManager.getSession(sessionKey);
    if (!botSession?.claudeSessionId) return undefined;
    return readCommandReplySince(botSession.workingDirectory, botSession.claudeSessionId, sinceMs);
  }

  /**
   * Tail the active session's JSONL log for the most recent usage block and
   * cache it. Falls back to undefined if claude hasn't written a usage record
   * yet (very first turn, or pre-existing session without compatible records).
   * There is no cost figure in it. Claude doesn't write pricing into the log;
   * the long-lived TUI process knows its own running total, but the only way
   * to that number is typing `/cost` into it and scraping the screen, which
   * is what the /cost command does, and on a subscription that view reports
   * account limits with no session cost in it at all. Recomputing from a
   * pricing table here would be brittle instead of absent.
   */
  private _refreshUsageFromJsonl(sessionKey: string): AgentUsage | undefined {
    const botSession = sessionManager.getSession(sessionKey);
    if (!botSession?.claudeSessionId) return undefined;

    const snapshot = readLastUsageFromJsonl(botSession.workingDirectory, botSession.claudeSessionId);
    if (!snapshot) return undefined;

    const usage: AgentUsage = {
      inputTokens: snapshot.inputTokens,
      outputTokens: snapshot.outputTokens,
      cacheReadTokens: snapshot.cacheReadTokens,
      cacheWriteTokens: snapshot.cacheWriteTokens,
      // The bot runs claude with the user's 1m-context entitlement (the banner
      // reads "Opus 4.8 (1M context) · Claude Max"). Hardcoding 1_000_000 is
      // a reasonable default — the bot's % calculation just needs *some* sane
      // denominator.
      contextWindow: 1_000_000,
      numTurns: snapshot.numTurns,
      // Report what actually served the turn. If the log has no model on it,
      // say so rather than inventing one — claude picks its own default.
      model: snapshot.model
        || userPreferences.getModel(sessionKey)
        || 'Claude Code default',
      ...(snapshot.effort ? { effort: snapshot.effort } : {}),
    };
    this.usageCache.set(sessionKey, usage);
    return usage;
  }

  private async _runPtyTurn(sessionKey: string, prompt: string, options?: AgentOptions): Promise<string> {
    const session = this._getOrCreateSession(sessionKey, options);

    // Bind the in-flight options to claude's session_id so hook callbacks
    // dispatched by the IPC server can find the right AgentOptions to fire.
    // onClaudeStop is the Stop hook bridge — flips stopReceived and re-arms
    // the idle timer with the shorter settle window so we don't wait the
    // full IDLE_MS if no more chunks arrive after Stop fires.
    const activeTurn: ActiveTurn = {
      sessionKey,
      options: options ?? {},
      onClaudeStop: () => {
        session.stopReceived = true;
        if (session.endOfTurnResolver) {
          if (session.idleTimer) clearTimeout(session.idleTimer);
          session.idleTimer = setTimeout(() => this._checkEndOfTurn(session), POST_STOP_SETTLE_MS);
        }
      },
      onToolStart: () => { session.inflightTools++; },
      onToolEnd: () => {
        session.inflightTools = Math.max(0, session.inflightTools - 1);
        // A tool just completed — the screen may be about to update. If the
        // idle timer was waiting, reschedule it so we don't fire while output
        // is still settling.
        if (session.endOfTurnResolver && session.idleTimer) {
          clearTimeout(session.idleTimer);
          const idleMs = session.stopReceived ? POST_STOP_SETTLE_MS : IDLE_MS;
          session.idleTimer = setTimeout(() => this._checkEndOfTurn(session), idleMs);
        }
      },
    };
    registerActiveTurn(session.startedAs, activeTurn);
    // Kept past this turn: claude starts a turn of its own when a background
    // task reports back, and a tool it calls there — ask_user, send_file —
    // reaches the user in this chat.
    if (options?.telegramCtx) registerSessionChat(session.startedAs, sessionKey, options.telegramCtx);
    // Tell the monitor relay we're in a turn so it suppresses event posts
    // for assistant text that's being delivered through the normal pipeline.
    markTurnStart(sessionKey);
    // Start clean: a turn that died before its end-of-turn strip must not
    // leave a marker behind that eats the front of the next turn's reply.
    clearDeliveredProse(sessionKey);

    // Mid-turn abort. Two stages:
    //   1. Write Esc (0x1b) into the pty — claude code's TUI shortcut for
    //      "interrupt current generation and return to prompt".
    //   2. If Esc doesn't take effect within 2s (claude v2.1.143 sometimes
    //      ignores it during certain tool-use states), kill the pty outright.
    //      The next turn will respawn with --resume to restore conversation
    //      context from the JSONL log, so the user loses at most their place
    //      in the in-memory transcript — not the conversation itself.
    const abortSignal = options?.abortController?.signal;
    let abortKillTimer: NodeJS.Timeout | null = null;
    const abortHandler = () => {
      try { this._pressEscToInterrupt(session); } catch { /* pty already gone */ }
      abortKillTimer = setTimeout(() => {
        if (session.endOfTurnRejector) {
          console.warn('[PtyProvider] Esc did not interrupt within 2s, killing pty');
          try { session.term.kill(); } catch { /* already dead */ }
          // onExit handler will reject endOfTurnRejector and clear the map.
        }
      }, 2000);
    };
    if (abortSignal?.aborted) {
      // Pre-aborted (e.g. user hit /cancel before we even started writing). Skip
      // the whole pty round-trip and return whatever's currently on screen.
      unregisterActiveTurn(session.startedAs);
      return this._getScreenText(session);
    }
    abortSignal?.addEventListener('abort', abortHandler);

    session.inTurn = true;
    this._keep(sessionKey, session);
    try {
      if (await this._awaitReady(session, sessionKey, options, abortSignal) === 'aborted') {
        return this._getScreenText(session);
      }
      // A /btw has the keyboard until its panel is closed, an overlay command
      // until it is done. Taking it over is synchronous with the last look at
      // the lock, so a /btw that starts after this sees `typing` and waits.
      for (let lock = this.keyboardLocks.get(sessionKey); lock; lock = this.keyboardLocks.get(sessionKey)) await lock;
      if (abortSignal?.aborted) return this._getScreenText(session);
      session.typing = true;
      this._maybeRelayUpdateBanner(session, sessionKey);
      await this._typeHeldRename(session, sessionKey, prompt);
      await this._applyPermissionMode(session, sessionKey);
      await this._clearAfterEsc(session);

      // Baseline for the idle fallback: capture both wall-clock and the
      // session-log mtime now, so _checkEndOfTurn can tell whether claude has
      // actually produced output for *this* prompt (mtime advanced) or we're
      // looking at a no-op slash command (mtime unchanged → NO_JSONL_FALLBACK_MS
      // safety net).
      session.submitTimeMs = Date.now();
      session.jsonlMtimeAtSubmit = this._currentJsonlMtimeMs(sessionKey);
      session.jsonlSizeAtSubmit = this._currentJsonlSize(sessionKey);
      // Which turn the log ends on right now, so end-of-turn can prove our
      // prompt actually landed rather than trusting a bumped mtime.
      session.promptMarkerAtSubmit = this._currentPromptMarker(sessionKey);
      session.submittedSlashCommand = prompt.trimStart().startsWith('/');
      session.switchedThisTurn = null;
      session.rewound = null;

      // Submit handling for claude's TUI input editor:
      //
      // claude v2.1.143 integrated an Nvim-style multi-line editor (the
      // status bar shows "ctrl+g to edit in Nvim"). It uses a size/timing
      // heuristic to decide whether stdin is a paste vs typing, and on a
      // freshly-spawned PTY (where claude is still mid-init when our prompt
      // arrives) that heuristic occasionally folds the trailing \r into the
      // paste buffer instead of treating it as Enter — the prompt then sits
      // in the input box unsent, the model never runs, and the welcome
      // banner is what survives end-of-turn extraction.
      //
      // Three-part defence:
      //   1. Wrap the prompt in bracketed-paste markers (xterm DECSET 2004).
      //      Claude's editor parses them and strips them, so the model sees
      //      the same payload as before, but the END marker unambiguously
      //      closes the paste — the next byte (\r) is then a real keystroke.
      //   2. Echo-verify: poll the screen until the prompt provably reaches
      //      the editor — either its opening words appear in the input box,
      //      or claude collapses it into a `[Pasted text #N]` placeholder.
      //      Both prove claude's input loop consumed our bytes; the second is
      //      what a prompt of four or more lines always looks like.
      //   3. Retry loop: if echo-verify misses (claude's input loop wasn't
      //      receptive yet — happens on first-launch of a fresh PTY when
      //      ❯ is drawn before the editor is wired up), clear whatever the
      //      last attempt may have left in the box, wait a beat and write
      //      again. The welcome-banner guard in sendToAgent is the final
      //      safety net.
      const ECHO_CAP_MS = 2_000;
      const MAX_ATTEMPTS = 3;
      const RETRY_BACKOFF_MS = 750;
      let echoed = false;
      let pasteId: number | undefined;
      session.lastTypedPrompt = prompt;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        if (attempt > 0) {
          console.warn(`[PtyProvider] echo-verify miss on attempt ${attempt}/${MAX_ATTEMPTS}, retrying write`);
          await new Promise((r) => setTimeout(r, RETRY_BACKOFF_MS));
          // Empty the box first. A paste that landed too late to be seen is
          // still in the editor, and pasting on top of it would submit the
          // prompt twice over.
          await this._clearInputBox(session, prompt);
          await new Promise((r) => setTimeout(r, CLEAR_SETTLE_MS));
        }
        // Snapshot after the clear: echo-verify proves the prompt landed by
        // what this write *added* to the screen, and the clear is the last
        // thing to change it beforehand.
        const screenBefore = this._getScreenText(session);
        session.term.write(`\x1b[200~${prompt}\x1b[201~`);
        ({ echoed, pasteId } = await this._waitForPromptEcho(
          session, prompt, ECHO_CAP_MS, screenBefore,
        ));
        if (echoed || abortSignal?.aborted) break;
      }
      // /cancel landed while the text was going in. It hasn't been submitted, so
      // it needn't be: Enter would hand claude the very prompt just cancelled.
      if (abortSignal?.aborted) {
        session.boxMayHold = undefined;
        await this._clearInputBox(session, prompt);
        return this._getScreenText(session);
      }
      // Enter only once the text is provably in the editor. Writing it anyway
      // was how a swallowed paste turned into a keypress: whatever had focus
      // took the \r, and when that was a dialog it answered it — measured
      // against a live pty, a prompt pasted at `/model` and followed by \r
      // selected the highlighted row and saved it. A prompt that did not land
      // is a prompt to report, not one to punctuate.
      if (!echoed) {
        // Say what the screen actually looked like. Every attempt reports the
        // same sentence to the user, and on its own it names nothing that
        // would tell one cause from another — a prompt claude collapsed and
        // we failed to recognise, a dialog that ate the paste, an editor not
        // yet wired up. Three days of this failing daily produced logs that
        // could not distinguish them, so the screen goes in the log before
        // the box is cleared.
        const screenAtFailure = this._getScreenText(session);
        const seen = pastePlaceholders(screenAtFailure)
          .map((pl) => `#${pl.id}+${pl.lines}`).join(' ') || 'none';
        console.warn(
          `[PtyProvider] echo-verify gave up: wanted needle ${JSON.stringify(promptNeedle(prompt))}`
          + ` in the input box, or a paste placeholder with an id new since the write`
          + ` (we sent ${pasteLineCount(prompt)} lines);`
          + ` box held ${JSON.stringify(inputBoxText(screenAtFailure) ?? null)};`
          + ` placeholders on screen: ${seen}`,
        );
        console.warn(
          `[PtyProvider] screen at failure:\n${
            tailLines(screenAtFailure, 16).join('\n')}`,
        );
        // Leave the editor as we found it. Anything the failed attempts did
        // land would otherwise sit in the box and ride along with whatever
        // the user sends next.
        await this._clearInputBox(session, prompt);
        throw new UndeliveredError(
          "Claude Code's input box didn't take your message, so nothing was sent. "
          + 'Please send it again.',
        );
      }
      session.submittedPasteId = pasteId;
      session.term.write('\r');
      this._startStream(session, sessionKey);
      await this._confirmSubmitted(session, sessionKey, prompt, abortSignal);
      // The prompt is in; a /btw may type alongside the turn from here.
      session.typing = false;

      // From here until the turn ends, a dialog can open with nobody holding
      // these arguments — the end-of-turn timer is all that's watching.
      session.turnRelay = { sessionKey, options };
      return await this._awaitEndOfTurn(session);
    } finally {
      session.inTurn = false;
      session.typing = false;
      this._stopStream(session);
      session.turnRelay = null;
      if (abortKillTimer) clearTimeout(abortKillTimer);
      abortSignal?.removeEventListener('abort', abortHandler);
      unregisterActiveTurn(session.startedAs);
      // Re-enable monitor-event relay; the turn pipeline is done forwarding.
      markTurnEnd(sessionKey);
      if (this.sessions.get(sessionKey) === session) this._keep(sessionKey, session);
    }
  }

  private _getOrCreateSession(sessionKey: string, options?: AgentOptions, ahead = false): PtySession {
    // closeAll has ended every claude; one started now would outlive the bot.
    if (this.closing) {
      throw new Error("TeleCoder is shutting down, so this didn't reach Claude. Send it again once it's back.");
    }
    const requiredCwd = resolveCwd(sessionKey);
    const executable = options?.executableOverride ?? CLAUDE_BIN;
    const existing = this.sessions.get(sessionKey);
    // A mode Claude Code moved to by itself (/plan, its own tool) is the
    // chat's, and decides which launch the chat needs as much as /mode does.
    if (existing) this._adoptPermissionMode(existing, sessionKey);
    const bypassLaunch = launchesBypassed(this._targetPermissionMode(sessionKey));
    if (existing) {
      if (existing.cwd === requiredCwd && existing.executable === executable
        && existing.userSetup === loadsUserSetup()
        && this._keepsLaunch(existing, sessionKey, bypassLaunch)
        && this._keepsBuild(existing, sessionKey)) {
        // Reuse the live pty so claude keeps prior turns in context.
        existing.lastUsedAt = Date.now();
        existing.onProgress = options?.onProgress;
        existing.onTip = options?.onTip;
        existing.onBackgroundHint = options?.onBackgroundHint;
        if (existing.idUnclaimed && !ahead) {
          existing.idUnclaimed = false;
          sessionManager.setClaudeSessionId(sessionKey, existing.claudeSessionId, options?.providerName);
        }
        return existing;
      }
      // Workspace or backend changed under us, the bot gained its first guest
      // (or lost its last), the chat moved into bypass or out of it, or an
      // update changed what claude is launched with since this pty started —
      // restart cleanly. The new claude resumes the session.
      this._cleanupSession(sessionKey);
    }

    // Resume the prior claude session if we have one on disk for this cwd.
    // Bot restarts (or any pty teardown) wipe the live process's in-memory
    // context, but `claude --resume <id>` replays the JSONL log so claude
    // picks up exactly where the previous turn left off. The id is preserved
    // across resumes, so our IPC routing key stays stable.
    const botSession = sessionManager.getSession(sessionKey);
    let priorId = botSession?.claudeSessionId;

    // A session one backend minted can't be resumed by another: DeepSeek via
    // CCR writes placeholder thinking-block signatures that the real Anthropic
    // API rejects with `400 Invalid signature in thinking block`. The switch
    // paths fork the session for us; this is the last-resort net for the ones
    // that didn't (legacy sessions, in-memory loss over a restart). A
    // mismatch abandons the old session id and starts fresh.
    const providerName = options?.providerName;
    if (priorId && providerName && botSession) {
      const owner = botSession.ownerProvider;
      const ownerMismatch = owner !== undefined && owner !== providerName;
      // No recorded owner (legacy / restarted): fall back to a content scan,
      // but only when resuming on real Anthropic — CCR/DeepSeek ignore sigs.
      const poisonedForAnthropic =
        owner === undefined &&
        providerName === 'claude' &&
        hasForeignThinkingSignatures(requiredCwd, priorId);
      if (ownerMismatch || poisonedForAnthropic) {
        console.warn(
          `[PtyProvider] Refusing cross-backend resume of ${priorId} ` +
            `(owner=${owner ?? 'unknown'}, now=${providerName}${poisonedForAnthropic ? ', foreign thinking signatures' : ''}); starting a fresh session.`,
        );
        sessionManager.startNewConversation(sessionKey);
        priorId = undefined;
      }
    }

    const resuming = !!(priorId && claudeSessionFileExists(requiredCwd, priorId));
    const claudeSessionId = resuming ? priorId! : randomUUID();
    // A new id is the bot session's from the first prompt on, not before.
    const idUnclaimed = !resuming && ahead;
    if (!resuming && !ahead) {
      sessionManager.setClaudeSessionId(sessionKey, claudeSessionId, providerName);
    }

    const userSetup = loadsUserSetup();
    const args = [
      // Only for a chat in bypass: the flag keeps bypass's rules in plan mode
      // too. Any other mode is reached by cycling from claude's own launch
      // mode (see launchesBypassed and _applyPermissionMode).
      ...(bypassLaunch ? ['--dangerously-skip-permissions'] : []),
      ...(resuming ? ['--resume', claudeSessionId] : ['--session-id', claudeSessionId]),
      ...this._launchArgs(sessionKey, claudeSessionId, userSetup),
    ];

    const term = spawnPty(executable, args, {
      name: 'xterm-256color',
      cols: COLS,
      rows: ROWS,
      cwd: requiredCwd,
      env: this._launchEnv(sessionKey, claudeSessionId),
    });

    const xterm = new Terminal({
      cols: COLS,
      rows: ROWS,
      scrollback: 1000,
      allowProposedApi: true,
    });

    const session: PtySession = {
      ...newSessionState(),
      onProgress: options?.onProgress,
      onTip: options?.onTip,
      onBackgroundHint: options?.onBackgroundHint,
      awaitingResumeReplay: resuming,
      idUnclaimed,
      term,
      xterm,
      cwd: requiredCwd,
      executable,
      userSetup,
      bypassLaunch,
      launch: this._launchNow(sessionKey, executable, userSetup),
      outdated: false,
      claudeSessionId,
      startedAs: claudeSessionId,
    };

    this._wire(sessionKey, session);
    return session;
  }

  /** Make a claude the chat's: follow its output and its exit from here on. */
  private _wire(sessionKey: string, session: PtySession): void {
    const { term } = session;
    term.onData((chunk: string) => this._onData(session, chunk));

    term.onExit(({ exitCode, signal }) => {
      // Not when the bot is shutting down: the turn ends with it, as it always
      // has, rather than as an error posted to the chat on the way out.
      if (session.endOfTurnRejector && !this.closing) {
        session.endOfTurnRejector(new Error(`claude exited (code=${exitCode}, signal=${signal}) mid-turn`));
      }
      // Identity check: /clear or a workspace switch synchronously kills
      // this term, removes us from the map, and may immediately spawn a
      // replacement at the same sessionKey. By the time *this* late onExit
      // fires, the replacement is the live session — don't wipe it out.
      watchUnregister(sessionKey, session.xterm);
      if (this.sessions.get(sessionKey) === session) {
        this.sessions.delete(sessionKey);
        unregisterSessionChat(session.startedAs);
        forgetSessionAliases(session.startedAs);
        // claude went down on its own — a crash, an OOM kill — so nothing has
        // been through _cleanupSession. Its background tasks went with it, and
        // the respawn reports them stopped by task id alone, which the relay
        // can't match to what it armed: left in place they'd count as running
        // for good.
        teardownMonitorRelay(sessionKey);
        forgetWakeups(sessionKey);
      }
    });

    this.sessions.set(sessionKey, session);
    watchRegister(sessionKey, session.cwd, session.xterm);
    this._keep(sessionKey, session);
  }

  /** The arguments every claude of this chat gets, new or resumed, whatever its mode. */
  private _launchArgs(sessionKey: string, claudeSessionId: string, userSetup: boolean): string[] {
    const ipcPort = getIpcPort();
    const settingsJson = buildSettingsJson(ipcPort);
    const mcpConfigJson = buildMcpConfigJson(buildMcpEnv({
      TELECODER_IPC_PORT: String(ipcPort),
      [IPC_STARTED_AS_ENV]: claudeSessionId,
      // Workspace root for the MCP subprocess (used by list_projects). This is
      // the top-level dev directory (`config.WORKSPACE_DIR`), NOT the current
      // project cwd — list_projects needs to enumerate sibling projects.
      TELECODER_WORKSPACE_ROOT: getWorkspaceRoot(),
    }));

    // /effort and /model are per-thread preferences the CLI accepts as flags.
    // They can only be applied at spawn, so changing either tears the pty down
    // (see handleEffort / handleModelCommand) to force a respawn — context
    // survives because the next spawn resumes the same session id.
    const effort = userPreferences.getEffort(sessionKey);
    const model = userPreferences.getModel(sessionKey);

    return [
      ...(effort ? ['--effort', effort] : []),
      ...(model ? ['--model', model] : []),
      // The account's own Claude Code setup (~/.claude, its MCP servers and
      // connectors) comes along as it does in a terminal, unless the bot has
      // guests: these are the flags that keep it out, or none. See
      // loadsUserSetup.
      ...userSetupIsolationArgs(userSetup),
      // Our hooks, and the two settings pinned for the sake of the terminal
      // driving (see buildSettingsJson). The flag tier outranks the others.
      '--settings', settingsJson,
      // Spawn our standalone MCP server as a stdio subprocess, beside
      // whatever EXTRA_MCP_CONFIG names.
      '--mcp-config', mcpConfigJson,
      // Make our MCP tools discoverable to claude. Without this the tool
      // names appear in claude's deferred-tools list but claude often picks
      // WebFetch/Bash for the same task because the deferred listing has
      // no descriptions. The same note says a message arriving inside
      // <pasted_content> tags is still the user's own (PASTED_MESSAGE_NOTE).
      '--append-system-prompt', buildPtySystemPromptNote(),
      // AskUserQuestion is not on this list any more. It was while a dialog
      // had nobody to answer it and froze its turn; its dialog now reaches
      // the chat through the relay like any other (modal-relay.ts), tabs,
      // checkboxes and typed answers included.
      //
      // CronCreate is blocked: /loop with an interval, telecoder_loop and
      // telecoder_schedule run on the bot's own scheduler, which outlives a
      // restart. ScheduleWakeup, the self-paced /loop, is left on; see
      // NATIVE_SCHEDULING_BLOCKED. TELECODER_ALLOW_NATIVE_SCHEDULING=1 keeps
      // CronCreate on as well.
      //
      // RemoteTrigger is not on this list any more. It manages scheduled
      // tasks that run in Anthropic's cloud, which is all Claude Code's
      // /schedule does, and such a task was never going to fire in this
      // process or report to this chat: it runs with the terminal closed.
      // Blocking it kept /schedule from working and bought nothing.
      ...(legacyEnv('ALLOW_NATIVE_SCHEDULING') === '1'
        ? []
        : ['--disallowedTools', NATIVE_SCHEDULING_BLOCKED.join(',')]),
    ];
  }

  /** The environment every claude of this chat gets. */
  private _launchEnv(sessionKey: string, claudeSessionId: string): NodeJS.ProcessEnv {
    // Five minutes past the question timeout, and never under the 15 min it
    // has always been, so the bot's own question timer is the one that fires.
    const mcpCallMs = String(Math.max(15 * 60 * 1000, questionTimeoutMs() + 5 * 60 * 1000));
    return {
      ...envWithoutParentSession(),
      TERM: 'xterm-256color',
      // The IPC server's token, for the hooks and the MCP subprocess (which
      // inherits claude's env). Here and nowhere in `args`, which `ps` shows.
      [IPC_TOKEN_ENV]: getIpcToken(),
      // The session this claude starts in, for its hooks to say which
      // claude they ran in once Claude Code has moved it to another one.
      [IPC_STARTED_AS_ENV]: claudeSessionId,
      // Belt and braces alongside the stripped markers above: whatever else
      // the bot inherited, this pty must write its session log — the bot has
      // no other way to read the model's reply.
      CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: '1',
      // Claude code's default MCP tool-call timeout is 60s. telecoder_ask_user
      // long-polls for up to QUESTION_TIMEOUT_MINUTES waiting on a Telegram
      // button tap; without this override claude aborts the call at 60s,
      // fires postToolUseFailure with an empty tool_response (rendered as
      // "(no output)" in the action log), and the model gives up on the tool.
      MCP_TOOL_TIMEOUT: mcpCallMs,
      // And claude (2.1.311 at least) moves an MCP call still running after
      // 120s to the background, and the turn goes on without it: a question
      // left unanswered for two minutes ended its turn there, its answer to
      // come back later as a task notification. Not before the call would
      // time out. A time rather than 0, which would also stop claude moving
      // a call aside when a message arrives mid-call, to let it through.
      CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: mcpCallMs,
      // Suppress claude's "How is Claude doing this session?" feedback
      // survey. It renders as plain text in the PTY ("1: Bad  2: Fine ..."),
      // which has no clickable buttons in Telegram and just clutters the
      // chat — there's no real user at a TUI to respond.
      CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
      // Keep claude on its classic renderer. Every reader of this screen —
      // the input box, the spinner, the dialogs — is built for it, and
      // 2.1.310 can switch a launch to its fullscreen one without being
      // asked: an upsell trial, a fresh install or a remote feature gate
      // all turn it on. Fullscreen draws on the alternate screen, puts a
      // dialog in a pane of its own, and makes `/mcp`'s tool list taller
      // than the dialog parser reads, so a probe pty that came up that way
      // was offered "Enter — select" on a list whose cursor it couldn't
      // see. Claude checks this ahead of every one of those switches.
      CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1',
      // Enable Claude Code's speculative next-prompt feature when the chat
      // has opted in. Suggestion is rendered as ghost text in the input box;
      // the scraper picks it up at end-of-turn (see prompt-suggestion-scraper).
      // Spawn-time only — toggling /suggestions mid-session has no effect
      // until the PTY is respawned.
      ...(isSuggestionsEnabled(sessionKey) ? { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '1' } : {}),
    };
  }

  /** What a claude of this chat would be launched with now. See launchFingerprint. */
  private _launchNow(sessionKey: string, executable: string, userSetup: boolean): string {
    return launchFingerprint(executable, this._launchArgs(sessionKey, '', userSetup), this._launchEnv(sessionKey, ''), MCP_SERVER_JS);
  }

  private _onData(session: PtySession, chunk: string) {
    session.lastChunkAt = Date.now();
    session.xterm.write(chunk);
    watchData(session.xterm, chunk);

    // Mirror Claude Code's live spinner tip into the Telegram status line.
    // The tip is drawn in place at the bottom of the TUI — scrape it directly
    // and only fire when it actually changes (including when it clears to null).
    if (session.onTip) {
      const tip = scrapeTip(session.xterm);
      if (tip !== session.lastTip) {
        session.lastTip = tip;
        session.onTip(tip);
      }
    }

    // The same for the line that offers to move a running command to the
    // background: the chat's status line carries it while Claude Code's does.
    if (session.onBackgroundHint) {
      const offered = scrapeBackgroundHint(session.xterm) !== null;
      if (offered !== session.lastBackgroundHint) {
        session.lastBackgroundHint = offered;
        session.onBackgroundHint(offered);
      }
    }

    if (session.endOfTurnResolver) {
      if (session.idleTimer) clearTimeout(session.idleTimer);
      const idleMs = session.stopReceived ? POST_STOP_SETTLE_MS : IDLE_MS;
      session.idleTimer = setTimeout(() => this._checkEndOfTurn(session), idleMs);
    }
  }

  private _checkEndOfTurn(session: PtySession) {
    if (!session.endOfTurnResolver) return;

    const idleMs = session.stopReceived ? POST_STOP_SETTLE_MS : IDLE_MS;
    const sinceLast = Date.now() - session.lastChunkAt;
    const isIdle = sinceLast >= idleMs;

    // A /btw panel can cover the input box and read as a dialog, and it hides
    // the interrupt hint the idle path goes by. Its keys are the /btw's to
    // press, and the turn is still running under it.
    if (session.btwOpen) {
      session.idleTimer = setTimeout(() => this._checkEndOfTurn(session), idleMs);
      return;
    }
    // Ahead of the in-flight guard below, deliberately: claude asks for
    // permission *inside* a tool call, so inflightTools is >0 for exactly the
    // dialogs this catches, and checking after it would never see one.
    if (isIdle && !session.relayingModal
      && blockingModal(this._getScreenText(session), screenMarks(session.xterm))) {
      this._relayMidTurn(session);
      session.idleTimer = setTimeout(() => this._checkEndOfTurn(session), idleMs);
      return;
    }
    // The relay still has the dialog in hand. That holds for a moment after
    // the dialog has gone from the screen too: a `/rewind` leaves a prompt in
    // the input box for the relay to take out, and a turn handed back before
    // then would have the next message typed onto the end of it.
    if (session.relayingModal) {
      session.idleTimer = setTimeout(() => this._checkEndOfTurn(session), idleMs);
      return;
    }

    // Stop hook fired → Stop itself is the authoritative end-of-turn signal,
    // we just wait for a brief settle. Otherwise fall back to the idle path:
    // pty quiet for IDLE_MS, the input prompt is back on screen, AND claude
    // has either written something to the JSONL log since we submitted
    // (model turns, /compact, /clear all do) or we've waited
    // NO_JSONL_FALLBACK_MS to cover purely-TUI slash commands like /cost.
    // The JSONL-mtime gate replaces an older bullet-count check that hung
    // indefinitely on /compact because compaction renders no `●` glyph.
    const jsonlMtime = this._lookupJsonlMtime(session);
    const sawJsonlActivity = jsonlMtime > session.jsonlMtimeAtSubmit;
    const sinceSubmit = Date.now() - session.submitTimeMs;
    const claudeProducedSomething = sawJsonlActivity || sinceSubmit >= NO_JSONL_FALLBACK_MS;
    // Idle plus a visible prompt is not end-of-turn. The glyph is drawn for
    // the whole turn, so all that separates a finished turn from a paused one
    // is how long the pty has been quiet — and a turn long enough to pause
    // past the idle window reads as finished. A 51-minute turn was handed
    // back that way: the queue moved on and pushed the next message into a
    // claude still working on the previous one, which then sat in the
    // readiness wait until its ceiling ran out. The interrupt hint is on
    // screen for exactly as long as there is a generation to interrupt. Stop
    // stays authoritative — it fires at the real end of the turn — and
    // MAX_TURN_MS remains the backstop for a turn neither path resolves.
    const stillGenerating = isGenerating(this._getScreenText(session));

    // A dialog we just answered is claude resuming, not claude finishing, and
    // for a moment the two are indistinguishable on screen. Hold the idle path
    // off until claude proves which it is, bounded so a dialog whose answer
    // genuinely did end the turn still resolves. Stop stays authoritative: it
    // fires at the real end of a turn, so it is never worth waiting past.
    const resume = dialogResumeState(session.dialogAnsweredAt, {
      generating: stillGenerating,
      inflightTools: session.inflightTools,
      now: Date.now(),
      graceMs: DIALOG_RESUME_GRACE_MS,
    });
    session.dialogAnsweredAt = resume.answeredAt;
    const resumingAfterDialog = resume.resuming;

    const hold = turnHold({
      stopReceived: session.stopReceived,
      inflightTools: session.inflightTools,
      isIdle,
      hasInputBox: this._hasInputBox(session),
      stillGenerating,
      claudeProducedSomething,
      resumingAfterDialog,
      stopWaitOver: sinceLast >= STOP_WAIT_MS,
      // A slash command fires no Stop and writes no end to the log.
      turnEndedInLog: () => session.submittedSlashCommand || readTurnEnded(session.cwd, session.claudeSessionId),
      turnInterruptedAtDialog: () => session.dialogClosedThisTurn
        && readTurnInterrupted(session.cwd, session.claudeSessionId),
    });
    // A refused tool never reports back: its count goes with the turn.
    if (hold === null && session.inflightTools > 0 && !session.stopReceived) session.inflightTools = 0;

    // A count that outlived its Stop is a lost hook, not a live tool. Say so:
    // silence here is what made a two-hour hang look like a long turn.
    if (session.stopReceived && session.inflightTools > 0) {
      console.warn(
        `[PtyProvider] ${session.claudeSessionId}: Stop fired with ${session.inflightTools} tool(s) `
        + 'still counted as open — a PostToolUse hook was lost; trusting Stop',
      );
      session.inflightTools = 0;
    }

    if (hold === null) {
      const resolved = session.endOfTurnResolver;
      session.endOfTurnResolver = null;
      session.endOfTurnRejector = null;
      if (session.hardTimer) clearTimeout(session.hardTimer);
      resolved(this._getScreenText(session));
    } else {
      // If we're only waiting on NO_JSONL_FALLBACK_MS, re-arm just past the
      // deadline so a no-op slash command doesn't sit on an idle timer that
      // only re-fires when the pty produces another chunk.
      const idleRemaining = Math.max(stillGenerating ? GENERATING_RECHECK_MS : 50, idleMs - sinceLast);
      const fallbackRemaining = claudeProducedSomething
        ? Infinity
        : Math.max(50, NO_JSONL_FALLBACK_MS - sinceSubmit);
      // Waiting on claude to resume is its own cadence: the pty is quiet by
      // definition here, so idleRemaining has already collapsed to its floor
      // and would otherwise spin this check every 50ms for the whole window.
      const wait = hold === 'resuming'
        ? DIALOG_RESUME_POLL_MS
        : hold === 'tools' || hold === 'stop'
          ? idleMs
          : Math.min(idleRemaining, fallbackRemaining);
      session.idleTimer = setTimeout(() => this._checkEndOfTurn(session), wait);
    }
  }

  /** Identity of the last user prompt in the active session's log, if any. */
  private _currentPromptMarker(sessionKey: string): UserPromptMarker | undefined {
    const botSession = sessionManager.getSession(sessionKey);
    if (!botSession?.claudeSessionId) return undefined;
    return readLastUserPromptMarker(botSession.workingDirectory, botSession.claudeSessionId);
  }

  /** Cheap fs.stat on the active session's JSONL log; 0 if not on disk yet. */
  private _currentJsonlMtimeMs(sessionKey: string): number {
    const botSession = sessionManager.getSession(sessionKey);
    if (!botSession?.claudeSessionId) return 0;
    return sessionJsonlMtimeMs(botSession.workingDirectory, botSession.claudeSessionId);
  }

  /** Size in bytes of the active session's JSONL log; 0 if not on disk yet. */
  private _currentJsonlSize(sessionKey: string): number {
    const botSession = sessionManager.getSession(sessionKey);
    if (!botSession?.claudeSessionId) return 0;
    return sessionJsonlSize(botSession.workingDirectory, botSession.claudeSessionId);
  }

  private _lookupJsonlMtime(session: PtySession): number {
    return sessionJsonlMtimeMs(session.cwd, session.claudeSessionId);
  }

  private _hasInputBox(session: PtySession): boolean {
    return hasInputBox(this._getScreenText(session));
  }

  /**
   * Find a dialog the end-of-turn timer cannot: one on a screen that stands
   * still while the pty goes on writing.
   *
   * That timer runs once the pty has been silent for IDLE_MS, and every chunk
   * pushes it out again. A permission dialog over a collapsed call is never
   * silent that long: the call's `●` blinks about every 0.6 seconds for as
   * long as the dialog waits (see screenSignature), so the dialog was relayed
   * only when two redraws happened to fall far enough apart, and otherwise sat
   * unseen while the turn ran to its ceiling. Stillness of what the screen
   * shows is the test the readiness wait already uses, for the same reason.
   *
   * Runs for the turn it was started for and stops with it. `_relayMidTurn`
   * is the same call the timer makes, and `relayingModal` keeps the two from
   * relaying one dialog twice.
   */
  private _watchForDialog(session: PtySession, turn: (text: string) => void): void {
    let signature: string | null = null;
    let stillSince = Date.now();
    const look = () => {
      if (session.endOfTurnResolver !== turn || !session.turnRelay) return;
      const screenText = this._getScreenText(session);
      const current = screenSignature(screenText);
      if (current !== signature) {
        signature = current;
        stillSince = Date.now();
      } else if (Date.now() - stillSince >= IDLE_MS && !session.relayingModal && !session.btwOpen
        && blockingModal(screenText, screenMarks(session.xterm))) {
        this._relayMidTurn(session);
      }
      setTimeout(look, DIALOG_WATCH_MS);
    };
    setTimeout(look, DIALOG_WATCH_MS);
  }

  private _awaitEndOfTurn(session: PtySession): Promise<string> {
    return new Promise((resolve, reject) => {
      // Intentionally NOT resetting xterm: the pty is shared across turns.
      // stopReceived MUST be reset — it's per-turn state and the previous turn
      // left it true. inflightTools should already be 0 at end-of-turn but
      // reset defensively in case a Pre→Post pair was skipped (e.g. claude
      // killed mid-tool).
      session.stopReceived = false;
      session.inflightTools = 0;
      // Per-turn, like stopReceived: a dialog answered in the previous turn
      // must not hold this one's first idle check off.
      session.dialogAnsweredAt = null;
      session.dialogClosedThisTurn = false;
      // Each turn gets a fresh Telegram status message (StreamState.tip starts
      // null), so clear lastTip to force a re-push of the current tip.
      session.lastTip = null;
      session.lastBackgroundHint = false;
      session.endOfTurnResolver = resolve;
      session.endOfTurnRejector = reject;
      session.idleTimer = setTimeout(() => this._checkEndOfTurn(session), IDLE_MS);
      this._watchForDialog(session, resolve);
      const startedAt = Date.now();
      let extended = false;
      const pastCap = () => {
        if (!session.endOfTurnRejector) return;
        if (isGenerating(this._getScreenText(session))) {
          if (!extended) {
            extended = true;
            console.log(
              `[PtyProvider] ${session.claudeSessionId}: turn past ${MAX_TURN_MS}ms and claude still working — `
              + `keeping it, checking again every ${TURN_RECHECK_MS}ms`,
            );
          }
          session.hardTimer = setTimeout(pastCap, TURN_RECHECK_MS);
          return;
        }
        const r = session.endOfTurnRejector;
        session.endOfTurnResolver = null;
        session.endOfTurnRejector = null;
        r(new Error(`turn exceeded ${Date.now() - startedAt}ms with claude no longer working`));
      };
      session.hardTimer = setTimeout(pastCap, MAX_TURN_MS);
    });
  }

  /**
   * Wait until claude is actually ready to receive a prompt: it isn't
   * generating, the input prompt glyph is on screen, and the render has stood
   * still for `idleMs`.
   *
   * Stillness rather than stdout-idle, because a working TUI never falls
   * silent: it redraws several times a second for as long as the turn lasts,
   * so waiting for quiet on a session that is mid-turn can only end in the
   * ceiling expiring. That is what cost a delivery ten minutes and then
   * blamed transcript replay for it. The input glyph doesn't separate the two
   * either; claude draws it throughout a turn. `isGenerating` reads the state
   * off the TUI's own chrome instead of guessing at it from the pipe.
   *
   * Three outcomes, because they need different answers:
   *  - `ready`: submit.
   *  - `busy`: claude is mid-turn and stayed there past BUSY_READY_CEILING_MS.
   *    The prompt was never the problem and a retry will behave the same until
   *    the turn ends.
   *  - `modal`: claude is asking something — a dialog is covering the input
   *    box. It will not clear on its own, so the caller relays it to the chat
   *    rather than waiting out a ceiling that cannot help.
   *  - `unready`: the input box never appeared. `capMs` bounds *silence* here
   *    and `ceilingMs` the wait as a whole, measured from when the TUI last
   *    stopped working — a session that spent twenty minutes on a turn hasn't
   *    used up its startup budget.
   *  - `aborted`: the user cancelled while we waited. Nothing was submitted,
   *    so the caller hands back the screen as it stands.
   *
   * The caller must not submit on anything but `ready` — a prompt written into
   * a TUI that isn't listening is lost silently, and the turn then resolves on
   * the previous turn's log.
   */
  private async _waitForReady(
    session: PtySession, sessionKey: string, idleMs: number, capMs: number, ceilingMs: number,
    abortSignal?: AbortSignal,
  ): Promise<'ready' | 'busy' | 'unready' | 'modal' | 'aborted'> {
    let waitingSince = Date.now();
    let generatingSince: number | null = null;
    let sawGenerating = false;
    let signature = screenSignature(this._getScreenText(session));
    // Anchored to the last chunk, not to now: nothing can have redrawn the
    // screen since then, so a pty that has sat at its prompt for an hour is
    // already still and submits immediately instead of waiting out `idleMs`
    // it has plainly served — or tripping the silence cap on the way there.
    let stillSince = session.lastChunkAt;
    // Back-to-back turns — a session driven from elsewhere, or one working
    // through its own background-task notifications — reset both budgets
    // below every time generation resumes, so bound the wait as a whole too.
    const hardDeadline = Date.now() + BUSY_READY_CEILING_MS + ceilingMs;

    for (;;) {
      // The wait can now outlast a turn, so /cancel has to reach it. The abort
      // handler has already written Esc at the pty; there is no prompt to
      // deliver on the other side of that.
      if (abortSignal?.aborted) return 'aborted';
      if (Date.now() >= hardDeadline) {
        console.warn(
          `[PtyProvider] ${sessionKey}: pty never came free within `
          + `${Math.round((BUSY_READY_CEILING_MS + ceilingMs) / 60_000)}m — not submitting into it`,
        );
        return sawGenerating ? 'busy' : 'unready';
      }
      // A /btw panel can cover the input box and read as a dialog, but it is
      // the /btw's to close, in a moment. The prompt waits for it here, and
      // for its lock before it types.
      if (session.btwOpen) {
        stillSince = Date.now();
        await new Promise((r) => setTimeout(r, READY_POLL_MS));
        continue;
      }
      const screenText = this._getScreenText(session);
      const current = screenSignature(screenText);
      if (current !== signature) {
        signature = current;
        stillSince = Date.now();
      }

      if (isGenerating(screenText)) {
        sawGenerating = true;
        if (generatingSince === null) {
          generatingSince = Date.now();
          console.warn(
            `[PtyProvider] ${sessionKey}: claude is mid-turn — holding this prompt until it finishes`,
          );
        }
        if (Date.now() - generatingSince >= BUSY_READY_CEILING_MS) {
          const busyFor = Math.round((Date.now() - generatingSince) / 60_000);
          console.warn(
            `[PtyProvider] ${sessionKey}: still generating after ${busyFor}m — not submitting into it`,
          );
          return 'busy';
        }
      } else {
        // The turn just ended: the screen is mid-redraw and the startup
        // budget starts from here, not from a wait spent watching it work.
        if (generatingSince !== null) {
          generatingSince = null;
          waitingSince = Date.now();
          stillSince = session.lastChunkAt;
        }
        if (Date.now() - stillSince >= idleMs) {
          if (hasInputBox(screenText)) return 'ready';
          // Settled on something that isn't the input box. A dialog is the
          // one case worth reporting separately: it will never clear on its
          // own, so waiting out the ceiling only delays telling someone.
          if (parseModal(screenText, screenMarks(session.xterm))) return 'modal';
        }

        const waited = Date.now() - waitingSince;
        const quiet = Date.now() - session.lastChunkAt;
        // Quiet this long with no input box is a stuck TUI, not a slow one.
        if (waited >= ceilingMs || quiet >= capMs) {
          console.warn(
            `[PtyProvider] ${sessionKey}: TUI not ready after ${Math.round(waited / 1000)}s `
            + `(quiet ${Math.round(quiet / 1000)}s, still ${Math.round((Date.now() - stillSince) / 1000)}s, `
            + `input box ${hasInputBox(screenText) ? 'open' : 'absent'}) — refusing to submit into it`,
          );
          // What it was stuck *on*, not merely that it was stuck. Without this
          // the log says "input box absent" and nothing else, and working out
          // that claude was sitting on a folder-trust prompt meant spawning
          // ptys by hand outside the bot to see the screen it had already
          // read. The tail is where a dialog's rows and footer live.
          console.warn(
            `[PtyProvider] ${sessionKey}: last screen lines:\n`
            + screenText.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim())
              .slice(-STUCK_SCREEN_LINES).map((l) => `  | ${l}`).join('\n'),
          );
          return 'unready';
        }
      }
      await new Promise((r) => setTimeout(r, READY_POLL_MS));
    }
  }

  /**
   * Wait for the input box, relaying a dialog to the chat if one is in the way.
   *
   * Wraps {@link _waitForReady} with the two things a caller always wants: the
   * right patience for a resuming pty, and an answer to `modal`. Throws with a
   * chat-ready message on every outcome that isn't a delivered prompt.
   */
  private async _awaitReady(
    session: PtySession, sessionKey: string, options: AgentOptions | undefined,
    abortSignal?: AbortSignal,
  ): Promise<'ready' | 'aborted'> {
    // A pty spawned with --resume is still replaying the transcript; give it
    // the patience that needs rather than pasting into a busy editor.
    const resuming = session.awaitingResumeReplay;
    const [idleMs, capMs, ceilingMs] = resuming
      ? [RESUME_SETTLE_IDLE_MS, RESUME_STARTUP_MAX_MS, RESUME_READY_CEILING_MS]
      : [IDLE_MS, STARTUP_MAX_MS, STARTUP_READY_CEILING_MS];

    // Every dialog in the way is relayed, one after another, for as long as
    // they keep coming. A prompt can be held behind a turn of claude's own —
    // one the bot let go of at a dialog, or one a background task started —
    // and that turn asks whatever it asks: permission for a command, then for
    // the next one. Someone at a terminal answers each as it opens, and so
    // does the chat. This used to stop at one relay per prompt and call a
    // second dialog a fault, which cost the message that was waiting.
    for (;;) {
      const verdict = await this._waitForReady(session, sessionKey, idleMs, capMs, ceilingMs, abortSignal);
      if (verdict === 'ready') {
        session.awaitingResumeReplay = false;
        await this._postPausedTurnReply(session, sessionKey, options);
        return 'ready';
      }
      if (verdict === 'aborted') return 'aborted';
      if (verdict === 'busy') throw new UndeliveredError(stillWorkingError());
      // A CLI that was never set up or signed in opens its first-run screens
      // instead of the input box. The theme picker and the login menu would
      // parse as dialogs, but relaying them only leads to a sign-in link and a
      // code prompt the chat can't complete — that wants the bot's machine.
      const setup = claudeSetupScreen(this._getScreenText(session));
      if (setup && (verdict === 'modal' || verdict === 'unready')) {
        console.warn(`[PtyProvider] ${sessionKey}: claude is at its ${setup} screen — not logged in or not set up`);
        throw new ClaudeNotLoggedInError(setup);
      }
      if (verdict === 'modal') {
        // Throws unless a key was actually pressed, in which case we go round
        // and wait for the input box the dialog was covering.
        await this._relayModal(session, sessionKey, options, 'before-prompt');
        continue;
      }
      // Leave awaitingResumeReplay set on failure: the replay is still the
      // thing we're waiting out, so the retry deserves the same patience.
      throw new UndeliveredError(resuming
        ? "Claude Code is still replaying this session's transcript and hasn't opened its input box, so your message wasn't delivered. That normally means the machine is under heavy load — please send it again in a minute."
        : "Claude Code's input box never appeared, so your message wasn't delivered. Please send it again.");
    }
  }

  /**
   * Make a mode Claude Code moved this chat's session to the chat's own, as
   * `/mode` would have. Returns the mode taken over, or null when there was
   * nothing to take over: no live claude, a screen that doesn't name a mode,
   * or a mode that is still the one the bot set.
   *
   * `/mode` calls this before it shows or changes anything, so its menu names
   * the mode the session is in and a choice made there is the newer one.
   */
  adoptPermissionMode(sessionKey: string): PermissionModeId | null {
    const session = this.sessions.get(sessionKey);
    return session ? this._adoptPermissionMode(session, sessionKey) : null;
  }

  /**
   * See modeClaudeChose for what counts as Claude Code's own move. It is saved
   * as the chat's choice so that it outlives the pty, which the idle reaper
   * and every restart replace without the chat seeing it.
   *
   * Not on a bot with guests. There `/mode` is an admin's and is a ceiling,
   * while `/plan` is anyone's to type and a dialog anyone's to answer: a
   * permission prompt offers "Yes, and switch to accept edits" to whoever taps
   * it. Such a bot keeps putting every turn in the admin's mode, as all bots
   * did before.
   */
  private _adoptPermissionMode(session: PtySession, sessionKey: string): PermissionModeId | null {
    if (hasGuestUsers()) return null;
    const target = this._targetPermissionMode(sessionKey);
    const moved = modeClaudeChose(
      session.appliedMode,
      parsePermissionMode(this._getScreenText(session)),
      target,
    );
    if (!moved) return null;
    userPreferences.setPermissionMode(sessionKey, moved);
    session.appliedMode = { mode: moved, target: moved };
    console.log(`[PtyProvider] ${sessionKey}: Claude Code moved to ${moved} mode — now this chat's mode`);
    return moved;
  }

  /** The mode this chat's turns run in: its /mode choice, or the default. */
  private _targetPermissionMode(sessionKey: string): PermissionModeId {
    return userPreferences.getPermissionMode(sessionKey) ?? defaultPermissionMode();
  }

  /**
   * Whether a live pty's launch still fits the chat's mode, or may stand
   * anyway. A chat that moved into bypass or out of it needs a claude launched
   * the other way (launchesBypassed), and a new one resumes the conversation.
   *
   * Not over background work. A task, Monitor, wake-up or shell of this
   * claude's would die with it, and a mode change is no reason to cut one
   * off. The old claude stays: leaving bypass, the turn still runs in the
   * mode chosen, as every turn did before, with plan mode not stopping edits;
   * entering it, bypass is not in that claude's cycle and the turn says so
   * (_applyPermissionMode). The next turn after the work is done switches.
   */
  private _keepsLaunch(session: PtySession, sessionKey: string, bypassLaunch: boolean): boolean {
    if (session.bypassLaunch === bypassLaunch) return true;
    if (hasBackgroundWork(sessionKey, session.term.pid)) {
      console.log(
        `[PtyProvider] ${sessionKey}: the chat's mode wants a claude launched `
        + `${bypassLaunch ? 'with' : 'without'} bypass, but this one has background work — keeping it`,
      );
      return true;
    }
    console.log(
      `[PtyProvider] ${sessionKey}: the chat's mode wants a claude launched `
      + `${bypassLaunch ? 'with' : 'without'} bypass — starting a new one`,
    );
    return false;
  }

  /**
   * Whether a claude that outlived an update may stay for this turn. One this
   * build would launch differently is replaced, and the new one resumes the
   * conversation, but not over background work, which would die with it.
   */
  private _keepsBuild(session: PtySession, sessionKey: string): boolean {
    if (!session.outdated || hasBackgroundWork(sessionKey, session.term.pid)) return true;
    console.log(`[PtyProvider] ${sessionKey}: this claude was launched before an update or a change of settings — starting a new one`);
    return false;
  }

  /**
   * Put the session in this chat's mode, before anything is submitted.
   *
   * Only bypass is a launch flag (see launchesBypassed). Every other mode is
   * reached by pressing shift+tab from the mode claude launched in, and read
   * back from the indicator after each press.
   *
   * A chosen mode and the default fail differently, which is the whole reason
   * the two are tracked separately here. A choice is a constraint: every mode
   * other than bypass asks claude to check in more often, so running the turn
   * in whatever the session happens to be in would hand it more freedom than
   * the chat allowed, and refusing is the safer failure. The default is a
   * preference — falling back to the launch mode is exactly what every turn
   * did before this existed, so it is worth a log line and nothing more.
   */
  private async _applyPermissionMode(session: PtySession, sessionKey: string): Promise<void> {
    // A mode Claude Code moved to itself since the last turn is the chat's
    // mode from here on, not one to undo.
    this._adoptPermissionMode(session, sessionKey);
    const chosen = userPreferences.getPermissionMode(sessionKey);
    const target = this._targetPermissionMode(sessionKey);
    // Bypass is not in this claude's cycle, and _keepsLaunch kept it for its
    // background work. Cycling would only leave it in some other mode.
    if (launchesBypassed(target) && !session.bypassLaunch) {
      throw new Error(
        'Bypass needs Claude Code restarted, and it still has background work running, '
        + "which a restart would stop. So your message wasn't sent. Send it again once "
        + 'that work is done, or pick another mode with /mode.',
      );
    }

    const pty: ModePty = {
      write: (data) => session.term.write(data),
      screen: () => this._getScreenText(session),
    };
    const outcome = await ensurePermissionMode(pty, target);
    const label = permissionModeInfo(target).label;

    if (outcome.kind === 'already') {
      session.appliedMode = { mode: target, target };
      return;
    }
    if (outcome.kind === 'switched') {
      session.appliedMode = { mode: target, target };
      console.log(`[PtyProvider] ${sessionKey}: permission mode ${outcome.from} → ${outcome.to}`);
      return;
    }

    if (!chosen) {
      console.warn(
        `[PtyProvider] ${sessionKey}: couldn't reach the default "${label}" mode `
        + `(${outcome.kind}) — running in the mode the pty launched in`,
      );
      return;
    }

    if (outcome.kind === 'unreadable') {
      throw new Error(
        `I couldn't read which permission mode Claude Code is in, so I didn't send your `
        + `message — running it outside "${label}" mode isn't mine to decide. `
        + 'Try again in a moment.',
      );
    }
    throw new Error(
      `I couldn't switch Claude Code into "${label}" mode — it stopped at `
      + `${outcome.last ?? 'something unreadable'}, so your message wasn't sent. `
      + 'Check the session, or pick a different mode with /mode.',
    );
  }

  /**
   * Ask the chat about a dialog that opened mid-turn, without blocking the
   * timer that found it.
   *
   * Every outcome other than "a key was pressed and the dialog cleared" ends
   * the turn with the reason, rather than letting it ride to the hard ceiling
   * — two silent hours was the old behaviour and the whole point of this. The
   * dialog is left exactly as it is when nobody answers, so the next message
   * meets it in `_awaitReady` and gets offered the same buttons again.
   */
  private _relayMidTurn(session: PtySession): void {
    const relay = session.turnRelay;
    if (!relay) return;

    session.relayingModal = true;
    void this._relayModal(session, relay.sessionKey, relay.options, 'mid-turn')
      .catch((error: unknown) => {
        // Still open: claude is paused on it, not finished, and carries on
        // once someone answers. Remember the turn, so what it writes then
        // still reaches the chat. See paused-turn.ts.
        if (blockingModal(this._getScreenText(session), screenMarks(session.xterm))) {
          session.pausedTurn = {
            promptId: this._currentPromptMarker(relay.sessionKey)?.id,
            delivered: getDeliveredProse(relay.sessionKey),
          };
        }
        this._failTurn(session, error instanceof Error ? error : new Error(String(error)));
      })
      .finally(() => { session.relayingModal = false; });
  }

  /**
   * Post what a paused turn wrote after the bot stopped waiting on it, now
   * that claude is back at its input box. Called on the way to submitting the
   * next prompt, so the old turn's answer lands above the new turn's.
   *
   * Best-effort: a failure here must not cost the prompt that is waiting.
   */
  private async _postPausedTurnReply(
    session: PtySession, sessionKey: string, options: AgentOptions | undefined,
  ): Promise<void> {
    const paused = session.pausedTurn;
    if (!paused) return;
    session.pausedTurn = null;
    const ctx = (options as { telegramCtx?: Context } | undefined)?.telegramCtx;
    if (!ctx?.chat?.id) return;
    try {
      const rest = pausedTurnRemainder(
        paused,
        this._currentPromptMarker(sessionKey)?.id,
        readLastAssistantTurnText(session.cwd, session.claudeSessionId),
      );
      if (!rest) return;
      const { messageSender } = await import('../telegram/message-sender.js');
      await messageSender.sendMessage(ctx, rest);
      // Under this prompt's live message: its own answer goes below it.
      messageSender.noteInterveningPost(sessionKey);
      console.log(`[PtyProvider] ${sessionKey}: posted the rest of a turn left paused on a dialog`);
    } catch (error) {
      console.warn(`[PtyProvider] ${sessionKey}: couldn't post a paused turn's reply:`, sanitizeError(error));
    }
  }

  /** End the in-flight turn with `error`, if one is still waiting. */
  private _failTurn(session: PtySession, error: Error): void {
    const reject = session.endOfTurnRejector;
    if (!reject) return;
    session.endOfTurnResolver = null;
    session.endOfTurnRejector = null;
    if (session.hardTimer) clearTimeout(session.hardTimer);
    reject(error);
  }

  /**
   * Put claude's dialog in the chat and press what comes back, screen after
   * screen for a dialog that has more than one.
   *
   * Returns only once the dialog has closed. Every other outcome throws a
   * DialogLeftOpen, saying what it means for `stage` (see openDialogError) —
   * that beats a silent retry. A dialog nobody answered is the exception in
   * how it is reported: its own message says so, and the chat gets no error. Nothing is pressed on a timeout: see modal-relay.ts for why
   * an unanswered dialog is left exactly as it is.
   */
  private async _relayModal(
    session: PtySession, sessionKey: string, options: AgentOptions | undefined, stage: RelayStage,
  ): Promise<void> {
    const modal = parseModal(this._getScreenText(session), screenMarks(session.xterm));
    const ctx = (options as { telegramCtx?: Context } | undefined)?.telegramCtx;
    if (!ctx?.chat?.id) {
      // No chat to ask in — a scheduled run, or a turn started without a ctx.
      // The dialog still rides out in the error so it isn't lost entirely.
      throw new Error(
        'Claude Code is waiting on a dialog and there\'s no chat here to answer it in:\n\n'
        + `${modal?.body ?? '(unreadable)'}`,
      );
    }

    const pty: ModalPty = {
      write: (data) => session.term.write(data),
      screen: () => this._getScreenText(session),
      marks: () => screenMarks(session.xterm),
    };
    const outcome = await relayDialog(pty, sessionKey, ctx, session.cwd, stage, {
      clearMs: DIALOG_CLEAR_MS,
      settleMs: DIALOG_SETTLE_MS,
    }, dialogHooks({
      sessionKey,
      ctx,
      // Only a turn that streams has prose of its own in the log to post.
      flushes: () => stage === 'mid-turn' && session.stream !== null,
      chat: async () => (await import('../telegram/message-sender.js')).messageSender,
    }));
    console.warn(`[PtyProvider] ${sessionKey}: claude opened a dialog — relay ${outcome.kind}`);

    if (outcome.kind !== 'closed') throw dialogLeftOpen(outcome, stage);
    // Marked only now, with the dialog gone: from here the screen looks like a
    // finished turn until claude resumes, and _checkEndOfTurn needs to know
    // not to believe it.
    session.dialogAnsweredAt = Date.now();
    session.dialogClosedThisTurn = true;

    if (approvesPlan(outcome.steps)) this._afterPlanApproval(session, sessionKey);

    const rewind = rewindIn(outcome.steps);
    if (rewind) await this._afterRewind(session, sessionKey, ctx, stage, rewind);
  }

  /**
   * A plan was just approved from the chat: plan mode is over, and the chat
   * goes back to the mode it had before it. See approvesPlan for why the mode
   * the approval names is not taken over instead.
   *
   * The session itself is in that mode now, and stays there for the turn that
   * carries the plan out. Forgetting what the bot last applied is what keeps
   * the next turn from reading it as a move of Claude Code's to adopt; the
   * turn then starts by cycling to the chat's mode, as a first turn does.
   *
   * On a bot with guests nothing was adopted on the way into plan mode either,
   * so there is nothing to put back: `/mode` is the admin's there.
   */
  private _afterPlanApproval(session: PtySession, sessionKey: string): void {
    session.appliedMode = null;
    if (hasGuestUsers()) return;
    const restored = userPreferences.restoreModeBeforePlan(sessionKey);
    const mode = restored === null ? userPreferences.getPermissionMode(sessionKey) : restored;
    console.log(
      `[PtyProvider] ${sessionKey}: plan approved — the chat stays in `
      + `${mode ?? `its default (${defaultPermissionMode()})`} mode after this turn`,
    );
  }

  /**
   * Finish a `/rewind` the relay just answered: take the prompt Claude Code
   * handed back out of the input box, and see that the chat is told what was
   * restored.
   *
   * The report is the turn's reply when `/rewind` was the turn, and is made
   * when the turn ends (see {@link _rewindReport}). A rewind answered from a
   * dialog an earlier turn left open has no reply to be, so it goes out on
   * its own, ahead of the message that was waiting behind it.
   */
  private async _afterRewind(
    session: PtySession, sessionKey: string, ctx: Context, stage: RelayStage, rewind: Rewind,
  ): Promise<void> {
    const promptCleared = await this._clearRestoredPrompt(session, rewind, REWIND_PROMPT_WAIT_MS);
    if (stage === 'mid-turn' && session.submittedSlashCommand) {
      session.rewound = { rewind, promptCleared };
      return;
    }
    const report = await this._rewindReport(session, { rewind, promptCleared });
    const { chatId, threadId } = parseSessionKey(sessionKey);
    await ctx.api.sendMessage(chatId, report, threadId !== undefined ? { message_thread_id: threadId } : {})
      .catch((err: unknown) => {
        console.warn(`[PtyProvider] ${sessionKey}: couldn't post the rewind report:`, sanitizeError(err));
      });
  }

  /**
   * Take the prompt a rewind handed back out of the input box, looking for
   * up to `waitMs`. True once it was seen there and is gone.
   *
   * The prompt is looked for by its opening words, as the list showed them,
   * since a box can't be read for "is anything in it" (see `boxMayHold`). It
   * is drawn a moment after the dialog goes, and after the summary when the
   * rewind makes one, which can take a while. So a rewind that takes the
   * conversation back and whose prompt hasn't shown up yet sets `boxMayHold`
   * all the same: the next message then clears before it types, which costs a
   * second and can't be wrong.
   */
  private async _clearRestoredPrompt(session: PtySession, rewind: Rewind, waitMs: number): Promise<boolean> {
    const needle = restoredPromptNeedle(rewind);
    if (!restoresConversation(rewind) || !needle) return false;

    const deadline = Date.now() + waitMs;
    for (;;) {
      const screenText = this._getScreenText(session);
      if (inputBoxHolds(screenText, needle)) {
        await this._clearInputBox(session, inputBoxText(screenText) ?? rewind.prompt);
        await new Promise((r) => setTimeout(r, CLEAR_SETTLE_MS));
        if (!inputBoxHolds(this._getScreenText(session), needle)) {
          session.boxMayHold = undefined;
          return true;
        }
      }
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, READY_POLL_MS));
    }
    session.boxMayHold = ' '.repeat(INPUT_BOX_COLS * MAX_RESTORED_PROMPT_ROWS);
    return false;
  }

  /**
   * What the chat is told about a rewind, read off the screen as it stands
   * now: a line saying it failed, and one more look for the prompt, which a
   * summary puts back only once it is done.
   */
  private async _rewindReport(
    session: PtySession, rewound: { rewind: Rewind; promptCleared: boolean },
  ): Promise<string> {
    const promptCleared = rewound.promptCleared || await this._clearRestoredPrompt(session, rewound.rewind, 0);
    console.log(
      `[PtyProvider] ${session.claudeSessionId}: /rewind (${rewound.rewind.choice})`
      + ` — restored prompt ${promptCleared ? 'cleared from the input box' : 'not seen in the input box'}`,
    );
    return rewindReport(rewound.rewind, { promptCleared, failure: rewindFailure(this._getScreenText(session)) });
  }

  /**
   * Wait until stdout has been quiet for `idleMs`, capped at `capMs`. The
   * weaker sibling of _waitForReady: it can't require the input prompt glyph,
   * because an overlay covers it. Returns true if it settled, false on cap.
   */
  private async _waitQuiet(session: PtySession, idleMs: number, capMs: number): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < capMs) {
      if (Date.now() - session.lastChunkAt >= idleMs) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }

  /**
   * Give this chat's Claude Code session the name `/topic` just gave the chat,
   * by typing `/rename <name>` at it. See session-name.ts.
   *
   * Now, when claude is sitting at its input box with no turn on it. Otherwise
   * the name is held and typed at the start of the next turn, ahead of its
   * prompt: the keyboard is the turn's while one runs, and a chat whose claude
   * was reaped for being idle has none to type at until a message starts one.
   * A name held for a session that has since been replaced (`/clear`, a
   * resume) is dropped there, and so is one a restart of the bot came before.
   */
  async renameSession(sessionKey: string, name: string): Promise<'renamed' | 'held' | 'no-name'> {
    const command = renameCommand(name);
    if (!command) return 'no-name';
    const session = this.sessions.get(sessionKey);
    const idle = session && !session.inTurn && !session.endOfTurnResolver && !this.keyboardLocks.has(sessionKey)
      && this._hasInputBox(session) && !isGenerating(this._getScreenText(session));
    if (!session || !idle) {
      this.heldRenames.set(sessionKey, {
        command,
        claudeSessionId: sessionManager.getSession(sessionKey)?.claudeSessionId,
      });
      return 'held';
    }
    this.heldRenames.delete(sessionKey);
    const release = this._takeKeyboard(sessionKey);
    session.inTurn = true;
    this._keep(sessionKey, session);
    try {
      await this._typeRename(session, command);
    } finally {
      session.inTurn = false;
      release();
    }
    return 'renamed';
  }

  /** Type a rename `/topic` left for this turn, unless the turn is a rename itself. */
  private async _typeHeldRename(session: PtySession, sessionKey: string, prompt: string): Promise<void> {
    const held = this.heldRenames.get(sessionKey);
    if (!held) return;
    this.heldRenames.delete(sessionKey);
    if (isRenameCommand(prompt)) return;
    if (held.claudeSessionId !== undefined && held.claudeSessionId !== session.claudeSessionId) return;
    await this._typeRename(session, held.command);
  }

  /**
   * Type `/rename <name>` at an input box nothing else is using, and wait for
   * the line it prints. Claude Code runs it on the spot, without a turn of the
   * model's, and a session's name does not change how its input box is read
   * (tui-state.ts, isBoxTop).
   */
  private async _typeRename(session: PtySession, command: string): Promise<void> {
    try {
      await this._clearAfterEsc(session);
      session.term.write(`\x1b[200~${command}\x1b[201~`);
      await new Promise((r) => setTimeout(r, OVERLAY_PASTE_SETTLE_MS));
      session.term.write('\r');
      await new Promise((r) => setTimeout(r, OVERLAY_PASTE_SETTLE_MS));
      await this._waitQuiet(session, OVERLAY_IDLE_MS, OVERLAY_MAX_MS);
    } catch (err) {
      console.warn(`[PtyProvider] couldn't type "${command.split(' ')[0]}":`, sanitizeError(err));
    }
  }

  /**
   * Type an `immediate` slash command into the live TUI, scrape what it draws,
   * then dismiss it with Esc. Built for `/tasks`, whose answer exists only in
   * the running process's memory — a `-p --resume --fork-session` shell-out
   * would spawn a process with no background work at all and dutifully
   * report none.
   *
   * Refuses while a turn is in flight. The keyboard belongs to the turn: our
   * keystrokes would land in its input box, and the overlay would corrupt the
   * screen extraction its response is scraped from.
   *
   * `steer` sees the overlay as first drawn and may answer with keystrokes to
   * send into it — ↓ and Enter to open a row of `/tasks`. Each is given time
   * to redraw, and the screen returned is the one after the last of them.
   */
  async runOverlayCommand(
    sessionKey: string,
    command: string,
    steer?: (screen: string) => string[] | undefined,
  ): Promise<OverlayResult> {
    for (let lock = this.keyboardLocks.get(sessionKey); lock; lock = this.keyboardLocks.get(sessionKey)) await lock;
    const release = this._takeKeyboard(sessionKey);
    try {
      return await this._runOverlayCommand(sessionKey, command, steer);
    } finally {
      release();
    }
  }

  private async _runOverlayCommand(
    sessionKey: string,
    command: string,
    steer?: (screen: string) => string[] | undefined,
  ): Promise<OverlayResult> {
    const session = this.sessions.get(sessionKey);
    if (!session) return { ok: false, reason: 'no-session' };
    if (session.endOfTurnResolver || session.typing) return { ok: false, reason: 'turn-active' };
    if (!this._hasInputBox(session)) return { ok: false, reason: 'not-ready' };

    try {
      // Whatever Enter is about to run, a prompt left in the box would run too.
      await this._clearAfterEsc(session);
      // Same submission path as a prompt: bracketed paste so the TUI takes the
      // text verbatim, then \r to run it.
      session.term.write(`\x1b[200~${command}\x1b[201~`);
      await new Promise((r) => setTimeout(r, OVERLAY_PASTE_SETTLE_MS));
      session.term.write('\r');
      const settled = await this._waitQuiet(session, OVERLAY_IDLE_MS, OVERLAY_MAX_MS);
      if (!settled) {
        console.warn(`[PtyProvider] overlay "${command}" did not settle within ${OVERLAY_MAX_MS}ms; scraping anyway`);
      }
      const keys = steer?.(this._getScreenText(session)) ?? [];
      for (const key of keys) {
        session.term.write(key);
        await new Promise((r) => setTimeout(r, OVERLAY_KEY_SETTLE_MS));
        await this._waitQuiet(session, OVERLAY_IDLE_MS, OVERLAY_MAX_MS);
      }
      return { ok: true, screen: this._getScreenText(session) };
    } finally {
      // Unconditional: an overlay left open would swallow the next turn's
      // prompt, so this has to run even if the settle threw.
      try { session.term.write('\x1b'); } catch { /* pty already gone */ }
    }
  }

  /**
   * Ask Claude Code's own `/btw` in this chat's claude, as a terminal user
   * would: type it, read the panel's answer, close the panel. It works while a
   * turn runs, which goes on undisturbed (btw-panel.ts).
   *
   * The keyboard is shared with the turn, so the two take turns at it: a
   * `/btw` waits while a turn types its prompt, and a turn, an overlay
   * command or a Ctrl+B waits while a `/btw` panel is up. Two `/btw`s in one
   * chat go one after the other. With no claude running for the chat, one is
   * started on its conversation first, as a message would.
   *
   * The answer comes from `c`, which has Claude Code copy it: the terminal
   * gets the whole of it, in Markdown, as an OSC 52 write. On a machine where
   * Claude Code puts it on the system clipboard as well, that is where it
   * lands too. Without the write, the answer is what the panel shows.
   */
  async askBtw(sessionKey: string, question: string, options?: AgentOptions): Promise<BtwResult> {
    // No await between the last look and the take: two of these at once, or
    // this and a turn's same loop, must not both find the keyboard free.
    for (let lock = this.keyboardLocks.get(sessionKey); lock; lock = this.keyboardLocks.get(sessionKey)) await lock;
    const release = this._takeKeyboard(sessionKey);
    try {
      return await this._askBtw(sessionKey, question, options);
    } finally {
      release();
    }
  }

  /** Until nobody holds this chat's keyboard. For a caller that presses one key after. */
  private async _keyboardFree(sessionKey: string): Promise<void> {
    for (let lock = this.keyboardLocks.get(sessionKey); lock; lock = this.keyboardLocks.get(sessionKey)) {
      await lock;
    }
  }

  /**
   * Take this chat's keyboard, which the caller has just seen free with no
   * await since. Returns the release.
   */
  private _takeKeyboard(sessionKey: string): () => void {
    let release!: () => void;
    this.keyboardLocks.set(sessionKey, new Promise<void>((r) => { release = r; }));
    return () => {
      this.keyboardLocks.delete(sessionKey);
      release();
    };
  }

  private async _askBtw(sessionKey: string, question: string, options?: AgentOptions): Promise<BtwResult> {
    let session = this.sessions.get(sessionKey);
    const fresh = !session;
    if (!session) {
      if (this.closing) return { ok: false, reason: 'no-session' };
      session = this._getOrCreateSession(sessionKey, options);
      if (options?.telegramCtx) registerSessionChat(session.startedAs, sessionKey, options.telegramCtx);
    }

    // A turn typing its prompt has the keyboard until the prompt is in.
    const typingDeadline = Date.now() + BTW_TYPING_WAIT_MS;
    while (session.typing) {
      if (Date.now() > typingDeadline) return { ok: false, reason: 'busy' };
      await new Promise((r) => setTimeout(r, BTW_POLL_MS));
    }
    if (this.sessions.get(sessionKey) !== session) return { ok: false, reason: 'no-session' };
    // A claude just started, or still replaying its transcript, opens its
    // input box in its own time; a turn would wait for it the same way.
    if ((fresh || session.awaitingResumeReplay) && !session.inTurn) {
      await this._awaitReady(session, sessionKey, options);
    }
    if (session.relayingModal || session.btwOpen) return { ok: false, reason: 'dialog-open' };
    const screen = this._getScreenText(session);
    if (!hasInputBox(screen)) {
      return { ok: false, reason: parseModal(screen, screenMarks(session.xterm)) ? 'dialog-open' : 'busy' };
    }

    const command = btwCommand(question);
    session.btwOpen = true;
    try {
      await this._clearAfterEsc(session);
      session.term.write(`\x1b[200~${command}\x1b[201~`);
      await new Promise((r) => setTimeout(r, OVERLAY_PASTE_SETTLE_MS));
      session.term.write('\r');

      const startedAt = Date.now();
      let seen = false;
      let panel: ReturnType<typeof scrapeBtwPanel> = null;
      for (;;) {
        await new Promise((r) => setTimeout(r, BTW_POLL_MS));
        if (this.sessions.get(sessionKey) !== session) return { ok: false, reason: 'no-session' };
        const now = this._getScreenText(session);
        panel = scrapeBtwPanel(now);
        if (panel) {
          seen = true;
          if (panel.canCopy) break;
          if (Date.now() - startedAt > BTW_ANSWER_MS) break;
          continue;
        }
        // A dialog over everything: its keys are not ours to press. Only a
        // dialog, though: the box also goes for a moment while Enter redraws
        // the screen at an idle claude, and the panel opens after that.
        if (blockingModal(now, screenMarks(session.xterm))) return { ok: false, reason: 'dialog-open' };
        const box = hasInputBox(now);
        if (seen && box) return { ok: false, reason: 'closed' };
        if (Date.now() - startedAt > (seen ? BTW_ANSWER_MS : BTW_OPEN_MS)) {
          // Never ran: whatever of the command is still in the box goes.
          if (box) await this._clearInputBox(session, command);
          return { ok: false, reason: seen ? 'closed' : 'not-opened' };
        }
      }

      if (panel.answering) return { ok: false, reason: 'timeout' };
      let copied: string | null = null;
      if (panel.canCopy) {
        let output = '';
        const listener = session.term.onData((chunk) => { output += chunk; });
        try {
          session.term.write('c');
          const deadline = Date.now() + BTW_COPY_MS;
          while ((copied = readOsc52(output)) === null && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 100));
          }
        } finally {
          listener.dispose();
        }
      }
      const answer = (copied ?? panel.text).trim();
      if (copied === null) {
        console.warn(`[PtyProvider] ${sessionKey}: /btw copy gave no OSC 52; reading the panel instead`);
      }
      return { ok: true, answer, complete: copied !== null || !panel.scrolls };
    } finally {
      await this._closeBtwPanel(session);
      session.btwOpen = false;
    }
  }

  /**
   * Esc, one at a time, while the panel is up. Mid-turn, an Esc with no panel
   * to close would interrupt the turn, and a dialog would take it as its
   * answer, so each is pressed only on seeing the panel's own footer.
   */
  private async _closeBtwPanel(session: PtySession): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!scrapeBtwPanel(this._getScreenText(session))) return;
      try { session.term.write('\x1b'); } catch { return; /* pty already gone */ }
      const deadline = Date.now() + BTW_CLOSE_MS;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, BTW_POLL_MS));
        if (!scrapeBtwPanel(this._getScreenText(session))) return;
      }
    }
    console.warn('[PtyProvider] the /btw panel would not close');
  }

  /**
   * Wait for evidence that claude took delivery of the prompt: a user record
   * appearing in the session log. While it hasn't, and our text is still
   * visible in the input box, re-send \r every SUBMIT_RETRY_EVERY_MS — the
   * editor swallows the keystroke silently when it's busy (transcript replay,
   * late startup), and nothing downstream can tell that from a slow model.
   *
   * The log read is gated on the log's mtime so a large transcript isn't
   * re-parsed on every poll. Returns true once the prompt lands; false on
   * cap-hit, where the end-of-turn guard in sendToAgent reports the failure.
   * Slash commands skip the whole thing — they needn't write a record at all,
   * and blind \r retries would be the only outcome.
   */
  private async _confirmSubmitted(
    session: PtySession,
    sessionKey: string,
    prompt: string,
    abortSignal?: AbortSignal,
  ): Promise<boolean> {
    if (session.submittedSlashCommand) return true;

    const baselineId = session.promptMarkerAtSubmit?.id;
    const deadline = Date.now() + SUBMIT_CONFIRM_CAP_MS;
    let seenMtime = session.jsonlMtimeAtSubmit;
    let lastRetryAt = Date.now();

    while (Date.now() < deadline) {
      // Stop waiting the moment the turn is cancelled or the pty dies —
      // _awaitEndOfTurn handles both, and retrying \r into a dead term or a
      // cancelled turn is pointless.
      if (abortSignal?.aborted) return false;
      if (this.sessions.get(sessionKey) !== session) return false;
      const mtime = this._currentJsonlMtimeMs(sessionKey);
      if (mtime !== seenMtime) {
        seenMtime = mtime;
        const markerNow = this._currentPromptMarker(sessionKey);
        if (markerNow && markerNow.id !== baselineId) return true;
      }
      if (Date.now() - lastRetryAt >= SUBMIT_RETRY_EVERY_MS) {
        lastRetryAt = Date.now();
        // With persistence off the log will never confirm anything, so retrying
        // just fires Enter into a session that already took the prompt. Stop
        // and let the end-of-turn guard name the real problem.
        if (transcriptSavingDisabled(this._getScreenText(session))) {
          console.warn('[PtyProvider] transcript saving is off — cannot confirm submission from the log');
          return false;
        }
        if (this._screenHasPromptText(session, prompt)) {
          console.warn('[PtyProvider] prompt still in the input box after Enter — re-sending submit');
          session.term.write('\r');
        }
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    console.warn(`[PtyProvider] prompt not confirmed submitted within ${Math.round(SUBMIT_CONFIRM_CAP_MS / 1000)}s`);
    return false;
  }

  /** True if the prompt is still sitting unsent in the input box. */
  private _screenHasPromptText(session: PtySession, prompt: string): boolean {
    const screenText = this._getScreenText(session);
    // A collapsed paste never renders its own text, so the placeholder's id is
    // the only handle on it — and only the box counts, because the frames the
    // box scrolls off keep showing the placeholder it held at the time, which
    // a whole-screen scan would go on finding long after Enter took it.
    const pasteId = session.submittedPasteId;
    if (pasteId !== undefined) {
      return inputBoxPastePlaceholders(screenText).some((p) => p.id === pasteId);
    }
    const needle = promptNeedle(prompt);
    // Too short to match reliably — assume it's still pending and let the
    // caller re-send; a stray Enter on an empty input box is a no-op.
    if (!needle) return true;
    // Same reasoning as the placeholder branch, and the same trap: a submitted
    // prompt is drawn into the transcript and stays there, so a whole-screen
    // search reports "still unsent" forever and re-fires Enter into a session
    // that took the prompt long ago. No box at all reads as "don't" — an
    // overlay is up, and Enter is the keypress that answers one.
    return inputBoxHolds(screenText, needle);
  }

  /**
   * Poll the xterm buffer until `prompt` provably reaches claude's editor,
   * before we send \r. Returns `echoed` plus, when claude swallowed the
   * prompt into a `[Pasted text #N]` placeholder, the id it minted for it.
   * Caller retries the write on a miss; the welcome-banner guard in
   * sendToAgent is the final safety net if every retry misses.
   *
   * Two ways the prompt can prove it landed, because claude draws it two ways:
   *
   *   - Literally, in the input box, for a short prompt. The needle is the
   *     leading non-whitespace slice of the first line, long enough to be
   *     distinctive, and it is matched through any row break the box wraps
   *     it across. Only the box is searched, never the whole screen: the box
   *     is the one region that holds unsent text and nothing else, so a hit
   *     there is proof on its own and needs no before/after comparison.
   *   - As a placeholder, once the paste runs past 800 characters or two
   *     newlines. The text is then never on screen at all, so the needle can
   *     never match: every prompt built from a template — an upload note, a
   *     staged image list — is only ever provable this way.
   *
   * A placeholder counts on an id `screenBefore` had not seen, and never on
   * the `+N lines` it reports. Both halves of that are scars. Claude rewrites a
   * paste before it renders one, lifting any image path out of the text into an
   * `[Image #N]` chip, so a staged-image prompt written with 10 newlines comes
   * back as `+7 lines` — matching that count against what we sent was a check
   * that could only fail, and it failed on every photo upload. And ids outlive
   * the turn that minted them, because the frames the box scrolls off keep
   * showing the placeholder they held, so an id alone proves nothing without
   * the baseline.
   *
   * The needle wanted no such baseline and was given one anyway — `screenBefore`
   * was scanned for it too, and a hit only counted if the whole-screen tally
   * went *up*. On a saturated buffer that tally cannot go up: `_getScreenText`
   * reads all 1000 scrollback rows plus the 40 live ones, and once they are
   * full every row the TUI draws evicts one off the top, so a needle the
   * transcript already uses loses an occurrence up there for each one the box
   * gains. Measured on a headless xterm with these exact settings: 149
   * occurrences before the write, 149 after the box drew the prompt, 148 after
   * the redraw that followed — with the prompt plainly on screen the whole
   * time. Every retry made it worse, each redraw pushing another copy of the
   * box into the scrollback to inflate the baseline further, so all three
   * attempts missed and the user was told nothing was sent when it had been.
   *
   * Returns echoed immediately when the needle would be too short to be a
   * meaningful match (very short prompts can race the \r submit, but they also
   * rarely fall victim to the paste heuristic so the retry loop isn't
   * load-bearing for them).
   */
  private async _waitForPromptEcho(
    session: PtySession,
    prompt: string,
    capMs: number,
    screenBefore: string,
  ): Promise<{ echoed: boolean; pasteId?: number }> {
    const needle = promptNeedle(prompt);
    if (!needle) {
      await new Promise((r) => setTimeout(r, 100));
      return { echoed: true };
    }
    const knownPasteIds = pastePlaceholderIds(screenBefore);
    const deadline = Date.now() + capMs;
    while (Date.now() < deadline) {
      const screenText = this._getScreenText(session);
      if (inputBoxHolds(screenText, needle)) return { echoed: true };
      const mine = newPastePlaceholder(knownPasteIds, screenText);
      if (mine) return { echoed: true, pasteId: mine.id };
      await new Promise((r) => setTimeout(r, 25));
    }
    return { echoed: false };
  }

  /**
   * Empty claude's input box of a prompt we pasted into it. One Ctrl+U clears
   * only the row the cursor is on, so this sends as many as the prompt can
   * need; clearPresses says why.
   */
  private async _clearInputBox(session: PtySession, prompt: string): Promise<void> {
    const presses = clearPresses(prompt, INPUT_BOX_COLS);
    for (let i = 0; i < presses; i++) {
      session.term.write('\x15');
      await new Promise((r) => setTimeout(r, CLEAR_PRESS_GAP_MS));
    }
  }

  /** Stop claude generating, and note what that may have put back in the input box. */
  private _pressEscToInterrupt(session: PtySession): void {
    session.term.write('\x1b');
    session.boxMayHold = session.lastTypedPrompt;
  }

  /** Empty the box if an Esc may have left a prompt in it. See `boxMayHold`. */
  private async _clearAfterEsc(session: PtySession): Promise<void> {
    if (session.boxMayHold === undefined) return;
    const prompt = session.boxMayHold;
    session.boxMayHold = undefined;
    await this._clearInputBox(session, prompt);
    await new Promise((r) => setTimeout(r, CLEAR_SETTLE_MS));
  }

  /**
   * After the first _waitForReady of this pty's lifetime, scan the rendered
   * screen for claude's "Update available" / "Successfully updated" banner
   * and relay it to Telegram. Guarded so we only fire once per pty spawn —
   * the banner sits in the xterm scrollback indefinitely otherwise.
   */
  private _maybeRelayUpdateBanner(session: PtySession, sessionKey: string): void {
    if (session.updateBannerChecked) return;
    session.updateBannerChecked = true;
    const banner = scrapeUpdateBanner(this._getScreenText(session));
    if (!banner) return;
    relayUpdateBanner(sessionKey, banner).catch((err) => {
      console.error('[PtyProvider] relay update banner failed:', err instanceof Error ? err.message : err);
    });
  }

  /**
   * Start feeding the turn's live prose to onProgress (pty-stream.ts): the
   * records the turn writes to the log from submit on, and the text block it
   * is streaming on screen. Started once the prompt is submitted and stopped
   * when the turn settles either way, so a turn claude starts on its own — which
   * monitor-relay delivers whole when it closes — never streams.
   */
  private _startStream(session: PtySession, sessionKey: string): void {
    this._stopStream(session);
    if (!session.onProgress) return;
    const botSession = sessionManager.getSession(sessionKey);
    if (!botSession?.claudeSessionId) return;
    const reader = new TurnProseReader(
      sessionJsonlPath(botSession.workingDirectory, botSession.claudeSessionId),
      session.jsonlSizeAtSubmit,
      session.submittedSlashCommand,
    );
    const prose = new PtyTurnStream(
      reader,
      (text) => session.onProgress?.(text),
      () => getDeliveredProse(sessionKey),
    );
    const timer = setInterval(() => {
      try {
        // Text only streams while the turn runs and nothing is asked of the
        // user; the log still has records to bring in either way.
        const screenMayStream = !session.stopReceived && !session.relayingModal && !session.btwOpen;
        prose.tick(screenMayStream ? this._getScreenText(session) : undefined, session.xterm.cols);
      } catch (err) {
        console.warn('[PtyProvider] live prose tick failed:', err instanceof Error ? err.message : err);
      }
    }, STREAM_TICK_MS);
    timer.unref?.();
    session.stream = { prose, timer };
  }

  private _stopStream(session: PtySession): void {
    if (!session.stream) return;
    clearInterval(session.stream.timer);
    session.stream = null;
  }

  /**
   * How long since a turn last picked this session up or its screen last
   * changed. The screen, not the output: between turns Claude Code still
   * writes to its terminal — its update check puts "Checking for updates" in
   * the footer and takes it away again within the second — and with every
   * byte counted, a claude never sat idle for the hour the reaper waits.
   * Looked at every sweep, so a change that comes and goes between two looks
   * doesn't count; one that lasts, like a turn's reply, does.
   */
  private _idleMs(session: PtySession, now = Date.now()): number {
    const screen = this._getScreenText(session);
    if (session.screenSeen !== null && screen !== session.screenSeen) session.screenChangedAt = now;
    session.screenSeen = screen;
    return now - Math.max(session.lastUsedAt, session.screenChangedAt);
  }

  private _getScreenText(session: PtySession): string {
    const buffer = session.xterm.buffer.active;
    let text = '';
    for (let i = 0; i < buffer.length; i++) {
      text += buffer.getLine(i)?.translateToString(true) + '\n';
    }
    return text.replace(/\n+$/, ''); // Trim trailing newlines
  }

  private _cleanupSession(sessionKey: string) {
    const session = this.sessions.get(sessionKey);
    if(session) {
      try {
        session.term.kill();
      } catch (e) {
        // ignore
      }
      if(session.idleTimer) clearTimeout(session.idleTimer);
      if(session.hardTimer) clearTimeout(session.hardTimer);
      this._stopStream(session);
      this.sessions.delete(sessionKey);
      unregisterSessionChat(session.startedAs);
      forgetSessionAliases(session.startedAs);
      watchUnregister(sessionKey, session.xterm);
    }
    // Stop any monitor relay tied to this session — the JSONL it was watching
    // belongs to a now-dead claudeSessionId; the next session gets a new one.
    teardownMonitorRelay(sessionKey);
    // Its wake-ups died with it.
    forgetWakeups(sessionKey);
  }

  /**
   * End every claude this provider started, for a shutdown, and wait for them
   * to go. Left to the bot's exit, a claude outlived it by as long as it took
   * to notice: on 10-27 one wrote another reply into its transcript a second
   * after the restarted bot had resumed that conversation in a new claude, so
   * two processes had the one transcript open.
   *
   * Each is hung up the way /clear does it, which claude answers with its own
   * clean shutdown, cleaning up what it started. One still running after
   * `waitMs` is killed outright.
   */
  async closeAll(waitMs = CLOSE_WAIT_MS): Promise<void> {
    this.closing = true;
    const running = new Set<Pty>();
    const exits = [...this.sessions.keys()].map((sessionKey) => {
      const { term } = this.sessions.get(sessionKey)!;
      running.add(term);
      const exited = new Promise<void>((resolve) => {
        term.onExit(() => {
          running.delete(term);
          resolve();
        });
      });
      this._cleanupSession(sessionKey);
      return exited;
    });
    if (exits.length === 0) return;

    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(exits), new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); })]);
    clearTimeout(timer);
    for (const term of running) {
      console.warn(`[PtyProvider] claude (pid ${term.pid}) still running ${waitMs / 1000}s after hangup, killing it`);
      try { term.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }

  /**
   * Have the Claude host keep what the next bot needs to go on with this
   * claude. Called where it matters that the host knows at once, and for every
   * claude each KEEP_EVERY_MS for the rest.
   */
  private _keep(sessionKey: string, session: PtySession): void {
    if (!claudesOutliveRestart()) return;
    const kept: KeptSession = {
      version: KEPT_VERSION,
      sessionKey,
      cwd: session.cwd,
      executable: session.executable,
      userSetup: session.userSetup,
      bypassLaunch: session.bypassLaunch,
      claudeSessionId: session.claudeSessionId,
      startedAs: session.startedAs,
      aliases: sessionAliasesOf(session.startedAs),
      launch: session.launch,
      busy: this._atKeyboard(sessionKey, session),
      idUnclaimed: session.idUnclaimed,
      awaitingResumeReplay: session.awaitingResumeReplay,
      updateBannerChecked: session.updateBannerChecked,
      lastUsedAt: session.lastUsedAt,
      screenChangedAt: session.screenChangedAt,
      lastTypedPrompt: session.lastTypedPrompt,
      boxMayHold: session.boxMayHold,
      appliedMode: session.appliedMode,
      pausedTurn: session.pausedTurn,
      relay: keepRelay(sessionKey),
      wakeups: wakeupsToKeep(sessionKey),
    };
    keepWithClaude(session.term, kept);
  }

  /** A turn, a `/btw` or a command of the bot's is under way in this claude. */
  private _atKeyboard(sessionKey: string, session: PtySession): boolean {
    return session.inTurn || session.btwOpen || this.keyboardLocks.has(sessionKey);
  }

  /** Keep the host up to date from now on. See _keep. */
  startKeeping(): void {
    setInterval(() => {
      for (const [sessionKey, session] of this.sessions) this._keep(sessionKey, session);
    }, KEEP_EVERY_MS).unref();
  }

  /**
   * Go on with a claude that was running when the bot restarted. The caller has
   * made its conversation the chat's again (startup/adopt-claudes.ts).
   */
  async adopt({ pty, screen }: RunningClaude, kept: KeptSession, telegramCtx: Context): Promise<void> {
    const { sessionKey } = kept;
    const xterm = new Terminal({ cols: COLS, rows: ROWS, scrollback: 1000, allowProposedApi: true });
    const session: PtySession = {
      ...newSessionState(),
      term: pty,
      xterm,
      cwd: kept.cwd,
      executable: kept.executable,
      userSetup: kept.userSetup,
      bypassLaunch: kept.bypassLaunch,
      launch: kept.launch,
      outdated: kept.launch !== this._launchNow(sessionKey, kept.executable, kept.userSetup),
      claudeSessionId: kept.claudeSessionId,
      startedAs: kept.startedAs,
      awaitingResumeReplay: kept.awaitingResumeReplay,
      idUnclaimed: false,
      updateBannerChecked: kept.updateBannerChecked,
      lastUsedAt: kept.lastUsedAt,
      screenChangedAt: kept.screenChangedAt,
      lastTypedPrompt: kept.lastTypedPrompt,
      boxMayHold: kept.boxMayHold,
      appliedMode: kept.appliedMode,
      pausedTurn: kept.pausedTurn,
    };
    xterm.write(screen);
    for (const alias of kept.aliases) aliasSession(alias, kept.startedAs);
    registerSessionChat(kept.startedAs, sessionKey, telegramCtx);
    if (kept.wakeups) restoreWakeups(sessionKey, kept.wakeups);
    if (kept.relay) restoreRelay(sessionKey, kept.relay);
    this._wire(sessionKey, session);
    // Until xterm has parsed it, the screen reads as empty.
    await new Promise<void>((resolve) => { xterm.write('', resolve); });
  }

  /**
   * The bot is on its way out. Claudes in the Claude host go on without it,
   * for the next one to adopt, except those in the middle of something of this
   * bot's, whose turn ends with it. The others end here.
   */
  async shutdown(): Promise<void> {
    if (!claudesOutliveRestart()) return this.closeAll();
    this.closing = true;
    for (const [sessionKey, session] of [...this.sessions]) {
      if (this._atKeyboard(sessionKey, session)) this._cleanupSession(sessionKey);
    }
    // A reply on its way out still goes; what comes after it is the next bot's.
    suspendRelays();
    const keepAll = () => { for (const [sessionKey, session] of this.sessions) this._keep(sessionKey, session); };
    keepAll(); // now as well: the wait below can outlast the time a shutdown gets
    await Promise.all([whenRepliesSent(), whenStepsDone(STEPS_GET_MS)]);
    keepAll();
    await leaveClaudeHost();
  }

  clearConversation(sessionKey: string): void {
    this._cleanupSession(sessionKey);
    this.usageCache.delete(sessionKey);
    console.log(`[PtyProvider] Cleared conversation for session ${sessionKey}`);
  }

  setModel(scope: SettingsScope, model: string): void {
    // Applied as `--model` on the next spawn; the caller tears the pty down so
    // that happens on the next turn rather than whenever the session restarts.
    userPreferences.setModel(scope, model);
  }

  /**
   * The model actually serving this chat, read from the last usage record in
   * the session log. Falls back to the pending preference (set but not yet
   * spawned), then to an honest placeholder — claude picks its own default and
   * we genuinely don't know which until a turn has been written.
   *
   * Nothing is cached before the first turn of this bot process, so after a
   * restart the log is read for the chat's own session; that is where the
   * model is, and /info asked about this very chat.
   */
  getModel(scope: SettingsScope): string {
    const cached = this._findUsageForScope(scope) ?? this._refreshUsageFromJsonl(String(scope));
    if (cached?.model) return cached.model;
    return userPreferences.getModel(scope) ?? 'Claude Code default';
  }

  clearModel(scope: SettingsScope): void {
    userPreferences.clearModel(scope);
  }

  /**
   * usageCache is keyed by session key (chat, or chat:thread for threads). A
   * thread's scope is its session key; a chat-wide scope matches the plain
   * chat key first, then any thread under it.
   */
  private _findUsageForScope(scope: SettingsScope): AgentUsage | undefined {
    const direct = this.usageCache.get(String(scope));
    if (direct || typeof scope === 'string') return direct;
    const prefix = `${scope}:`;
    for (const [key, usage] of this.usageCache) {
      if (key.startsWith(prefix)) return usage;
    }
    return undefined;
  }

  /**
   * The last turn's usage, or the session log's when no turn has reported one
   * since the chat got here: a branch, a /tree jump, a /resume and a restart all
   * start with nothing cached. The log sizes the point the chat is now at, which
   * after a jump is not the figure it last saw.
   */
  getCachedUsage(sessionKey: string): AgentUsage | undefined {
    return this.usageCache.get(sessionKey) ?? this._refreshUsageFromJsonl(sessionKey);
  }

  /**
   * The usage as the session log has it now, cached for /info and the status line.
   * For after a turn claude started itself: no turn of ours ran to refresh the
   * cache, which still holds the figure from before that turn grew the context.
   * Falls back on the cached figure when the log has none to give.
   */
  refreshUsage(sessionKey: string): AgentUsage | undefined {
    return this._refreshUsageFromJsonl(sessionKey) ?? this.usageCache.get(sessionKey);
  }

  async getAvailableModels(_scope: SettingsScope): Promise<ModelInfo[]> {
    // The aliases CLAUDE_BIN accepts for --model, minus any it predates.
    return getModelsForBinary(CLAUDE_BIN);
  }
}

// ---- Hook → AgentOptions callback bridge ------------------------------------
//
// The handlers below run inside the IPC server when claude-spawned hook curls
// reach us. They translate hook payloads into the callbacks the bot
// implements (onToolStart / onToolEnd / onToolResult / onEditDiff), which
// drive the verbose UI.
//
// Callbacks are fire-and-forget — the hook command blocks claude until the
// HTTP POST returns, so we ack fast and let the bot's Telegram calls run on
// their own microtasks. Errors are logged, never rethrown into claude.


/**
 * True if the xterm buffer is still showing Claude Code's first-launch welcome
 * screen. The two greeting strings only render together at startup — after any
 * prompt submits and the model produces output, they scroll out of the visible
 * buffer. Used by sendToAgent to detect the "prompt swallowed during TUI
 * startup" failure mode and throw instead of returning the banner as a reply.
 */
function looksLikeWelcomeBanner(screenText: string): boolean {
  return screenText.includes('Welcome back') && screenText.includes('Tips for getting started');
}

function fireAndForget(label: string, fn: (() => Promise<unknown> | unknown) | undefined): void {
  if (!fn) return;
  void Promise.resolve()
    .then(() => fn())
    .catch(err => console.error(`[PTY hook] ${label} threw:`, err));
}

/**
 * Pick the model-facing string out of a hook payload's `tool_response`.
 *
 * The model sees a tool result in its *serialized* form (Read → just the file
 * content, Bash → stdout+stderr text). Hook payloads instead give us claude's
 * internal structured object:
 *   Read → { type: 'text', file: { filePath, content } }
 *   Bash → { stdout, stderr, exit_code, … }
 *
 * We unwrap the common shapes so the chat shows what the model saw. Unknown
 * shapes fall back to a JSON dump — better than nothing for diagnostics, even
 * if it's ugly.
 */
/**
 * Join an MCP-style content array (`[{type:'text',text:'...'}, ...]`) into a
 * plain string. Returns `null` if the input isn't a recognizable MCP content
 * array, so callers can fall through to other shapes.
 */
function joinMcpContentArray(arr: unknown[]): string | null {
  const texts: string[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') return null;
    const o = item as Record<string, unknown>;
    if (typeof o.text === 'string') texts.push(o.text);
  }
  return texts.length ? texts.join('\n') : null;
}

/**
 * What the live log shows for a Bash call that is now running in the
 * background, instead of its output. A `run_in_background` call returns at
 * once with no stdout, and a call moved to the background at the foreground
 * cap returns with whatever it had printed so far, so rendering the response
 * as output would show an empty result for the first and a finished-looking
 * one for the second. Claude Code's own tool row says "Running in the
 * background (↓ to manage)" for both; the manage key here is /tasks, which
 * also has the output so far.
 */
export function backgroundedResultText(toolName: string, toolResponse: unknown): string | null {
  if (toolName !== 'Bash' || !toolResponse || typeof toolResponse !== 'object') return null;
  const { backgroundTaskId } = toolResponse as { backgroundTaskId?: unknown };
  if (typeof backgroundTaskId !== 'string' || !backgroundTaskId) return null;
  return 'Running in the background (/tasks to manage)';
}

function extractToolResponseContent(toolResponse: unknown): string {
  if (toolResponse == null) return '';
  if (typeof toolResponse === 'string') return toolResponse;

  // MCP tool result shapes: claude delivers MCP tool_response either as the
  // raw content array `[{type:'text', text:'...'}]` or as the wrapped form
  // `{content: [...], isError?: bool}`. Both should render as plain text in
  // the action log, not as JSON.
  if (Array.isArray(toolResponse)) {
    const joined = joinMcpContentArray(toolResponse);
    if (joined !== null) return joined;
  }

  if (typeof toolResponse !== 'object') return String(toolResponse);

  const obj = toolResponse as Record<string, unknown>;

  if (Array.isArray(obj.content)) {
    const joined = joinMcpContentArray(obj.content);
    if (joined !== null) return joined;
  }

  // Read → unwrap file.content
  if (obj.file && typeof obj.file === 'object') {
    const file = obj.file as Record<string, unknown>;
    if (typeof file.content === 'string') return file.content;
  }

  // Bash → combine stdout + stderr (matches what the model sees)
  if ('stdout' in obj || 'stderr' in obj) {
    const parts: string[] = [];
    if (typeof obj.stdout === 'string' && obj.stdout) parts.push(obj.stdout);
    if (typeof obj.stderr === 'string' && obj.stderr) parts.push(obj.stderr);
    return parts.join('\n').trim();
  }

  // Common single-field shapes
  for (const key of ['content', 'result', 'output', 'text'] as const) {
    if (typeof obj[key] === 'string') return obj[key] as string;
  }

  // Unknown shape — JSON-dump as a last resort so something shows up
  try { return JSON.stringify(obj); }
  catch { return String(obj); }
}

/**
 * Arm the monitor relay for a backgrounded tool call, which also registers it
 * with the tracker behind /tasks and the footer. `startedAt` is for a call
 * that was already running before it went to the background.
 */
function armAsyncTool(
  turn: ActiveTurn,
  kind: AsyncToolKind,
  toolInput: Record<string, unknown>,
  body: Record<string, unknown>,
  startedAt?: number,
): void {
  const toolUseId = body.tool_use_id;
  const session = sessionManager.getSession(turn.sessionKey);
  if (!session?.claudeSessionId) return;
  const description = String(
    toolInput.description ??
    // Workflow documents `description` as ignored, so it's often absent;
    // `name` is the field that actually identifies the run.
    toolInput.name ??
    toolInput.target ??
    toolInput.file_path ??
    toolInput.path ??
    toolInput.command ??
    toolInput.prompt ??
    kind,
  );
  onAsyncToolArmed(
    kind,
    turn.sessionKey,
    session.workingDirectory,
    session.claudeSessionId,
    description,
    typeof toolUseId === 'string' && toolUseId ? toolUseId : undefined,
    startedAt,
    typeof toolInput.command === 'string' ? toolInput.command : undefined,
    // Set on the hooks of a subagent's calls only.
    typeof body.agent_id === 'string' && body.agent_id ? body.agent_id : undefined,
  );
}

/**
 * The answer to a command that moved claude to another session and printed
 * nothing, as Claude Code's /clear and /resume do: its terminal shows the
 * change by redrawing the screen.
 */
export function switchNote(source: SwitchSource, claudeSessionId: string): string {
  if (source === 'clear') return 'New conversation. The previous one stays in /resume.';
  if (source === 'fork') return `Branched into session ${claudeSessionId}.`;
  return `Resumed session ${claudeSessionId}.`;
}

/**
 * What the PreToolUse hook is told when no turn or chat matches its session:
 * a pty TeleCoder has no chat on record for. Allowed where the gate is off, as
 * every hook outside a turn always was; denied where it is on, since nobody
 * can be asked.
 */
export function preToolUseWithoutChat(): string {
  if (!isPermissionGateEnabled()) return ALLOW_MARKER;
  return `${DENY_MARKER_START}TeleCoder permission gate is on but has no Telegram chat on record for this session, so nobody can approve tools. Denied.${DENY_MARKER_END}`;
}

registerIpcHandler('/hook/preToolUse', async (turn, body, signal, journal) => {
  const toolName = String(body.tool_name ?? 'unknown');
  const toolInput = (body.tool_input ?? {}) as Record<string, unknown>;

  // A call from between TeleCoder's turns — a background agent, a turn claude
  // started itself — comes here only to pass the gate. Its UI is the monitor
  // relay's, as before.
  if (!turn.selfStarted) {
    // The hook fails closed, so a bug in the bookkeeping must not reach the
    // reply: it would block every tool rather than miss a UI update.
    try {
      turn.onToolStart?.();
      fireAndForget('onToolStart', () => turn.options.onToolStart?.(toolName, toolInput));
      if (typeof body.tool_use_id === 'string' && body.tool_use_id) {
        (turn.toolStartedAt ??= new Map()).set(body.tool_use_id, Date.now());
      }

      // Arm the relay so any task-notifications that fire AFTER this turn ends
      // still get routed to Telegram, and register the task with the tracker
      // behind /tasks. See classifyAsyncTool for which tools qualify.
      const asyncKind = classifyAsyncTool(toolName, toolInput);
      if (asyncKind) armAsyncTool(turn, asyncKind, toolInput, body);

      // PushNotification: claude's "ping the user" tool. The native impl fires
      // an OS-level notification on the bot host (no real user there); for us
      // Telegram is the notification surface, so we relay the message text.
      if (toolName === 'PushNotification') {
        const message = String(toolInput.message ?? '').trim();
        if (message) relayPushNotification(turn.sessionKey, message);
      }
    } catch (err) {
      console.error('[PTY hook] preToolUse bookkeeping threw:', sanitizeError(err));
    }
  }

  // Permission gate: on with guests or TELECODER_PERMISSION_PROMPTS=1. For
  // tools matching a dangerous pattern, blocks the call and waits for Telegram
  // approval. Decision returned as a marker string the shell wrapper parses:
  // the deny marker exits 2 (claude code's "block this tool" signal), the
  // allow marker exits 0, and anything else blocks too.
  if (isPermissionGateEnabled()) {
    const ctx = (turn.options as { telegramCtx?: Context }).telegramCtx;
    const decision = await gateToolCall({
      sessionKey: turn.sessionKey,
      toolName,
      toolInput,
      telegramCtx: ctx,
      signal,
      journal,
    });
    if (decision.block) {
      // Bump the inflight counter back down — the tool isn't actually going
      // to run, so PostToolUse won't fire and inflightTools would otherwise
      // stay stuck high.
      if (!turn.selfStarted) turn.onToolEnd?.();
      return `${DENY_MARKER_START}${decision.reason}${DENY_MARKER_END}`;
    }
  }

  return ALLOW_MARKER;
}, { betweenTurns: true, noTurn: preToolUseWithoutChat });

registerIpcHandler('/hook/postToolUse', (turn, body) => {
  const toolName = String(body.tool_name ?? 'unknown');
  const toolInput = (body.tool_input ?? {}) as Record<string, unknown>;
  const toolUseId = String(body.tool_use_id ?? '');

  // Task bookkeeping first: it holds in a turn claude started itself too,
  // where the rest of this hook has no UI to drive.
  //
  // A Bash call that ran into claude's foreground cap carries on in the
  // background, and so does one the user moved there with /ctrlb. Track it
  // from here, dated from when it actually started: the cap's response says
  // how long it ran, and for the user's move the PreToolUse hook noted when.
  const startedAt = turn.toolStartedAt?.get(toolUseId);
  turn.toolStartedAt?.delete(toolUseId);
  if (!turn.selfStarted && movedToBackground(toolName, toolInput, body.tool_response)) {
    const ranForMs = Number((body.tool_response as { timedOutAfterMs?: unknown }).timedOutAfterMs) || 0;
    armAsyncTool(turn, 'bash_background', toolInput, body, ranForMs > 0 ? Date.now() - ranForMs : startedAt ?? Date.now());
  }
  // A backgrounded Bash call's response carries claude's own id for the task,
  // and so does a Monitor's: a later TaskStop names the task by it, and so
  // does the notice of a Monitor that expired.
  if (toolName === 'Bash' || toolName === 'Monitor') {
    const response = body.tool_response as { backgroundTaskId?: unknown; taskId?: unknown } | null | undefined;
    const claudeTaskId = toolName === 'Bash' ? response?.backgroundTaskId : response?.taskId;
    if (typeof claudeTaskId === 'string' && claudeTaskId && toolUseId) {
      noteClaudeTaskId(turn.sessionKey, toolUseId, claudeTaskId);
    }
  }
  // Claude set a wake-up: the turn it starts comes to the chat like a turn a
  // finished task starts (watchForWakeup).
  if (toolName === 'ScheduleWakeup') {
    const session = sessionManager.getSession(turn.sessionKey);
    if (session?.claudeSessionId) {
      watchForWakeup(turn.sessionKey, session.workingDirectory, session.claudeSessionId, !turn.selfStarted);
    }
  }
  // A subagent claude waited on is done when its call returns, and no
  // task-notification follows: retire it here, or it reads "running" for good.
  if (isSubagentTool(toolName) && toolUseId) {
    const outcome = subagentOutcome(body.tool_response);
    if (outcome !== 'running') {
      onAsyncToolReturned(turn.sessionKey, toolUseId, outcome);
      onSubagentGone(turn.sessionKey, String((body.tool_response as { agentId?: unknown }).agentId ?? ''));
    }
  }
  // Claude stopped a task: no task-notification follows, so retire it here.
  if (toolName === 'TaskStop') {
    const claudeTaskId = String(toolInput.task_id ?? '');
    if (claudeTaskId) onTaskStopped(turn.sessionKey, claudeTaskId);
  }
  // A message sent while this turn ran goes to Claude now, with the tool's
  // result, whoever started the turn. See mid-turn-messages.ts.
  const startedBy = (turn.options as { telegramCtx?: Context }).telegramCtx?.from?.id;
  const handOver = midTurnHookAnswer(turn.sessionKey, startedBy, body);
  if (turn.selfStarted) return handOver ?? { ok: true };

  turn.onToolEnd?.();
  fireAndForget('onToolEnd', () => turn.options.onToolEnd?.());

  if (toolName === 'Edit' || toolName === 'Write') {
    // Successful Edit/Write — surface the diff so the bot shows before/after.
    const event: EditDiffEvent = {
      toolUseId,
      toolName,
      filePath: String(toolInput.file_path ?? ''),
      oldString: toolName === 'Edit' ? String(toolInput.old_string ?? '') : undefined,
      newString: toolName === 'Edit'
        ? String(toolInput.new_string ?? '')
        : String(toolInput.content ?? ''),
    };
    fireAndForget('onEditDiff', () => turn.options.onEditDiff?.(event));
  } else {
    const event: ToolResultEvent = {
      toolUseId,
      toolName,
      input: toolInput,
      content: backgroundedResultText(toolName, body.tool_response) ?? extractToolResponseContent(body.tool_response),
      isError: false,
    };
    fireAndForget('onToolResult', () => turn.options.onToolResult?.(event));
  }
  return handOver ?? { ok: true };
}, { betweenTurns: true });

registerIpcHandler('/hook/postToolUseFailure', (turn, body) => {
  const toolName = String(body.tool_name ?? 'unknown');
  const toolInput = (body.tool_input ?? {}) as Record<string, unknown>;
  const toolUseId = String(body.tool_use_id ?? '');

  turn.toolStartedAt?.delete(toolUseId);
  // A failed call started nothing that a task-notification will end.
  if (toolUseId && classifyAsyncTool(toolName, toolInput)) onAsyncToolReturned(turn.sessionKey, toolUseId, 'failed');
  turn.onToolEnd?.();
  fireAndForget('onToolEnd', () => turn.options.onToolEnd?.());
  const event: ToolResultEvent = {
    toolUseId,
    toolName,
    input: toolInput,
    content: extractToolResponseContent(body.tool_response),
    isError: true,
  };
  fireAndForget('onToolResult', () => turn.options.onToolResult?.(event));
  return { ok: true };
});

// Stop fires when claude finishes responding. PtyProvider's onClaudeStop sets
// stopReceived on the live pty session so end-of-turn detection switches to
// the short settle window and stops requiring the input prompt to be visible.
// Between our turns too, for the wake-ups still pending at the end of a turn
// claude started itself (session-wakeups.ts); such a turn has no onClaudeStop.
registerIpcHandler('/hook/stop', (turn, body) => {
  noteSessionCrons(turn.sessionKey, body.session_crons);
  turn.onClaudeStop?.();
  return { ok: true };
}, { betweenTurns: true, quietWithoutTurn: true });
