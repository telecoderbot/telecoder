/**
 * A text of more than 4096 characters, which the sender's app cuts into messages
 * of their own.
 */

import { config } from '../config.js';

/** What fits in a message, in UTF-16 code units. */
const MAX_LENGTH = 4096;

/**
 * The shortest message that may have more parts coming. Apps cut at 4096
 * characters but back up to a paragraph or word break to do it, so the front part
 * can come out well short of that.
 */
export const SPLIT_PART_MIN_LENGTH = 2000;

/** Whether the rest of this text may still be on its way. */
export function mayHaveMore(text: string): boolean {
  return config.MESSAGE_BATCH_TIMEOUT_MS > 0 && text.length >= SPLIT_PART_MIN_LENGTH;
}

/**
 * What the cut behind a part took out. An app that finds white space to cut at
 * drops it, and mostly that's the end of a line. A key or a long URL has none, and
 * is cut right through. What's behind a part too short to be cut is a message of
 * its own.
 */
export function gapBehind(part: string): '' | '\n' {
  const cutThrough = part.length >= MAX_LENGTH || (part.length >= SPLIT_PART_MIN_LENGTH && !/\s/.test(part));
  return cutThrough ? '' : '\n';
}
