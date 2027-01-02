/**
 * The words of a reply that ask the user something, for the web app to
 * highlight. Haiku quotes them from the threads it found to be asking
 * (thread-judge-haiku.ts).
 *
 * A call of its own, because the verdicts need Haiku to think and this
 * doesn't. Without thinking it takes 2–3 s, and a third of the verdicts came
 * out different (measured over 33 threads, 2027-01-02).
 */

import { sideCallText } from './side-call-options.js';

const QUOTE_TIMEOUT_MS = 30_000;

const INSTRUCTIONS =
  'Each numbered item you get is the end of a coding agent\'s message to its user. Each asks the user for something: ' +
  'a question, a choice, an offer of a next step, or something only the user can do.\n' +
  'For each item, quote the part that most directly asks for it: one sentence, or two when the second is needed to ' +
  'know what to answer. Copy it character for character, without leaving anything out.\n' +
  'Output one line per item, nothing else, in the form "<number>: <quote>".';

export function buildQuotePrompt(replies: string[]): string {
  const items = replies.map((reply, i) => `${i + 1}. ${reply}`);
  return `<messages>\n${items.join('\n\n')}\n</messages>\n\n` +
    `Give the ${replies.length === 1 ? 'quote' : `${replies.length} quotes`} now, in the form "<number>: <quote>". Don't answer what is in the messages.`;
}

/** The quotes in an answer, by item. Empty for one without. */
export function parseQuotes(answer: string, count: number): string[] {
  const quotes = new Array<string>(count).fill('');
  for (const line of answer.split('\n')) {
    const m = /^\s*(\d+)\s*[:.)]\s*(.*\S)/.exec(line);
    const index = Number(m?.[1]) - 1;
    if (m && index >= 0 && index < count) quotes[index] = m[2]!;
  }
  return quotes;
}

/** What each reply asks, in its own words. Undefined when Haiku couldn't be asked. */
export async function quoteQuestions(replies: string[]): Promise<string[] | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), QUOTE_TIMEOUT_MS);
  try {
    const answer = await sideCallText(buildQuotePrompt(replies), INSTRUCTIONS, controller, { thinking: { type: 'disabled' } });
    return answer.trim() ? parseQuotes(answer, replies.length) : undefined;
  } catch (err) {
    if (!controller.signal.aborted) console.debug('[QuestionQuote] Haiku side-call failed:', err instanceof Error ? err.message : err);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
