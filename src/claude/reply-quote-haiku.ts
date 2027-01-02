/**
 * The words of a reply that you need in order to act, for the web app to
 * highlight: what it asks you, or else what is left for you to do. Haiku quotes
 * them, once it has given the thread a verdict (thread-judge-haiku.ts).
 *
 * A call of its own, so /threads and /threadcleanup, which share the verdicts,
 * don't wait for quotes they don't show. It takes 2-6 s, without thinking.
 */

import { sideCallText } from './side-call-options.js';

const QUOTE_TIMEOUT_MS = 30_000;
/** With dozens of long replies in one call, a quote sometimes came back under the number of another. */
const GROUP = 8;

export interface ReplyToQuote {
  /** The end of it. */
  text: string;
  /** It asks the user something, so there is always something to quote. */
  asks: boolean;
}

const ANSWER_FORM = 'in the form "<number>: <quote>" or "<number>: NONE"';
const INSTRUCTIONS =
  'Each numbered item you get is the end of a coding agent\'s message to its user. For each, quote the part the user ' +
  'most needs in order to act: what it asks them, or else what is left for them to do or decide. Copy it character ' +
  'for character, without leaving anything out: one sentence, or two when the second is needed to know what to do.\n' +
  'An item marked [ASKS] asks the user for something, so it always has such a part. Of the others, many have none: ' +
  'write NONE when nothing is left for the user to do. What the agent did, found or explains is not something to act ' +
  'on, and neither is something that only matters if a problem comes up later.\n' +
  `Output one line per item, nothing else, ${ANSWER_FORM}.`;

export function buildQuotePrompt(replies: ReplyToQuote[]): string {
  const items = replies.map(({ text, asks }, i) => `${i + 1}. ${asks ? '[ASKS] ' : ''}${text}`);
  return `<messages>\n${items.join('\n\n')}\n</messages>\n\n` +
    `Give the ${replies.length === 1 ? 'quote' : `${replies.length} quotes`} now, one line each, ${ANSWER_FORM}. Don't answer what is in the messages.`;
}

/** The quotes in an answer, by item. Empty for one without. */
export function parseQuotes(answer: string, count: number): string[] {
  const quotes = new Array<string>(count).fill('');
  for (const line of answer.split('\n')) {
    const m = /^\s*(\d+)\s*[:.)]\s*(.*\S)/.exec(line);
    const index = Number(m?.[1]) - 1;
    if (m && index >= 0 && index < count && !/^\W*NONE\b/.test(m[2]!)) quotes[index] = m[2]!;
  }
  return quotes;
}

async function quoteGroup(replies: ReplyToQuote[]): Promise<string[] | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), QUOTE_TIMEOUT_MS);
  try {
    const answer = await sideCallText(buildQuotePrompt(replies), INSTRUCTIONS, controller, { thinking: { type: 'disabled' } });
    return answer.trim() ? parseQuotes(answer, replies.length) : undefined;
  } catch (err) {
    if (!controller.signal.aborted) console.debug('[ReplyQuote] Haiku side-call failed:', err instanceof Error ? err.message : err);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What to act on in each reply, in its own words; empty when there is nothing.
 * One after the other, as each group starts a claude. It stops at a group that
 * Haiku gave nothing for, so the answer can be shorter than what was asked.
 */
export async function quoteReplies(replies: ReplyToQuote[], quote: typeof quoteGroup = quoteGroup): Promise<string[]> {
  const quotes: string[] = [];
  for (let i = 0; i < replies.length; i += GROUP) {
    const group = await quote(replies.slice(i, i + GROUP));
    if (!group) break;
    quotes.push(...group);
  }
  return quotes;
}
