/**
 * Prompt suggestions awaiting a button tap.
 *
 * When Claude Code surfaces a speculative next-prompt at end-of-turn, the
 * UI layer offers it with a callback like `sgt:<id>`: on a button under the
 * response when it is short, on a card of its own when it is not. The text
 * itself may not fit in the button, so it is kept (utils/kept-buttons.ts).
 *
 * Suggestions expire so stale buttons from yesterday's conversation can't
 * accidentally resurrect old prompts long after the context has moved on, and a
 * suggestion works once: whoever sends it drops it.
 */

import { z } from 'zod';
import { keptButtons } from '../utils/kept-buttons.js';

const suggestionSchema = z.object({
  text: z.string(),
  sessionKey: z.string(),
  /**
   * How the suggestion was offered, which decides what a tap should do to the
   * message the button sits on.
   *   - `button`: the text is on the button, under the assistant's reply; the
   *     tap echoes it so the chat records what was sent.
   *   - `card`: the text is in its own message above the button; the tap
   *     rewrites that message instead, since echoing would just repeat it.
   */
  presentation: z.enum(['button', 'card']),
});

export type Suggestion = z.infer<typeof suggestionSchema>;
export type SuggestionPresentation = Suggestion['presentation'];

const suggestions = keptButtons('suggestions', suggestionSchema, { ttlMs: 30 * 60 * 1000, max: 256 });

export function storeSuggestion(
  sessionKey: string,
  text: string,
  presentation: SuggestionPresentation = 'button',
): string {
  return suggestions.keep({ text, sessionKey, presentation });
}

export const getSuggestion = (id: string): Suggestion | undefined => suggestions.get(id);

/** It was tapped. Undefined when it had expired by then, or was sent before. */
export const claimSuggestion = (id: string): Suggestion | undefined => suggestions.claim(id);

export const dropSuggestion = (id: string): void => suggestions.drop(id);
