/**
 * Telegram refuses the answer to a button tap that waited too long. The tap still
 * has to do what the button says, so for the handler that answer went through.
 */

import { describe, it, expect } from 'vitest';
import { Bot } from 'grammy';
import { acceptLateTaps } from '../../src/telegram/late-taps.js';

function botRefusing(method: string, description: string): Bot {
  const bot = new Bot('123456789:TEST_TOKEN');
  bot.api.config.use(async (_prev, called) => (called === method
    ? { ok: false, error_code: 400, description }
    : { ok: true, result: true }) as never);
  acceptLateTaps(bot);
  return bot;
}

describe('answering a tap', () => {
  it('succeeds when it is too late for Telegram to take the answer', async () => {
    const bot = botRefusing('answerCallbackQuery',
      'Bad Request: query is too old and response timeout expired or query ID is invalid');
    await expect(bot.api.answerCallbackQuery('1')).resolves.toBe(true);
  });

  it('still fails for any other reason', async () => {
    const bot = botRefusing('answerCallbackQuery', 'Bad Request: MESSAGE_TOO_LONG');
    await expect(bot.api.answerCallbackQuery('1', { text: 'x'.repeat(300) })).rejects.toThrow('MESSAGE_TOO_LONG');
  });

  it('leaves what other calls come back with alone', async () => {
    const bot = botRefusing('sendMessage', 'Bad Request: query is too old');
    await expect(bot.api.sendMessage(1, 'hi')).rejects.toThrow('too old');
  });
});
