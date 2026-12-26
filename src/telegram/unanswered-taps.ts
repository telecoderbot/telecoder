/**
 * Taps whose answer doesn't get to Telegram.
 *
 * It takes the answer to a button tap only for a short while after the tap, so it
 * refuses that of one that waited longer, behind a turn or while the bot restarted.
 * Another gets lost because Telegram is out of reach. The answer is no more than the
 * toast and the end of the button's spinner. But a handler that answers first and
 * then does the work would stop there, and the tap would do nothing, or leave what
 * it began half done. So for the handlers the answer always gets there.
 */

import type { Bot } from 'grammy';
import { redactSecrets, sanitizeError } from '../utils/sanitize.js';

/** How Telegram refuses one that is late, which is nothing to put in the log. */
const TOO_LATE = /query is too old|query ID is invalid/i;

export function letTapsGoUnanswered(bot: Bot): void {
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (method !== 'answerCallbackQuery') return prev(method, payload, signal);
    const why = await prev(method, payload, signal).then(
      (response) => (response.ok ? undefined : redactSecrets(response.description)),
      (err: unknown) => sanitizeError(err),
    );
    if (why !== undefined && !TOO_LATE.test(why)) console.warn('[Taps] Could not answer a tap:', why);
    return { ok: true, result: true } as Awaited<ReturnType<typeof prev<typeof method>>>;
  });
}
