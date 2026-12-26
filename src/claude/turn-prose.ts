/**
 * Tracks assistant prose already delivered to Telegram *during* a PTY turn.
 *
 * A pty has no streaming text channel. The turn's prose is scraped from
 * Claude Code's JSONL log at end-of-turn (lastAssistantTurnText) and posted
 * as one message. That is fine right up until the model stops mid-turn to ask a
 * question: everything it wrote to explain the choice is still sitting
 * undelivered in the log, so the buttons arrive with no reasoning attached and
 * the explanation only lands after the user has already picked.
 *
 * The ask_user bridge fixes that by flushing the prose written so far as its
 * own message just above the question, and recording it here. At end-of-turn
 * the provider strips what was already sent so the user doesn't read it twice.
 *
 * Kept in the turn's journal, so each turn starts without any, and one that
 * goes on after a restart still knows what it has sent.
 */

import type { Journal } from './journal.js';

/**
 * How lastAssistantTurnText joins consecutive assistant text records. The
 * flushed text is always a prefix of the end-of-turn text under this same
 * join, which is what makes the strip below a plain prefix match.
 */
const RECORD_SEPARATOR = '\n\n';

/** Remember the full run of turn prose that has now been sent to the chat. */
export function recordDeliveredProse(journal: Journal, text: string): void {
  if (text) journal.set('delivered', text);
}

/** What has been delivered so far this turn, if anything. */
export function deliveredProse(journal: Journal): string | undefined {
  return journal.get('delivered');
}

/**
 * Return the part of `full` that hasn't been delivered yet.
 *
 * Deliberately conservative: if `full` doesn't actually start with what we
 * delivered — a screen-scrape fallback, a compaction rewriting the log, a
 * session swapped underneath us — nothing is stripped. Showing a paragraph
 * twice is a cosmetic annoyance; silently eating the model's answer is not.
 */
export function stripDeliveredPrefix(full: string, alreadyDelivered: string | undefined): string {
  if (!alreadyDelivered || !full) return full;
  if (full === alreadyDelivered) return '';
  if (!full.startsWith(alreadyDelivered)) return full;

  const rest = full.slice(alreadyDelivered.length);
  // Only a record boundary counts as a real continuation. What we delivered is
  // always a whole run of joined records, so anything else means the two
  // strings merely happen to share a prefix — cutting there would behead the
  // reply mid-sentence.
  if (!rest.startsWith(RECORD_SEPARATOR)) return full;
  return rest.slice(RECORD_SEPARATOR.length);
}

/**
 * A turn's text, split into what is still to send and what went out while
 * the turn ran. `sentEarlier` is set only when it was really taken off the
 * front: a reply {@link stripDeliveredPrefix} left whole is sent whole, and
 * calling part of it sent already would be claiming it twice.
 */
export function splitDelivered(
  full: string, alreadyDelivered: string | undefined,
): { text: string; sentEarlier?: string } {
  const text = stripDeliveredPrefix(full, alreadyDelivered);
  return text === full || !alreadyDelivered ? { text } : { text, sentEarlier: alreadyDelivered };
}
