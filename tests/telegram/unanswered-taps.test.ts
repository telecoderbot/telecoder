/**
 * An answer to a button tap can fail to get to Telegram. The tap still has to do
 * what the button says, so for the handler that answer went through.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bot, type Transformer } from 'grammy';
import { letTapsGoUnanswered } from '../../src/telegram/unanswered-taps.js';

const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
afterEach(() => { warn.mockClear(); });

function botWhere(method: string, fails: () => unknown): Bot {
  const bot = new Bot('123456789:TEST_TOKEN');
  bot.api.config.use((async (_prev, called) => (called === method ? fails() : { ok: true, result: true })) as Transformer);
  letTapsGoUnanswered(bot);
  return bot;
}
const refusing = (method: string, description: string) => botWhere(method, () => ({ ok: false, error_code: 400, description }));

describe('answering a tap', () => {
  it('succeeds when it is too late for Telegram to take the answer', async () => {
    const bot = refusing('answerCallbackQuery',
      'Bad Request: query is too old and response timeout expired or query ID is invalid');
    await expect(bot.api.answerCallbackQuery('1')).resolves.toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('succeeds when the answer is refused or lost for another reason, which the log has', async () => {
    const refused = refusing('answerCallbackQuery', 'Bad Request: MESSAGE_TOO_LONG');
    await expect(refused.api.answerCallbackQuery('1', { text: 'x'.repeat(300) })).resolves.toBe(true);
    const lost = botWhere('answerCallbackQuery', () => { throw new Error('connect ECONNREFUSED'); });
    await expect(lost.api.answerCallbackQuery('1')).resolves.toBe(true);
    expect(warn.mock.calls.map((args) => args.join(' '))).toEqual([
      expect.stringContaining('MESSAGE_TOO_LONG'), expect.stringContaining('ECONNREFUSED'),
    ]);
  });

  it('leaves what other calls come back with alone', async () => {
    const bot = refusing('sendMessage', 'Bad Request: query is too old');
    await expect(bot.api.sendMessage(1, 'hi')).rejects.toThrow('too old');
  });
});
