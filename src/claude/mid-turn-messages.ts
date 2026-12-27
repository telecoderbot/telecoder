/**
 * Handing Claude a message sent while it is working, at its next step.
 *
 * In a terminal a message typed during a turn does not wait for the turn to
 * end. Claude Code queues it, and Claude reads it as soon as the tool it is
 * running has finished, before it decides what to do next. Only a turn that
 * calls no further tool leaves the message for afterwards, as the next prompt.
 *
 * Here every message sent mid-turn waited for the end of the turn, however
 * long that was: "stop, wrong branch" arrived after the hour of work it was
 * meant to stop.
 *
 * The same moment is reachable without typing at a terminal that is busy
 * drawing a turn. Claude Code runs the PostToolUse hook when a tool finishes,
 * and whatever that hook answers as `additionalContext` is put in front of
 * Claude with the tool's result. The bot's hook already calls in here after
 * every tool, so a message that is waiting goes out as its answer.
 *
 * Typing the message into Claude Code's own queue was the other way to do it,
 * and was measured (2.1.332): it works, but a message still queued when the
 * turn ends is submitted by Claude Code as a turn of its own, at once, outside
 * the bot's turn and everything that streams one to the chat. With the hook, a
 * message no tool call came for is still in the bot's line when the turn ends,
 * and goes as the next prompt the way it always has.
 *
 * An answer can also get lost. The hook waits a few seconds and Claude goes on
 * without it, so one that comes late, after a restart of the bot, is read by nobody.
 * What Claude was given is in its log, with the result of the tool, and only that
 * tells for sure ({@link stepState}).
 *
 * Which messages are waiting, and whose they are, is the queue's to say
 * (bot/middleware/queued-messages.ts). It registers itself here, since it
 * already depends on the provider that would otherwise have to import it.
 */

import * as fs from 'fs';
import type { ContentBlock, JsonlRecord } from './session-jsonl.js';

/** The messages waiting for `sessionKey` that may go with the result of `step`, oldest first. */
export type MidTurnSource = (sessionKey: string, startedBy: number | undefined, step: ToolStep) => string[];

let source: MidTurnSource | undefined;

/** Called once at startup by the queue. */
export function setMidTurnSource(fn: MidTurnSource | undefined): void {
  source = fn;
}

/** In every note, by which it is known in the log. */
const PASSED_ON_BY = 'passed on by TeleCoder';

/** What Claude is told. The first line is the one Claude Code's own queue opens with. */
export function midTurnNote(messages: string[]): string {
  const opening = messages.length === 1
    ? 'The user sent a new message while you were working:'
    : 'The user sent new messages while you were working:';
  return `${opening}\n\n${messages.join('\n\n')}\n\n`
    + `(Sent in the Telegram chat during this turn and ${PASSED_ON_BY}, as Claude Code passes on `
    + 'a message typed while it works. It is the user\'s own: take it into account from here on. '
    + 'No separate turn will follow for it.)';
}

/** The messages in a {@link midTurnNote}, as one text, or undefined when it isn't one. */
export function messagesInNote(note: string): string | undefined {
  if (!note.includes(PASSED_ON_BY)) return undefined;
  return /^The user sent (?:a new message|new messages) while you were working:\n\n([\s\S]*)\n\n\(Sent in the Telegram chat during this turn/.exec(note)?.[1];
}

/**
 * What Claude Code lets a hook add. Of anything longer Claude is shown the start,
 * and the name of a file with all of it, which it may or may not read.
 */
const NOTE_MAX_CHARS = 10_000;

/** Whether Claude gets all of it when these go with the result of one tool call. */
export function fitsNextStep(messages: string[]): boolean {
  return midTurnNote(messages).length <= NOTE_MAX_CHARS;
}

/**
 * The PostToolUse hook's answer when messages are waiting, or null. The
 * property order matters: the hook's shell wrapper prints an answer that
 * opens with `{"hookSpecificOutput"` and nothing else (pty-spawn-config.ts).
 *
 * `body` is the hook's payload. A tool call inside a subagent carries the
 * subagent's `agent_id`, and its context is not the one the user is talking
 * to, so nothing is handed over there.
 */
export function midTurnHookAnswer(
  sessionKey: string, startedBy: number | undefined, body: Record<string, unknown>,
): { hookSpecificOutput: { hookEventName: 'PostToolUse'; additionalContext: string } } | null {
  if (!source || body.agent_id !== undefined) return null;
  const step = { log: String(body.transcript_path ?? ''), toolUseId: String(body.tool_use_id ?? '') };
  let messages: string[];
  try {
    messages = source(sessionKey, startedBy, step);
  } catch (err) {
    console.warn('[MidTurn] Could not read the waiting messages:', err instanceof Error ? err.message : err);
    return null;
  }
  if (messages.length === 0) return null;
  console.log(`[MidTurn] ${sessionKey}: handed Claude ${messages.length} message(s) at a tool boundary`);
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: midTurnNote(messages) } };
}

/** The opening of {@link midTurnHookAnswer} as JSON, which is what the hook's wrapper matches on. */
export const HOOK_ANSWER_PREFIX = '{"hookSpecificOutput"';

/** A tool call of Claude's, and the log it is in. */
export interface ToolStep {
  log: string;
  toolUseId: string;
}

/**
 * Where a call stands that messages can go with. Its result is written once its
 * hooks are done, and what those added right behind it, before Claude goes on.
 *  - `open`: no result yet, so a hook's answer still counts.
 *  - `over`: the result is in, and it isn't clear yet what came with it.
 *  - `carried`: messages from the chat came with it.
 *  - `missed`: Claude has gone on without any.
 */
export type StepState = 'open' | 'over' | 'carried' | 'missed';

/** How much of a log's end is read to find a call in it: at first, and at most. */
const TAIL_BYTES = 64 * 1024;
const TAIL_MAX_BYTES = 16 * 1024 * 1024;

/** What Claude's log says about a call. Undefined when it isn't in there, so nothing can be told from it. */
export function stepState({ log, toolUseId }: ToolStep): StepState | undefined {
  if (!log || !toolUseId) return undefined;
  try {
    for (let bytes = TAIL_BYTES; ; bytes *= 4) {
      const { lines, all } = lastLines(log, bytes);
      const at = lines.findIndex((line) => line.includes(toolUseId) && isCall(parse(line), toolUseId));
      if (at !== -1) return stateSince(lines.slice(at), toolUseId);
      if (all || bytes >= TAIL_MAX_BYTES) return undefined;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[MidTurn] Could not read the log:', err instanceof Error ? err.message : err);
    }
    return undefined;
  }
}

/** The state of the call that `lines` begin with. */
function stateSince([call, ...lines]: string[], toolUseId: string): StepState {
  const ended = lines.findIndex((line) => line.includes(toolUseId) && hasResult(parse(line), toolUseId));
  if (ended === -1) return 'open';
  const after = lines.slice(ended + 1);
  if (after.some((line) => line.includes(PASSED_ON_BY) && parse(line).attachment?.toolUseID === toolUseId)) return 'carried';
  const { id } = parse(call!).message ?? {};
  return after.some((line) => wentOn(parse(line), id)) ? 'missed' : 'over';
}

type LogRecord = JsonlRecord & { isSidechain?: boolean; message?: { id?: string }; attachment?: { toolUseID?: string } };

function parse(line: string): LogRecord {
  try {
    return JSON.parse(line) as LogRecord;
  } catch {
    return {};
  }
}

function blocksOf(rec: LogRecord): (ContentBlock & { id?: string; tool_use_id?: string })[] {
  const content = rec.message?.content;
  return Array.isArray(content) ? content : [];
}

function isCall(rec: LogRecord, toolUseId: string): boolean {
  return rec.type === 'assistant' && blocksOf(rec).some((block) => block.type === 'tool_use' && block.id === toolUseId);
}

function hasResult(rec: LogRecord, toolUseId: string): boolean {
  return rec.type === 'user' && blocksOf(rec).some((block) => block.tool_use_id === toolUseId);
}

/**
 * Whether a record is from after the calls of the answer `answerId` were done: Claude's
 * next answer, or a prompt. Not the result of a call that ran alongside.
 */
function wentOn(rec: LogRecord, answerId: string | undefined): boolean {
  if (rec.isSidechain) return false;
  if (rec.type === 'assistant') return rec.message?.id !== answerId;
  return rec.type === 'user' && !blocksOf(rec).some((block) => block.type === 'tool_result');
}

/** The whole lines in the last `bytes` of a file, and whether those are all it has. */
function lastLines(file: string, bytes: number): { lines: string[]; all: boolean } {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - bytes);
    const chunk = Buffer.alloc(size - start);
    fs.readSync(fd, chunk, 0, chunk.length, start);
    return { lines: chunk.toString('utf-8').split('\n').slice(start > 0 ? 1 : 0, -1), all: start === 0 };
  } finally {
    fs.closeSync(fd);
  }
}
