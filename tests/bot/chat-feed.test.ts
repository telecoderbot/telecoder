/** What the web app has of what the bot says itself, through the whole bot, with and without a Telegram that takes it. */

import { describe, expect, it, vi } from 'vitest';
import { CHAT, WAIT, answer, askForSecret, callsTo, fx, later, now, pause, promptsAre, send, textsSent, updateFor, useWholeBot, waitingBehindATurn } from '../helpers/whole-bot.js';

useWholeBot();

const KEY = String(CHAT);
/** The bot's modules are loaded anew for every bot. */
const feed = async () => (await import('../../src/telegram/chat-feed.js')).feedOf(KEY)
  // How to turn on threads, which a new bot says first.
  .filter(({ text }) => !text.startsWith('🧵'));
const said = async () => (await feed()).map(({ kind, text }) => [kind, text.split('\n')[0]]);
const open = async () => (await import('../../src/bot/web-status.js')).openQuestions(KEY);
const refuseFor = (ms: number) => { fx.refusesUntil = Date.now() + ms; };

async function press(id: number, label: string) {
  const { takeWebTap } = await import('../../src/bot/web-taps.js');
  const entry = (await feed()).find((one) => one.id === id)!;
  const button = entry.rows.flat().find(({ text }) => text.includes(label));
  if (!button) throw new Error(`No ${label} in ${JSON.stringify(entry.rows)}`);
  return takeWebTap(now.bot, { key: KEY, message: id, data: button.data! });
}

async function askFruit() {
  const { ask } = await import('../../src/claude/ask.js');
  const { buildAskUserKeyboard, buildAskUserMessageText } = await import('../../src/claude/ask-user.js');
  const { memoryJournal } = await import('../../src/claude/journal.js');
  const options = [{ label: 'Apple' }, { label: 'Pear' }];
  const { api } = now.bot;
  return ask(api, memoryJournal(), {
    sessionKey: KEY, labels: options.map((o) => o.label), cancellable: true, takesText: true, expiredNote: '',
    post: async (id) => {
      const text = buildAskUserMessageText('Pick a fruit', options);
      const sent = await api.sendMessage(CHAT, text, { reply_markup: { inline_keyboard: buildAskUserKeyboard(id, options) } });
      return { chatId: CHAT, messageId: sent.message_id, text };
    },
  });
}

describe('the feed of what the bot says', () => {
  it('has a command and its answer, whose buttons work, and nothing Claude says', async () => {
    send('/footer');
    await vi.waitFor(async () => expect(await feed()).toHaveLength(2), WAIT);
    const [command, shown] = await feed();
    expect(command).toMatchObject({ kind: 'command', text: '/footer' });
    await vi.waitFor(async () => expect((await feed())[1]!.messageId).toBeGreaterThan(0), WAIT);
    const before = shown!.rows.flat().map(({ text }) => text);
    await (await press(shown!.id, 'Footer: Off')).handled;
    const after = (await feed())[1]!;
    expect(after.rows.flat().map(({ text }) => text)).not.toEqual(before);
    expect(callsTo('editMessageText').at(-1)!.payload.message_id).toBe(after.messageId);

    send('hello');
    await promptsAre('hello');
    await answer('hello');
    await vi.waitFor(() => expect(textsSent().concat(callsTo('editMessageText').map((c) => String(c.payload.text)))).toContain('answer to hello'), WAIT);
    await pause(100);
    expect(await feed()).toHaveLength(2);
  });

  it('has the notice of a message that waits, for as long as that is there', async () => {
    await waitingBehindATurn('second');
    expect(await said()).toEqual([['said', expect.stringMatching(/^⏳ Queued/)]]);
    await answer('first');
    await promptsAre('first', 'second');
    await vi.waitFor(async () => expect(await said()).toEqual([]), WAIT);
    await answer('second');
  });

  it('has an answer that Telegram refuses, and its buttons still work', async () => {
    refuseFor(600_000);
    // In a real bot bot.catch() has this.
    now.bot.handleUpdate(updateFor('/footer') as never).catch(() => {});
    await vi.waitFor(async () => expect(await said()).toEqual([['command', '/footer'], ['said', expect.any(String)]]), WAIT);
    const shown = (await feed())[1]!;
    expect(shown.messageId).toBeUndefined();
    await (await press(shown.id, 'Footer: Off')).handled;
    expect((await feed())[1]!.rows).not.toEqual(shown.rows);
  });

  it('takes a reply to what asks for one', async () => {
    const { waitsForReply } = await import('../../src/telegram/chat-feed.js');
    send('/dir');
    await vi.waitFor(async () => expect(await feed()).toHaveLength(2), WAIT);
    await (await press((await feed())[1]!.id, 'Enter path')).handled;
    await vi.waitFor(() => expect(waitsForReply(KEY)?.messageId).toBeDefined(), WAIT);
    const { takeWebMessage } = await import('../../src/bot/web-messages.js');
    const taken = await takeWebMessage(now.bot, { id: 'reply-1', key: KEY, text: '/nowhere/at/all is not here' });
    expect(taken.as).not.toBe('command');
    await taken.handled;
    expect(fx.prompts).toEqual([]);
    expect(waitsForReply(KEY)).toBeUndefined();
  });
});

describe('a secret that is asked for while Telegram refuses the bot', () => {
  const ask = async () => {
    send('first');
    await promptsAre('first');
    refuseFor(1_200);
    const request = await askForSecret({ posted: false });
    await vi.waitFor(async () => expect(await open()).toHaveLength(1), WAIT);
    return request;
  };

  it('is taken from the app, and goes nowhere else', async () => {
    const { kept } = await ask();
    const { takeWebMessage } = await import('../../src/bot/web-messages.js');
    expect((await takeWebMessage(now.bot, { id: 'secret-in-block', key: KEY, text: 'hunter2' })).as).toBe('answer');
    await vi.waitFor(() => expect(kept()).toBe('hunter2'), WAIT);
    await pause(2_500);
    expect(fx.prompts).toEqual(['first']);
    expect(JSON.stringify([fx.calls, fx.refused, await feed()])).not.toContain('hunter2');
    await answer('first');
  });

  it('is taken from Telegram once it is asked for there', async () => {
    const { kept } = await ask();
    await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringMatching(/^🔐/)), { timeout: 8_000, interval: 50 });
    await pause(100);
    send('hunter2', CHAT, later());
    await vi.waitFor(() => expect(kept()).toBe('hunter2'), WAIT);
    expect(fx.prompts).toEqual(['first']);
    await answer('first');
  });
});

describe('a question that Telegram refuses', () => {
  it('is not left open when it could not be asked, and keeps its plan for the next try', async () => {
    const { noteQuestionPlan } = await import('../../src/telegram/chat-feed.js');
    noteQuestionPlan(KEY, '# The plan');
    const failed = Promise.reject(new Error('socket hang up'));
    failed.catch(() => {});
    fx.held = { text: /Pick a fruit/, until: failed };
    const ask = () => now.bot.api.sendMessage(CHAT, 'Pick a fruit', { reply_markup: { inline_keyboard: [[{ text: 'Pear', callback_data: 'q:x:0' }]] } });
    await expect(ask()).rejects.toThrow();
    expect(await feed()).toEqual([]);
    fx.held = undefined;
    await ask();
    expect(await feed()).toEqual([expect.objectContaining({ plan: '# The plan' })]);
  });

  it('is asked in the app, and once answered there never gets to Telegram', async () => {
    refuseFor(1_500);
    const got = askFruit();
    await vi.waitFor(async () => expect(await open()).toHaveLength(1), WAIT);
    const [question] = await open();
    await (await press(question!.id, 'Pear')).handled;
    expect(await got).toMatchObject({ label: 'Pear' });
    expect(await open()).toEqual([]);
    await pause(3_500);
    expect(textsSent().filter((text) => text.includes('Pick a fruit'))).toEqual([]);
  });

  it('gets there later, where it can be answered and closes', async () => {
    refuseFor(1_200);
    const got = askFruit();
    await vi.waitFor(async () => expect(await open()).toHaveLength(1), WAIT);
    const own = (await open())[0]!.id;
    await vi.waitFor(() => expect(textsSent().filter((text) => text.includes('Pick a fruit'))).toHaveLength(1), { timeout: 8_000, interval: 50 });
    await vi.waitFor(async () => expect((await open())[0]?.messageId).toBeGreaterThan(0), WAIT);
    const [question] = await open();
    expect(question!.id).toBe(own);
    // Typed, so it is closed under the id it was asked by.
    send('Mango', CHAT, later());
    expect(await got).toMatchObject({ label: 'Mango' });
    await vi.waitFor(() => expect(callsTo('editMessageText').at(-1)!.payload).toMatchObject({
      message_id: question!.messageId, text: expect.stringContaining('Mango'),
    }), WAIT);
    expect(await open()).toEqual([]);
  });

  it('says so in Telegram when it was answered while on its way there', async () => {
    let land!: () => void;
    fx.held = { text: /Pick a fruit/, until: new Promise<void>((resolve) => { land = resolve; }) };
    const got = askFruit();
    await vi.waitFor(async () => expect(await open()).toHaveLength(1), WAIT);
    const [question] = await open();
    await (await press(question!.id, 'Apple')).handled;
    land();
    expect(await got).toMatchObject({ label: 'Apple' });
    const sentId = fx.calls.find((c) => String(c.payload.text).includes('Pick a fruit'))!.sentId;
    await vi.waitFor(() => expect(callsTo('editMessageText').filter((c) => c.payload.message_id === sentId).at(-1)?.payload.text).toContain('Answered: Apple'), WAIT);
  });
});
