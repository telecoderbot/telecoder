/**
 * Taps answered too late.
 *
 * Telegram only takes the answer to a button tap for a short while after the tap.
 * One that waited longer, behind a turn or while the bot restarted, still says
 * what it said, but answering it fails. A handler that answers first and then does
 * the work would stop there, and the tap would do nothing. The answer is only the
 * toast and the end of the button's spinner, both long gone by then, so a refusal
 * for being late counts as done.
 */

import type { Bot } from 'grammy';

const TOO_LATE = /query is too old|query ID is invalid/i;

export function acceptLateTaps(bot: Bot): void {
  bot.api.config.use(async (prev, method, payload, signal) => {
    const response = await prev(method, payload, signal);
    if (method !== 'answerCallbackQuery' || response.ok || !TOO_LATE.test(response.description)) return response;
    return { ok: true, result: true } as Awaited<ReturnType<typeof prev<typeof method>>>;
  });
}
