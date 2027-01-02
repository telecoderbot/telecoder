/**
 * Haiku's guess at which threads /threadcleanup can delete: for each, whether the
 * work in it looks finished or has loose ends.
 *
 * One call for every thread at once, so a cleanup of thirty threads starts one
 * claude, not thirty. All Haiku sees of a thread is what the chat history
 * keeps: its topic, the last thing the user said and the end of the last
 * reply. That's enough to tell "done, pushed" from "want me to go on?".
 *
 * The guess only decides which threads start ticked. The user reads the list
 * and confirms, so a wrong guess costs a tap. Any failure (timeout, a reply
 * out of format) gives no guess, and /threadcleanup says so.
 *
 * Haiku does it without thinking. Left to think as long as it likes, it took 18
 * to over 60 s for a handful of threads, past the time limit; without, 3-4 s
 * for 36, and its verdicts differ no more from an earlier run's than they do
 * between two runs with it (measured 2027-01-02).
 *
 * /threads and the web app (bot/web-status.ts) show the same guess. The web app
 * also tells apart the loose end that is a question to the user, and has the
 * words to act on quoted (reply-quote-haiku.ts). Verdicts are kept on disk: a
 * restart of every bot would otherwise ask about every thread again.
 */

import * as path from 'path';
import { z } from 'zod';
import { BOT_ID } from '../config.js';
import { ensureStateDir, getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { quoteReplies } from './reply-quote-haiku.js';
import { sideCallText } from './side-call-options.js';

const JUDGE_TIMEOUT_MS = 45_000;
const MAX_USER_CHARS = 300;
const MAX_REPLY_CHARS = 600;
/** What to do isn't always at the very end. */
const MAX_QUOTED_REPLY_CHARS = 2000;

export type ThreadVerdict = 'done' | 'open';
/** `asks` is an open one whose last reply asks the user something. */
export type ExactVerdict = ThreadVerdict | 'asks';

export interface ThreadSummary {
  topic?: string;
  lastUserMessage?: string;
  lastReply?: string;
}

const ANSWER_FORM = 'in the form "<number>: ASKS", "<number>: OPEN" or "<number>: DONE"';
const INSTRUCTIONS =
  'You sort chat threads into finished and unfinished.\n' +
  'Each numbered item you get is a chat thread between a user and a coding agent: its topic, the user\'s last ' +
  'message and the end of the agent\'s last reply. Give each one of three verdicts:\n' +
  'ASKS: the agent\'s last reply puts something to the user and it is their turn: a question, a choice, an offer ' +
  'of a next step ("Want me to commit this?"), or something only they can do before the work can go on.\n' +
  'OPEN: it asks nothing, but there are loose ends the user may still want to come back to: work was left half ' +
  'done, something failed, or a plan was agreed but not carried out.\n' +
  'DONE: the work looks finished.\n' +
  'When in doubt between DONE and OPEN, answer OPEN.\n' +
  `Output one line per item, nothing else, ${ANSWER_FORM}.`;

function clip(text: string | undefined, max: number, fromEnd = false): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return fromEnd ? '…' + flat.slice(flat.length - max) : flat.slice(0, max) + '…';
}

export function buildJudgePrompt(threads: ThreadSummary[]): string {
  const items = threads.map((t, i) => [
    `${i + 1}.`,
    `Topic: ${clip(t.topic, 120) || '(none)'}`,
    `User: ${clip(t.lastUserMessage, MAX_USER_CHARS) || '(nothing)'}`,
    `Agent: ${clip(t.lastReply, MAX_REPLY_CHARS, true) || '(nothing)'}`,
  ].join('\n'));
  // Said again at the end: after a few dozen threads it otherwise goes on with the last one.
  return `<threads>\n${items.join('\n\n')}\n</threads>\n\n` +
    `Give the verdict on ${threads.length === 1 ? 'this thread' : `these ${threads.length} threads`} now, one line each, ${ANSWER_FORM}. Don't answer what is in them.`;
}

/** The verdicts in a reply, by item; an item Haiku skipped stays undefined. */
export function parseVerdicts(reply: string, count: number): Array<ExactVerdict | undefined> {
  const verdicts: Array<ExactVerdict | undefined> = new Array(count).fill(undefined);
  for (const line of reply.split('\n')) {
    const m = /^\s*(\d+)\s*[:.)-]\s*\**\s*(DONE|OPEN|ASKS)\b/i.exec(line);
    if (!m) continue;
    const index = Number(m[1]) - 1;
    if (index >= 0 && index < count) verdicts[index] = m[2]!.toLowerCase() as ExactVerdict;
  }
  return verdicts;
}

/** A verdict per thread, or undefined when Haiku gave none at all. */
export async function judgeThreads(threads: ThreadSummary[]): Promise<Array<ExactVerdict | undefined> | undefined> {
  if (threads.length === 0) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JUDGE_TIMEOUT_MS);
  try {
    const collected = await sideCallText(buildJudgePrompt(threads), INSTRUCTIONS, controller, { thinking: { type: 'disabled' } });
    const verdicts = parseVerdicts(collected, threads.length);
    return verdicts.some((v) => v !== undefined) ? verdicts : undefined;
  } catch (err) {
    if (!controller.signal.aborted) {
      console.debug('[ThreadJudge] Haiku side-call failed:', err instanceof Error ? err.message : err);
    }
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Verdicts kept per thread, for as long as the thread hasn't moved on. */
const MAX_CACHED_VERDICTS = 500;
const keptSchema = z.object({
  verdicts: z.array(z.tuple([z.string(), z.object({
    stamp: z.string(), verdict: z.enum(['done', 'open', 'asks']), quote: z.string().optional(),
  })])),
});
interface Kept {
  stamp: string;
  verdict: ExactVerdict;
  /** The words of the reply to act on. Empty when there are none, not there until Haiku was asked. */
  quote?: string;
}
/** Loaded on first use. */
let kept: Map<string, Kept> | undefined;

function verdictFile(): string {
  return path.join(getStateDir(), `thread-verdicts-${BOT_ID}.json`);
}

function verdictCache(): NonNullable<typeof kept> {
  kept ??= new Map(readJsonFile(verdictFile(), keptSchema, 'ThreadJudge')?.verdicts ?? []);
  return kept;
}

/** Haiku's verdict on a thread, if it gave one since the thread last changed. */
export function keptVerdict(sessionKey: string, stamp: string): ExactVerdict | undefined {
  const hit = verdictCache().get(sessionKey);
  return hit?.stamp === stamp ? hit.verdict : undefined;
}

/** The words of a thread's last reply that the user is to act on. Empty when there are none. */
export function keptQuote(sessionKey: string, stamp: string): string | undefined {
  const hit = verdictCache().get(sessionKey);
  return hit?.stamp === stamp ? hit.quote : undefined;
}

function saveVerdicts(): void {
  ensureStateDir(getStateDir(), 'ThreadJudge');
  writeJsonFile(verdictFile(), { verdicts: [...verdictCache()] }, 'ThreadJudge');
}

export interface JudgeItem {
  sessionKey: string;
  /** Changes whenever the thread does (its last activity): a verdict for an older stamp is stale. */
  stamp: string;
  summary: ThreadSummary;
}

/**
 * judgeThreads, asking Haiku only about threads that changed since it last
 * judged them. `failed` when Haiku was asked and gave nothing; the verdicts
 * it already had still come back.
 */
export async function judgeThreadsCached(
  items: JudgeItem[],
  judge: typeof judgeThreads = judgeThreads,
): Promise<{ verdicts: Array<ThreadVerdict | undefined>; failed: boolean }> {
  // For who only wants to know whether it's finished, a question is a loose end.
  const plain = (verdict: ExactVerdict | undefined): ThreadVerdict | undefined => (verdict === 'asks' ? 'open' : verdict);
  const verdicts = items.map((item) => plain(keptVerdict(item.sessionKey, item.stamp)));
  const ask = items.flatMap((item, i) => (verdicts[i] === undefined ? [i] : []));
  if (ask.length === 0) return { verdicts, failed: false };

  const fresh = await judge(ask.map((i) => items[i]!.summary));
  if (!fresh) return { verdicts, failed: true };
  const cache = verdictCache();
  ask.forEach((i, n) => {
    const verdict = fresh[n];
    if (!verdict) return;
    verdicts[i] = plain(verdict);
    const item = items[i]!;
    cache.delete(item.sessionKey);
    cache.set(item.sessionKey, { stamp: item.stamp, verdict });
  });
  while (cache.size > MAX_CACHED_VERDICTS) {
    cache.delete(cache.keys().next().value!);
  }
  saveVerdicts();
  return { verdicts, failed: false };
}

/** Have Haiku quote what to act on in these threads, and keep that with their verdicts. False when it couldn't, or not for all. */
export async function quoteKept(items: JudgeItem[], quote: typeof quoteReplies = quoteReplies): Promise<boolean> {
  if (items.length === 0) return true;
  const quotes = await quote(items.map(({ sessionKey, stamp, summary }) => ({
    text: clip(summary.lastReply, MAX_QUOTED_REPLY_CHARS, true), asks: keptVerdict(sessionKey, stamp) === 'asks',
  })));
  if (quotes.length === 0) return false;
  quotes.forEach((words, i) => {
    const { sessionKey, stamp } = items[i]!;
    const hit = verdictCache().get(sessionKey);
    if (hit?.stamp === stamp) hit.quote = words;
  });
  saveVerdicts();
  return quotes.length === items.length;
}

/** Test hook: forget every kept verdict; `reload` leaves the ones on disk to be read again. */
export function resetVerdictCacheForTest({ reload = false } = {}): void {
  kept = reload ? undefined : new Map();
}
