/** What is pressed in the web app, through the whole bot: it has to do what the same tap in Telegram does. */

import { describe, expect, it, vi } from 'vitest';
import { CHAT, GROUP, WAIT, answer, askForSecret, callsTo, now, pause, promptsAre, repliesTo, restart, send, useWholeBot } from '../helpers/whole-bot.js';

useWholeBot();

const KEY = String(CHAT);

/** The bot's modules are loaded anew for every bot. */
async function press(label: string, key = KEY) {
  const { openQuestions } = await import('../../src/bot/web-status.js');
  const { takeWebTap } = await import('../../src/bot/web-taps.js');
  const question = openQuestions(key)[0]!;
  const button = question.rows.flat().find(({ text }) => text.endsWith(label));
  if (!button) throw new Error(`No ${label} in ${JSON.stringify(question.rows)}`);
  return takeWebTap(now.bot, { key, message: question.messageId, data: button.data });
}
const open = async (key = KEY) => (await import('../../src/bot/web-status.js')).openQuestions(key);

async function askFruit(chatId = CHAT, journal?: import('../../src/claude/journal.js').Journal) {
  const { ask } = await import('../../src/claude/ask.js');
  const { buildAskUserKeyboard, buildAskUserMessageText } = await import('../../src/claude/ask-user.js');
  const { memoryJournal } = await import('../../src/claude/journal.js');
  const options = [{ label: 'Apple' }, { label: 'Pear' }];
  const { api } = now.bot;
  const got = ask(api, journal ?? memoryJournal(), {
    sessionKey: String(chatId), labels: options.map((o) => o.label), cancellable: true, takesText: true, expiredNote: '',
    post: async (id) => {
      const text = buildAskUserMessageText('Pick a fruit', options);
      const sent = await api.sendMessage(chatId, text, { reply_markup: { inline_keyboard: buildAskUserKeyboard(id, options) } });
      return { chatId, messageId: sent.message_id, text };
    },
  });
  return got;
}
/** `got` is the answer, once there is one. */
const asking = (...args: Parameters<typeof askFruit>) => {
  const got = askFruit(...args);
  return { got, shown: vi.waitFor(async () => expect(await open(String(args[0] ?? CHAT))).toHaveLength(1), WAIT) };
};

describe('a button pressed in the web app', () => {
  it('answers a question, and closes it in Telegram', async () => {
    const { got, shown } = asking();
    await shown;
    const [question] = await open();
    expect(question!.text).toContain('Pick a fruit');
    expect(question!.rows.flat().map((button) => button.text)).toEqual(['A · Apple', 'B · Pear', '🛑 Cancel']);

    const { handled } = await press('Pear');
    expect(await got).toMatchObject({ label: 'Pear', index: 1 });
    await handled;
    expect(await open()).toEqual([]);
    expect(callsTo('editMessageText').at(-1)!.payload).toMatchObject({ message_id: question!.messageId, text: expect.stringContaining('✅ Answered: Pear') });
    expect(callsTo('sendMessage').at(-1)!.payload.text).toBe('✅ You picked: Pear');
    // Telegram has no such tap to answer.
    expect(callsTo('answerCallbackQuery')).toEqual([]);
  });

  it('goes through a form, which changes with every answer', async () => {
    const { runAskUserForm } = await import('../../src/claude/ask-user-form.js');
    const got = runAskUserForm({
      api: now.bot.api, chatId: CHAT, sessionKey: KEY,
      questions: [
        { question: 'Pick a color', options: [{ label: 'Teal' }, { label: 'Red' }] },
        { question: 'Pick a size', options: [{ label: 'Small' }, { label: 'Large' }] },
      ],
    });
    await vi.waitFor(async () => expect(await open()).toHaveLength(1), WAIT);
    await (await press('Teal')).handled;
    expect((await open())[0]!.rows.flat().map((button) => button.text)).toEqual(expect.arrayContaining(['A · Small', 'B · Large', '1 ✓']));
    await (await press('Large')).handled;
    await (await press('Submit')).handled;
    expect(await got).toContain('1. Pick a color → Teal\n2. Pick a size → Large');
    expect(await open()).toEqual([]);
  });

  it('cancels a request for a secret', async () => {
    await askForSecret();
    await (await press('Cancel')).handled;
    await vi.waitFor(async () => expect(await open()).toEqual([]), WAIT);
  });

  it('sends or drops a message that was set aside, once the bot asks about it', async () => {
    const { threadState } = await import('../../src/bot/handlers/command/threads.js');
    send('first');
    await promptsAre('first');
    for (const idea of ['second', 'third']) {
      const id = send(`/later ${idea}`);
      await vi.waitFor(() => expect(repliesTo(id)).toHaveLength(1), WAIT);
    }
    expect(await open()).toEqual([]);
    now.queue.armReminders();
    await answer('first');
    await vi.waitFor(async () => expect(await open()).toHaveLength(2), WAIT);
    expect(threadState(KEY)).toEqual({ state: 'waiting', detail: 'message set aside' });
    const [second, third] = await open();
    expect(second!.text).toBe('🔔 You set this aside. Still want to send it?\nsecond');
    expect(second!.entities).toEqual([{ type: 'blockquote', offset: second!.text.indexOf('second'), length: 6 }]);

    await press('Send');
    await promptsAre('first', 'second');
    expect(callsTo('editMessageText').some(({ payload }) => payload.message_id === second!.messageId)).toBe(true);
    // Long enough for the bot to see the turn, which it looks for every second.
    await pause(1_200);
    await answer('second');
    // Asked again below the new answer.
    await vi.waitFor(async () => expect((await open()).map((one) => one.messageId)).not.toContain(third!.messageId), WAIT);
    await (await press('Drop')).handled;
    expect(await open()).toEqual([]);
    expect(threadState(KEY).state).not.toBe('waiting');
    await promptsAre('first', 'second');
  });

  it('is turned down for what is closed, for another button, in a group, and by a bot on its way out', async () => {
    const { got, shown } = asking();
    await shown;
    const [question] = await open();
    const { takeWebTap } = await import('../../src/bot/web-taps.js');
    const tap = { key: KEY, message: question!.messageId, data: question!.rows[0]![0]!.data };
    await expect(takeWebTap(now.bot, { ...tap, data: 'botrestart:now' })).rejects.toThrow('closed, or it changed');
    await expect(takeWebTap(now.bot, { ...tap, key: '2' })).rejects.toThrow('closed, or it changed');
    await expect(takeWebTap(now.bot, { ...tap, key: String(GROUP) })).rejects.toThrow('group');
    await (await takeWebTap(now.bot, tap)).handled;
    await got;
    await expect(takeWebTap(now.bot, tap)).rejects.toThrow('closed, or it changed');

    const next = asking();
    await next.shown;
    const { beginClosing } = await import('../../src/utils/closing.js');
    beginClosing();
    await expect(press('Apple')).rejects.toThrow('restarting');
  });

  it('answers a question from before a restart, once somebody waits for it again', async () => {
    send('first');
    await promptsAre('first');
    const { journalIn } = await import('../../src/claude/journal.js');
    const entries = {};
    await asking(CHAT, journalIn(entries, () => {})).shown;
    const [before] = await open();
    const saved = structuredClone(entries);
    await restart();
    expect(await open()).toEqual([]);
    const { journalIn: again } = await import('../../src/claude/journal.js');
    const { got, shown } = asking(CHAT, again(saved, () => {}));
    await shown;
    expect(await open()).toEqual([before]);
    await press('Apple');
    expect(await got).toMatchObject({ label: 'Apple' });
    await answer('first');
    await pause(50);
  });
});

describe('the plan of a question', () => {
  it('comes with the question that is about it, and no other', async () => {
    const { noteQuestionPlan } = await import('../../src/telegram/question-messages.js');
    noteQuestionPlan(KEY, '# The plan');
    await now.bot.api.sendMessage(CHAT, 'something else');
    await asking().shown;
    expect((await open())[0]).toMatchObject({ plan: '# The plan' });
    await press('Apple');
    await vi.waitFor(async () => expect(await open()).toEqual([]), WAIT);
    await asking().shown;
    expect((await open())[0]!.plan).toBeUndefined();
  });
});
