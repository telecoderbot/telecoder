/** Threads that start in the web app: Telegram hears nothing of them until they are put there, and then they are like any other. */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { CHAT, HOME, WAIT, answer, askForSecret, callsTo, fx, later, now, pause, promptsAre, restart, send, updateFor, useWholeBot } from '../helpers/whole-bot.js';

useWholeBot();

let count = 0;
const modules = async () => ({
  ...await import('../../src/bot/web-threads.js'),
  ...await import('../../src/bot/web-messages.js'),
  ...await import('../../src/bot/web-taps.js'),
  ...await import('../../src/bot/web-status.js'),
  ...await import('../../src/telegram/chat-feed.js'),
  ...await import('../../src/telegram/own-threads.js'),
  ...await import('../../src/utils/session-key.js'),
});
const inThread = (key: string) => fx.calls.filter(({ payload }) => String(payload.message_thread_id) === key.split(':')[1]);
/** What Telegram got, apart from the calls that aren't about a chat. */
const sentCalls = () => fx.calls.filter(({ method, payload }) => payload.chat_id === CHAT && method !== 'getChat').length;

async function startThread(text: string, id = `start-${++count}`) {
  const { startWebThread } = await modules();
  return startWebThread(now.bot, { id, key: String(CHAT), text });
}
async function type(key: string, text: string) {
  return (await modules()).takeWebMessage(now.bot, { id: `typed-${++count}`, key, text });
}

/** A chat with a conversation, for new threads to start from. */
async function chatExists(): Promise<number> {
  send('first');
  await promptsAre('first');
  await answer('first');
  await vi.waitFor(() => expect(JSON.stringify(fx.calls)).toContain('answer to first'), WAIT);
  await pause(200);
  return sentCalls();
}

/** Telegram makes a thread with this id when asked to. */
function telegramMakes(threadId: number): void {
  now.bot.api.config.use(async (prev, method, payload, signal) => {
    if (method !== 'createForumTopic') return prev(method, payload, signal);
    fx.calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_thread_id: threadId, name: 'x', icon_color: 0 } } as never;
  });
}
const from = (threadId: number, text: string) => {
  const update = updateFor(text, CHAT, later());
  Object.assign(update.message, { message_thread_id: threadId, is_topic_message: true });
  return update;
};

describe('a thread that starts in the web app', () => {
  it('goes to Claude in the same project, and Telegram hears nothing of it', async () => {
    const before = await chatExists();
    const { as, key, handled } = await startThread('from the app');
    expect(as).toBe('prompt');
    expect(key).toMatch(new RegExp(`^${CHAT}:3\\d{9}$`));
    await promptsAre('first', 'from the app');
    await answer('from the app');
    await handled;

    const { sessionHistory } = await import('../../src/claude/session-history.js');
    expect(sessionHistory.getLastSession(key)).toMatchObject({ projectPath: sessionHistory.getLastSession(String(CHAT))!.projectPath });
    const { feedOf } = await modules();
    expect((await type(key, '/footer')).as).toBe('command');
    await vi.waitFor(() => expect(feedOf(key)).toHaveLength(2), WAIT);
    const { handled: pressed } = await (await modules()).takeWebTap(now.bot, { key, message: feedOf(key)[1]!.id, data: 'footer:off' });
    await pressed;
    expect(feedOf(key)[1]!.text).toContain('Footer: OFF');
    await pause(200);
    expect(sentCalls()).toBe(before);
  });

  it('is one thread, however often the app asks, over a restart too', async () => {
    await chatExists();
    const { key } = await startThread('only once', 'the-same');
    expect((await startThread('only once', 'the-same')).key).toBe(key);
    await promptsAre('first', 'only once');
    await restart();
    expect((await startThread('only once', 'the-same')).key).toBe(key);
    expect((await startThread('another')).key).not.toBe(key);
    await vi.waitFor(() => expect(fx.prompts).toContain('another'), WAIT);
    // Claude had it before the restart.
    expect(fx.prompts).not.toContain('only once');
  });

  it('asks its questions in the app, also while Telegram refuses the bot', async () => {
    const before = await chatExists();
    const { key } = await startThread('ask me');
    await vi.waitFor(() => expect(fx.prompts).toContain('ask me'), WAIT);
    fx.refusesUntil = Date.now() + 600_000;
    // As after a refusal.
    (await import('../../src/telegram/live-pace.js')).noteRefusal(CHAT, 600);
    const threadId = Number(key.split(':')[1]);
    await now.bot.api.sendMessage(CHAT, 'Pick one', { message_thread_id: threadId, reply_markup: { inline_keyboard: [[{ text: 'Pear', callback_data: 'q:x:0' }]] } });
    const { feedOf } = await modules();
    expect(feedOf(key).at(-1)).toMatchObject({ kind: 'question', text: 'Pick one', messageId: expect.any(Number) });
    expect((await import('../../src/telegram/outbox.js')).takesNothingYet(CHAT, threadId)).toBe(false);
    expect((await import('../../src/telegram/outbox.js')).takesNothingYet(CHAT)).toBe(true);
    expect(fx.refused).toEqual([]);
    expect(sentCalls()).toBe(before);
  });

  it('stays out of Telegram with a branch of it, and with a thread of its own that is deleted', async () => {
    const before = await chatExists();
    const { key } = await startThread('one');
    const { openThreadBeside, isOnlyInApp, parseSessionKey } = await modules();
    const branch = await openThreadBeside(now.bot.api, key, CHAT, 'branch');
    expect(isOnlyInApp(CHAT, branch)).toBe(true);
    const { sweepDeletedThreads, isThreadForgotten } = await import('../../src/bot/deleted-threads.js');
    expect(await sweepDeletedThreads(now.bot.api, 0)).toEqual([]);
    expect(isThreadForgotten(key)).toBe(false);
    const { deleteThread } = await import('../../src/bot/handlers/command/thread.js');
    expect(await deleteThread(now.bot.api, key)).toBeNull();
    expect(isThreadForgotten(key)).toBe(true);
    await expect(type(key, 'too late')).rejects.toThrow('deleted');
    expect(sentCalls()).toBe(before);
    expect(parseSessionKey(key).threadId).not.toBe(branch);
  });
});

describe('putting a thread in Telegram', () => {
  it('gives it a thread there with what was said last, and goes on in both', async () => {
    await chatExists();
    const { key, handled } = await startThread('from the app');
    await vi.waitFor(() => expect(fx.prompts).toContain('from the app'), WAIT);
    await answer('from the app');
    await handled;
    // The provider that is stood in for here does this.
    const { sessionManager } = await import('../../src/claude/session-manager.js');
    sessionManager.updateActivity(key, 'from the app');
    sessionManager.updateLastAssistantMessage(key, 'answer to **from the app**');
    telegramMakes(77);
    const { putInTelegram } = await modules();
    const both = await Promise.all([putInTelegram(now.bot, key), putInTelegram(now.bot, key)]);
    expect(both).toEqual(['https://t.me/probe_bot/77', 'https://t.me/probe_bot/77']);
    expect(await putInTelegram(now.bot, key)).toBe(both[0]);
    expect(callsTo('createForumTopic')).toHaveLength(1);
    const there = () => inThread(`${CHAT}:77`).filter(({ method }) => method === 'sendMessage').map(({ payload }) => String(payload.text));
    expect(there()).toEqual([expect.stringContaining('You: from the app'), 'answer to from the app']);

    // From Telegram it gets to the same conversation, and its reply comes there.
    void now.bot.handleUpdate(from(77, 'from telegram') as never);
    await vi.waitFor(() => expect(fx.prompts).toContain('from telegram'), WAIT);
    const { sessionHistory } = await import('../../src/claude/session-history.js');
    expect(sessionHistory.getLastSession(`${CHAT}:77`)).toBeUndefined();
    await answer('from telegram');
    await vi.waitFor(() => expect(JSON.stringify(fx.calls)).toContain('answer to from telegram'), WAIT);
    // And what is typed in the app shows there.
    await type(key, 'and back');
    await vi.waitFor(() => expect(there()).toContain('💻 and back'), WAIT);
    await vi.waitFor(() => expect(fx.prompts).toContain('and back'), WAIT);
    await answer('and back');
    // Telegram never saw an id of ours.
    expect(JSON.stringify(fx.calls)).not.toMatch(/"message(_thread)?_id":[23]\d{9}/);
  });

  it('takes along the turn that is running and the question that is open', async () => {
    await chatExists();
    const { key } = await startThread('busy');
    await vi.waitFor(() => expect(fx.prompts).toContain('busy'), WAIT);
    const { ask } = await import('../../src/claude/ask.js');
    const { memoryJournal } = await import('../../src/claude/journal.js');
    const threadId = Number(key.split(':')[1]);
    const { api } = now.bot;
    const got = ask(api, memoryJournal(), {
      sessionKey: key, labels: ['Apple', 'Pear'], cancellable: true, takesText: true, expiredNote: '',
      post: async (id) => {
        const sent = await api.sendMessage(CHAT, 'Pick a fruit', { message_thread_id: threadId, reply_markup: { inline_keyboard: [[{ text: 'Pear', callback_data: `q:${id}:1` }]] } });
        return { chatId: CHAT, messageId: sent.message_id, text: 'Pick a fruit' };
      },
    });
    const { putInTelegram, openQuestions } = await modules();
    await vi.waitFor(() => expect(openQuestions(key)).toHaveLength(1), WAIT);
    telegramMakes(78);
    await putInTelegram(now.bot, key);
    const asked = inThread(`${CHAT}:78`).filter(({ payload }) => payload.text === 'Pick a fruit');
    expect(asked).toHaveLength(1);
    const data = openQuestions(key)[0]!.rows[0]![0]!.data;
    // Pressed in Telegram, under Telegram's ids.
    await now.bot.handleUpdate({
      update_id: 900_001,
      callback_query: {
        id: '1', chat_instance: 'x', data, from: { id: CHAT, is_bot: false, first_name: 'u' },
        message: { message_id: asked[0]!.sentId!, message_thread_id: 78, is_topic_message: true, date: 1, chat: { id: CHAT, type: 'private', first_name: 'u' }, text: 'Pick a fruit' },
      },
    } as never);
    expect(await got).toMatchObject({ label: 'Pear' });
    await vi.waitFor(() => expect(callsTo('editMessageText').filter(({ payload }) => payload.message_id === asked[0]!.sentId).at(-1)?.payload.text).toContain('Pear'), WAIT);
    expect(openQuestions(key)).toEqual([]);
    await answer('busy');
    await vi.waitFor(() => expect(JSON.stringify(inThread(`${CHAT}:78`))).toContain('answer to busy'), WAIT);
  });

  it('takes a secret and a typed answer from Telegram that were asked for in the app', async () => {
    await chatExists();
    const { key } = await startThread('busy');
    await vi.waitFor(() => expect(fx.prompts).toContain('busy'), WAIT);
    const { putInTelegram, openQuestions, feedOf } = await modules();
    const { kept } = await askForSecret({ key, posted: false });
    await vi.waitFor(() => expect(openQuestions(key)).toHaveLength(1), WAIT);
    telegramMakes(79);
    await putInTelegram(now.bot, key);
    await now.bot.handleUpdate(from(79, 'hunter2') as never);
    await vi.waitFor(() => expect(kept()).toBe('hunter2'), WAIT);

    // Until the request is over, what is typed can be the rest of the secret.
    await vi.waitFor(() => expect(feedOf(key)[0]!.text).toContain('✅ Done'), WAIT);
    await pause(50);
    const { acceptTypedAnswers } = await import('../../src/claude/typed-answer.js');
    const { nextOwnMessage } = await modules();
    const typed: string[] = [];
    acceptTypedAnswers({ sessionKey: key, chatId: CHAT, messageId: nextOwnMessage(), take: (_ctx, text) => { typed.push(text); return true; } });
    await now.bot.handleUpdate(from(79, 'Mango') as never);
    await vi.waitFor(() => expect(typed).toEqual(['Mango']), WAIT);
    expect(fx.prompts).toEqual(['first', 'busy']);
    await answer('busy');
  });

  it('says why when Telegram makes no thread, and it stays in the app', async () => {
    await chatExists();
    const { key } = await startThread('from the app');
    fx.refusesUntil = 0;
    now.bot.api.config.use(async (prev, method, payload, signal) => (method === 'createForumTopic'
      ? { ok: false, error_code: 400, description: 'Bad Request: the chat is not a forum' } as never : prev(method, payload, signal)));
    const { putInTelegram, isOnlyInApp } = await modules();
    await expect(putInTelegram(now.bot, key)).rejects.toThrow('Threads are off for this bot');
    expect(isOnlyInApp(CHAT, Number(key.split(':')[1]))).toBe(true);
    // Or it gets there in the next test.
    await vi.waitFor(() => expect(fx.prompts).toContain('from the app'), WAIT);
  });
});

describe('restoring a deleted thread', () => {
  const CONVERSATION = 'aaaaaaaa-0000-4000-8000-000000000001';
  const more = async () => ({
    ...await modules(),
    ...await import('../../src/bot/deleted-threads.js'),
    ...await import('../../src/claude/session-manager.js'),
    ...await import('../../src/claude/session-history.js'),
    ...await import('../../src/claude/session-jsonl.js'),
  });

  /** A thread with a conversation in Claude Code's log, in Telegram unless it has an id of ours. */
  async function threadWith(key: string, project = HOME) {
    const { sessionManager, sessionJsonlPath } = await more();
    sessionManager.createSession(key, project);
    sessionManager.setClaudeSessionId(key, CONVERSATION);
    const log = sessionJsonlPath(project, CONVERSATION);
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, '{}\n');
    return log;
  }

  it('goes on in the app with the same conversation, and can go to Telegram again', async () => {
    await chatExists();
    const key = `${CHAT}:55`;
    await threadWith(key);
    const { forgetThread, restoreThread } = await more();
    await forgetThread(now.bot.api, key, 'test');
    await expect(type(key, 'too soon')).rejects.toThrow('deleted');
    await restoreThread(key);
    // A second press changes nothing.
    await restoreThread(key);

    // The next bot knows of it too.
    await restart();
    const { sessionManager, sessionHistory, isThreadForgotten, isOnlyInApp, putInTelegram, sweepDeletedThreads } = await more();
    expect(isThreadForgotten(key)).toBe(false);
    expect(isOnlyInApp(CHAT, 55)).toBe(true);
    const { handled } = await type(key, 'hello again');
    await vi.waitFor(() => expect(fx.prompts).toContain('hello again'), WAIT);
    expect(sessionManager.getSession(key)).toMatchObject({ claudeSessionId: CONVERSATION, workingDirectory: HOME });
    await answer('hello again');
    await handled;
    await pause(200);
    expect(sentCalls()).toBe(0);
    // Telegram would say that it is gone.
    expect(await sweepDeletedThreads(now.bot.api, 0)).toEqual([]);

    telegramMakes(81);
    expect(await putInTelegram(now.bot, key)).toBe('https://t.me/probe_bot/81');
    expect(JSON.stringify(inThread(`${CHAT}:81`))).toContain('was restored in the web app');
    void now.bot.handleUpdate(from(81, 'from telegram') as never);
    await vi.waitFor(() => expect(fx.prompts).toContain('from telegram'), WAIT);
    expect(sessionHistory.getLastSession(`${CHAT}:81`)).toBeUndefined();
    await answer('from telegram');
    await vi.waitFor(() => expect(JSON.stringify(fx.calls)).toContain('answer to from telegram'), WAIT);
    expect(inThread(key)).toEqual([]);

    // Deleted there once more, and restored once more.
    const again = await more();
    await again.forgetThread(now.bot.api, key, 'test');
    expect(again.isThreadForgotten(key)).toBe(true);
    await again.restoreThread(key);
    expect(again.isOnlyInApp(CHAT, 55)).toBe(true);
  });

  it('says why when it can\'t, and leaves the thread deleted', async () => {
    const { forgetThread, isThreadForgotten, restoreThread, sessionManager } = await more();
    const key = `${CHAT}:56`;
    const project = path.join(HOME, 'shop');
    fs.mkdirSync(project);
    const log = await threadWith(key, project);
    await forgetThread(now.bot.api, key, 'test');

    const other = `${CHAT}:57`;
    sessionManager.createSession(other, project);
    sessionManager.setClaudeSessionId(other, CONVERSATION);
    await expect(restoreThread(key)).rejects.toThrow('goes on in another thread');
    sessionManager.startNewConversation(other);

    fs.rmdirSync(project);
    await expect(restoreThread(key)).rejects.toThrow(`Its folder is gone: ${project}`);
    fs.mkdirSync(project);
    fs.renameSync(log, `${log}.away`);
    await expect(restoreThread(key)).rejects.toThrow('no longer on the server');
    fs.renameSync(`${log}.away`, log);
    expect(isThreadForgotten(key)).toBe(true);
    await restoreThread(key);
    expect(isThreadForgotten(key)).toBe(false);
  });
});
