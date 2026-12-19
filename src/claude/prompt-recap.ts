/**
 * The footer's recap: what the user has been asking lately, in their own
 * words, so a glance at the end of a reply says what the conversation is
 * about.
 *
 * Read back, a conversation is easiest to place by its prompts rather than by
 * the replies, which use the assistant's words, not the user's. The last few
 * prompts don't do it alone: a turn often starts from a "yeah" or an "ok",
 * which says nothing without the question it answered, and that question is
 * the assistant's. So a Haiku side call reads the last prompts, with the
 * assistant's message before each short one, and writes two lines: what the
 * conversation is on, and what the user asked or decided just now.
 *
 * Claude Code's own session recap is something else: the goal and the next
 * action, from the whole conversation, in Claude's words. `/recap` sent from
 * Telegram gets one as its reply. The one it shows by itself waits for the
 * terminal to lose focus and get it back, which no pty driven from here does.
 */

import { sideCallText } from './side-call-options.js';
import { readRecentTurns } from './session-jsonl.js';
import { promptLabel, cutLabel } from '../telegram/prompt-label.js';

export interface PromptRecap {
  /** What the conversation is about. */
  on: string;
  /** What the user asked or decided most recently, addressed to them. */
  now: string;
}

/** A prompt, with the assistant's message it followed. */
export interface RecapTurn {
  prompt: string;
  before?: string;
}

/** What a recap is written from. */
export interface RecapInput {
  turns: RecapTurn[];
  /** The last recap's "On", to keep unless the subject has moved on. */
  previousOn?: string;
  /** The project's folder name, which the footer shows already. */
  project?: string;
}

// With thinking off a recap takes 2–3 s. With it on, Haiku thought for half a
// minute over the same input, and wrote no better a recap.
const RECAP_TIMEOUT_MS = 20_000;
// Enough for the subject to show past a run of short replies. In a trial over
// real sessions, six missed it where ten found it.
const RECAP_PROMPTS = 10;
// A prompt this short is most likely an answer to the assistant's last
// message, which then goes in as well.
const SHORT_PROMPT_WORDS = 6;
const PROMPT_MAX = 700;
const BEFORE_MAX = 600;
// Haiku is asked for far less; these only stop a runaway answer.
const ON_MAX = 120;
const NOW_MAX = 220;

export const RECAP_SYSTEM_PROMPT = `You write a short reminder of what the user has been asking in a conversation with a coding assistant. They read it at a glance to remember what the conversation is about. Output ONLY the reminder, in this exact shape, no preamble, no quotes:
On: <what the conversation is about>
Now: <what they asked or decided most recently>

Rules:
- "On" names the subject the recent prompts share (the thing being worked on), in under 10 words. Look back over all the prompts for it, not only the last one. Name the specific feature or task, never just the project, and never a catch-all like "fixes and updates".
- If a previous "On" is given, repeat it word for word unless the latest prompts have clearly moved to a different subject.
- "Now" says what the LAST prompt asked or decided, addressed to the user: "you asked…", "you agreed…", "you chose…". Under 20 words. Bring in the one before it only when the last one makes no sense without it.
- Use the user's own words and terms. Don't swap in synonyms or jargon they didn't use. Write in the language the user wrote in.
- Short replies like "yeah", "ok", "do it", "2" answer the assistant's message before them. Say what the user agreed to or chose, using that message only to resolve it. If you can't tell what they agreed to, quote their words instead of guessing.
- Never summarize the assistant's work, findings or answers. Only what the user asked, decided or chose.
- Never ask the user anything or comment on the conversation. A prompt that looks cut off is recapped as it stands.`;

const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * The last prompts of a session, each with the assistant's message before it,
 * from its log. `latest` is the prompt the recap is for: it's sent before the
 * turn starts, when the log may not have it yet.
 */
export function recapTurns(workingDirectory: string, sessionId: string | undefined, latest: string): RecapTurn[] {
  const turns: RecapTurn[] = [];
  let before: string | undefined;
  // Twice as many turns as prompts wanted: each prompt has a reply.
  for (const turn of sessionId ? readRecentTurns(workingDirectory, sessionId, RECAP_PROMPTS * 2 + 1) : []) {
    if (turn.role === 'assistant') {
      before = turn.text;
      continue;
    }
    const prompt = promptLabel(turn.text);
    if (prompt) turns.push({ prompt, before });
    before = undefined;
  }
  const label = promptLabel(latest);
  if (label && turns.at(-1)?.prompt !== label) turns.push({ prompt: label, before });
  return turns.slice(-RECAP_PROMPTS);
}

/**
 * The part of the assistant's message that a short reply answers: up to its
 * last paragraph with a question in it, or else its end. That question is
 * usually near the end, but not always last: a list of sources can follow
 * it, and the end alone was then only links. The paragraph before the
 * question comes too, as far as it fits, because a question often points back
 * at it: "Should I start with those two?"
 */
export function answeredPart(message: string): string {
  const paragraphs = message.split(/\n\s*\n/).map(oneLine).filter(Boolean);
  let asked = -1;
  for (let i = paragraphs.length - 1; i >= 0 && asked < 0; i--) {
    if (/\?(\s|$)/.test(paragraphs[i]!)) asked = i;
  }
  const part = paragraphs.slice(0, asked < 0 ? undefined : asked + 1).join(' ');
  return part.length <= BEFORE_MAX ? part : `… ${part.slice(-BEFORE_MAX)}`;
}

/**
 * The side call's message: the project and the previous "On" when there are
 * any, then the prompts oldest first, each short one after the message it
 * answers.
 *
 * Without the previous "On", the subject was guessed afresh from each run of
 * prompts. Over prompts that touched a few things it came out broad ("SJS
 * platform fixes and releases") and changed from one message to the next. The
 * topic call keeps its subject the same way.
 */
export function buildRecapInput({ turns, previousOn, project }: RecapInput): string {
  const lines: string[] = [];
  if (project) lines.push(`Project: ${project} (shown next to the reminder already, so "On" must not be just this)`);
  if (previousOn) lines.push(`Previous On: ${previousOn}`);
  if (lines.length > 0) lines.push('');
  lines.push('Recent conversation, oldest first:', '');
  for (const { prompt, before } of turns) {
    if (before && wordCount(prompt) <= SHORT_PROMPT_WORDS) {
      lines.push(`[Assistant, just before (context only): ${answeredPart(before)}]`);
    }
    lines.push(`User: ${cutLabel(oneLine(prompt), PROMPT_MAX)}`, '');
  }
  return lines.join('\n');
}

function cleanPart(raw: string, max: number): string | undefined {
  // Markdown around the line, and quotes only when they wrap all of it: a
  // line can end on a quote of the user's own words.
  const cleaned = raw.trim()
    .replace(/^[*_`]+|[*_`]+$/g, '')
    .replace(/^(["'])(.*)\1$/, '$2')
    .trim();
  return cleaned ? cutLabel(cleaned, max) : undefined;
}

/** Haiku's answer as a recap, or undefined when it isn't in the asked shape. */
export function parseRecap(raw: string): PromptRecap | undefined {
  const field = (name: string) => raw.match(new RegExp(`^\\s*\\**${name}\\**:\\**\\s*(.+)$`, 'im'))?.[1];
  const on = cleanPart(field('On') ?? '', ON_MAX);
  // Told not to, Haiku still sometimes ends on a question for the user: "— do
  // you want it removed or changed?". The recap is what was asked, not that.
  const now = cleanPart((field('Now') ?? '').replace(/\s*(?:—|–|--|;)[^—–;]*\?\s*$/, ''), NOW_MAX);
  if (!on || !now) return undefined;
  // "you asked…" reads as a sentence on a line of its own.
  return { on, now: now.charAt(0).toUpperCase() + now.slice(1) };
}

async function recapWithHaiku(input: RecapInput): Promise<PromptRecap | undefined> {
  if (input.turns.length === 0) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RECAP_TIMEOUT_MS);
  try {
    return parseRecap(await sideCallText(buildRecapInput(input), RECAP_SYSTEM_PROMPT, controller, {
      thinking: { type: 'disabled' },
    }));
  } catch (err) {
    if (!controller.signal.aborted) {
      console.debug('[Recap] Haiku side-call failed:', err instanceof Error ? err.message : err);
    }
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

// ── Per-session state ────────────────────────────────────────────────────

interface RecapState {
  recap?: PromptRecap;
  /** The call for the latest prompt, while it runs. */
  pending?: Promise<void>;
  /** Which request is the latest: an older one that finishes later is dropped. */
  request: number;
  /**
   * The last recap's "On", kept while the next is written and when one
   * fails, so the next call can keep the subject.
   */
  lastOn?: string;
}

const states = new Map<string, RecapState>();

/** The recap for the session's latest prompt, once there is one. */
export function getRecap(sessionKey: string): PromptRecap | undefined {
  return states.get(sessionKey)?.recap;
}

/** Settles when the call for the latest prompt has, if one is running. */
export function recapPending(sessionKey: string): Promise<void> | undefined {
  return states.get(sessionKey)?.pending;
}

/** Forget the recap: the conversation it was about is gone. */
export function clearRecap(sessionKey: string): void {
  const state = states.get(sessionKey);
  if (!state) return;
  // Bumped so a call still running doesn't bring the old one back.
  states.set(sessionKey, { request: state.request + 1 });
}

/**
 * Recap the session up to `turns`' last prompt. The recap before it is
 * dropped at once: it's about the prompt before, and a footer that shows it
 * under this one's reply would say the wrong thing. Its "On" goes to the new
 * call, to keep. Undefined is `fetch` failing, which leaves no recap, as the
 * topic shows when there's none.
 */
export function requestRecap(
  sessionKey: string,
  turns: RecapTurn[],
  {
    project,
    fetch = recapWithHaiku,
  }: { project?: string; fetch?: (input: RecapInput) => Promise<PromptRecap | undefined> } = {},
): Promise<void> {
  const before = states.get(sessionKey);
  const request = (before?.request ?? 0) + 1;
  const lastOn = before?.lastOn;
  const pending = fetch({ turns, previousOn: lastOn, project }).then(
    (recap) => {
      if (states.get(sessionKey)?.request !== request) return;
      states.set(sessionKey, { recap, request, lastOn: recap?.on ?? lastOn });
    },
    () => {
      if (states.get(sessionKey)?.request === request) states.set(sessionKey, { request, lastOn });
    },
  );
  states.set(sessionKey, { pending, request, lastOn });
  return pending;
}
