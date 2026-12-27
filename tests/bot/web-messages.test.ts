/** What is typed in the web app, through the whole bot: it has to end up where the same text from Telegram does. */

import { describe, expect, it, vi } from 'vitest';
import { CHAT, GROUP, WAIT, answer, askForSecret, callsTo, fx, hold, now, onDisk, pause, promptsAre, repliesTo, restart, send, textsSent, useWholeBot, waitingNotice } from '../helpers/whole-bot.js';

useWholeBot();

let count = 0;
/** The bot's modules are loaded anew for every bot. */
async function type(text: string, { id = `web-message-${++count}`, key = String(CHAT) } = {}) {
  const { takeWebMessage } = await import('../../src/bot/web-messages.js');
  return takeWebMessage(now.bot, { id, key, text });
}
const copies = () => callsTo('sendMessage').filter((call) => String(call.payload.text).startsWith('💻'));

/** A first message, so that the chat has a conversation. */
async function chatExists(): Promise<void> {
  send('first');
  await promptsAre('first');
}

describe('a message from the web app', () => {
  it('shows in Telegram without a buzz, and goes to Claude', async () => {
    await chatExists();
    await answer('first');
    const { as, handled } = await type('from the browser');
    expect(as).toBe('prompt');
    await promptsAre('first', 'from the browser');
    expect(copies().map((call) => call.payload)).toEqual([expect.objectContaining({ chat_id: CHAT, text: '💻 from the browser', disable_notification: true })]);
    let over = false;
    void handled.then(() => { over = true; });
    await pause(50);
    expect(over).toBe(false);
    await answer('from the browser');
    await handled;
  });

  it('waits its turn behind another, with a notice under its copy, and in the order they were sent', async () => {
    await chatExists();
    const land = hold({ text: /^💻 one/ });
    const both = [type('one'), type('two')];
    await pause(100);
    land();
    await Promise.all(both);
    expect(copies().map((call) => call.payload.text)).toEqual(['💻 one', '💻 two']);
    await waitingNotice(copies()[0]!.sentId!);
    expect(repliesTo(copies()[0]!.sentId!)).toHaveLength(1);
    await answer('first');
    await promptsAre('first', 'one');
    await answer('one');
    await promptsAre('first', 'one', 'two');
  });

  it('runs a command of the bot', async () => {
    await chatExists();
    expect((await type('/cancel')).as).toBe('command');
    await vi.waitFor(() => expect(textsSent()).toContain('🛑 Cancelled.'), WAIT);
  });

  it('goes once, however often the app sends it, over a restart too', async () => {
    await chatExists();
    await type('only once', { id: 'the-same-id' });
    await type('only once', { id: 'the-same-id' });
    await vi.waitFor(() => expect(onDisk()).toHaveLength(2), WAIT);
    await restart();
    await type('only once', { id: 'the-same-id' });
    await answer('first');
    await vi.waitFor(() => expect(fx.prompts).toContain('only once'), WAIT);
    await answer('only once');
    await pause(300);
    expect(fx.prompts.filter((prompt) => prompt === 'only once')).toHaveLength(1);
  });

  it('reaches Claude while Telegram takes nothing', async () => {
    await chatExists();
    await answer('first');
    await pause(200);
    fx.refusesUntil = Date.now() + 60_000;
    await type('during a block');
    await vi.waitFor(() => expect(fx.prompts).toContain('during a block'), WAIT);
  });

  it('keeps a secret out of Telegram', async () => {
    await chatExists();
    await askForSecret();
    expect((await type('hunter2')).as).toBe('answer');
    expect(JSON.stringify(fx.calls)).not.toContain('hunter2');
    expect(fx.prompts).toEqual(['first']);
  });

  it('is turned down for a chat the bot has nothing of, a group, and a bot on its way out', async () => {
    await chatExists();
    await expect(type('hi', { key: '1:999' })).rejects.toThrow('no such thread');
    await expect(type('hi', { key: String(GROUP) })).rejects.toThrow('group');
    const { beginClosing } = await import('../../src/utils/closing.js');
    beginClosing();
    await expect(type('hi')).rejects.toThrow('restarting');
    expect(copies()).toEqual([]);
  });
});
