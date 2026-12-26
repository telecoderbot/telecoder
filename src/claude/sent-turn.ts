/**
 * A turn as far as claude has it: the prompt that was typed, where its records
 * begin in the session's log, and what has been seen of it since.
 *
 * Plain data, kept in the turn's journal (journal.ts) under `turn` and brought up
 * to date there whenever it changes. Nobody else can tell a bot that restarted
 * while claude worked on what the turn is, or whether a tool is still running in
 * it. With this it follows the turn on as if it had never been away.
 */

import type { Journal } from './journal.js';
import type { Rewind } from './rewind.js';
import {
  lastUserPromptIn,
  readTurnInLog,
  sessionJsonlMtimeMs,
  sessionJsonlSize,
  readLastUserPromptMarker,
  type UserPromptMarker,
} from './session-jsonl.js';
import type { SwitchSource } from './session-switch.js';

export interface SentTurn {
  /** The claude it was typed at. */
  pid: number;
  /** The session whose log has the turn's records, and the directory that goes by. */
  cwd: string;
  claudeSessionId: string;
  prompt: string;
  /**
   * Wall-clock time we wrote the prompt to the pty. Used by the idle fallback
   * together with `logMtime` to decide whether claude has done any work for this
   * prompt yet. Also drives the NO_JSONL_FALLBACK_MS safety net for slash
   * commands that produce no JSONL records (e.g. /cost).
   */
  submittedAt: number;
  /**
   * Session-log mtime captured immediately before we submitted the prompt.
   * The idle fallback refuses to resolve until the current mtime exceeds
   * this value — claude flushes a record to the log for every assistant
   * message, tool call, system event, and compact_boundary, so a moving
   * mtime is a reliable "claude actually did something" signal. Replaces
   * the older bullet-count heuristic, which silently hung on /compact and
   * other slash commands that don't emit a `●` glyph.
   */
  logMtime: number;
  /** Session-log size captured at the same moment: where this turn's records begin. */
  logSize: number;
  /**
   * Identity of the last user prompt in the session log at submit time. If it
   * hasn't changed by end-of-turn, claude never took delivery of our prompt —
   * a moving mtime isn't proof it did, because `--resume` alone rewrites
   * bookkeeping records (system, last-prompt) on spawn. Without this check the
   * turn resolves on that mtime bump and the JSONL read returns the *previous*
   * turn's answer, which the user sees as a fresh reply to a question the model
   * never saw.
   */
  promptMarker?: UserPromptMarker;
  /**
   * True when the submitted prompt was a slash command. Those can legitimately
   * finish without adding a prompt record to the log (purely-TUI ones like
   * /cost render to screen only), so the prompt-landed check above is skipped
   * for them and the NO_JSONL_FALLBACK_MS path still applies.
   */
  slashCommand: boolean;
  /**
   * How this turn moved claude to another session, if it did: Claude Code's
   * own /clear, /resume or /branch, or a plan approved with "clear context".
   * The turn's records from then on are in that session's log.
   */
  switched?: SwitchSource;
  /**
   * Id of the collapsed paste carrying the prompt, when claude swallowed it into
   * a `[Pasted text #N]` placeholder rather than drawing the text. Undefined when
   * the prompt is on screen literally. _screenHasPromptText needs it to tell an
   * unsubmitted prompt from a submitted one: with the text itself never
   * rendered, the placeholder's id is the only handle on it.
   */
  pasteId?: number;
  /**
   * True once the turn's Stop hook has fired. While true, the end-of-turn check
   * uses POST_STOP_SETTLE_MS instead of IDLE_MS and stops requiring the input
   * prompt glyph to be visible (Stop is itself the authoritative signal; the
   * prompt-visible check was only a heuristic).
   */
  stopReceived: boolean;
  /**
   * The tools running in it, by tool_use id, with when each started. Noted on
   * PreToolUse hooks, taken off on PostToolUse/PostToolUseFailure. While there are
   * any we refuse the idle-fallback end-of-turn (a long-running tool like
   * telecoder_ask_user can pause the pty for minutes with no output). Stop is
   * still authoritative — it only fires after all tools complete, so it can
   * resolve regardless.
   */
  tools: Record<string, number>;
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
  /** A dialog was answered and closed since the turn began. See turnHold. */
  dialogClosed: boolean;
  /**
   * The `/rewind` this turn carried out, and whether the prompt it handed
   * back has been taken out of the input box yet. The turn's reply is made
   * from it, in place of the one the command never writes. See rewind.ts.
   */
  rewound?: { rewind: Rewind; promptCleared: boolean };
}

/** The claude a prompt is typed at. */
type Claude = Pick<SentTurn, 'pid' | 'cwd' | 'claudeSessionId'>;

/** The record of a turn whose prompt is about to be typed. What the log has from here on is about it. */
export function newSentTurn({ pid, cwd, claudeSessionId }: Claude, prompt: string): SentTurn {
  return {
    pid,
    cwd,
    claudeSessionId,
    prompt,
    submittedAt: Date.now(),
    logMtime: sessionJsonlMtimeMs(cwd, claudeSessionId),
    logSize: sessionJsonlSize(cwd, claudeSessionId),
    promptMarker: readLastUserPromptMarker(cwd, claudeSessionId),
    slashCommand: prompt.trimStart().startsWith('/'),
    stopReceived: false,
    tools: {},
    dialogAnsweredAt: null,
    dialogClosed: false,
  };
}

/**
 * The turn a journal is of, when claude has its prompt. The journal says whether
 * it does, or the log when the bot that typed it didn't live to note that.
 */
export function turnWithClaude(journal: Journal): SentTurn | undefined {
  const sent = journal.get<SentTurn>('turn');
  return sent && (journal.get('sent') === true || promptIsInLog(sent)) ? sent : undefined;
}

/** Whether the log says claude took the prompt. It never does for a slash command, which needn't write a record. */
export function promptIsInLog({ cwd, claudeSessionId, logSize, promptMarker, slashCommand }: SentTurn): boolean {
  if (slashCommand) return false;
  const log = readTurnInLog(cwd, claudeSessionId, logSize);
  const last = log && lastUserPromptIn(log.upToEnd);
  return last !== undefined && last.id !== promptMarker?.id;
}
