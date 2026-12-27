/** Telegram refuses all the bot sends for a while, because it sent too much. */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { answer, callsTo, CHAT, fx, HOME, promptsAre, restart, send, textsSent, useWholeBot } from '../helpers/whole-bot.js';

const LONG = { timeout: 15_000, interval: 50 };
const waiting = () => (JSON.parse(fs.readFileSync(path.join(HOME, '.telecoder', 'outbox-123456789.json'), 'utf-8')) as {
  held: { method: string; payload: { text?: string } }[];
}).held;
const refuseFor = (ms: number) => { fx.refusesUntil = Date.now() + ms; };
const answersSent = () => textsSent().filter((text) => text.startsWith('answer to'));

describe('while Telegram refuses what the bot sends', () => {
  useWholeBot();

  it('gives Claude what is asked, and sends the answers in order afterwards', async () => {
    refuseFor(3_000);
    send('first');
    await promptsAre('first');
    await answer('first');
    send('second');
    await promptsAre('first', 'second');
    await answer('second');
    await vi.waitFor(() => expect(waiting().map((h) => h.payload.text)).toEqual(['answer to first', 'answer to second']), LONG);
    expect(answersSent()).toEqual([]);
    await vi.waitFor(() => expect(answersSent()).toEqual(['answer to first', 'answer to second']), LONG);
    await vi.waitFor(() => expect(waiting()).toEqual([]), LONG);
  });

  it('keeps the answer of a turn it was showing, and lets go of its live message', async () => {
    send('first');
    await promptsAre('first');
    const live = fx.calls.find((c) => c.method === 'sendMessage' && /\.\.\./.test(String(c.payload.text)))!.sentId;
    refuseFor(2_000);
    await answer('first');
    await vi.waitFor(() => expect(answersSent()).toEqual(['answer to first']), LONG);
    const gone = callsTo('deleteMessage').some((c) => c.payload.message_id === live);
    const pointed = callsTo('editMessageText').some((c) => c.payload.message_id === live);
    expect(gone || pointed).toBe(true);
  });

  it('keeps them over a restart', async () => {
    refuseFor(60_000);
    send('first');
    await promptsAre('first');
    await answer('first');
    await vi.waitFor(() => expect(waiting()).toHaveLength(1), LONG);
    await restart();
    expect(fx.prompts).toEqual([]);
    fx.refusesUntil = 0;
    await vi.waitFor(() => expect(answersSent()).toEqual(['answer to first']), LONG);
    await new Promise((resolve) => { setTimeout(resolve, 1500); });
    expect(answersSent()).toHaveLength(1);
  });

  it('shows a turn that is still running once Telegram takes it again', async () => {
    refuseFor(1_500);
    send('first');
    await promptsAre('first');
    await vi.waitFor(() => expect(callsTo('sendMessage').filter((c) => c.payload.chat_id === CHAT)).toHaveLength(1), LONG);
    await answer('first');
    await vi.waitFor(() => {
      const shown = [...callsTo('sendMessage'), ...callsTo('editMessageText')].map((c) => c.payload.text);
      expect(shown.filter((text) => text === 'answer to first')).toHaveLength(1);
    }, LONG);
  });

  it('keeps word of a turn that failed', async () => {
    fx.claudeGone = false;
    refuseFor(60_000);
    send('first');
    await promptsAre('first');
    fx.claudeGone = true;
    await restart();
    await vi.waitFor(() => expect(waiting().map((h) => h.payload.text)).toEqual([
      expect.stringContaining('I was interrupted'), '📝 Last prompt:', 'first',
    ]), LONG);
  });
});
