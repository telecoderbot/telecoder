/**
 * A branch whose thread was deleted can be opened again from the message that
 * linked to it: once the bot lets the thread go, that message's link button
 * becomes 🌱 Reopen branch, and a tap resumes the branch's conversation in a
 * new thread and links there. Drives the real /spinoff, deleted-threads and
 * reopen code with home redirected to a scratch dir and the Bot API faked.
 */

import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest';
import type { Api, Context } from 'grammy';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const mocked = { ...actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
  return { ...mocked, default: mocked };
});
vi.mock('../../src/providers/provider-router.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/providers/provider-router.js')>()),
  clearConversation: vi.fn(),
}));
vi.mock('../../src/bot/handlers/command.handler.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/bot/handlers/command.handler.js')>()),
  restoreTopic: vi.fn(async () => {}),
  getSessionTopic: vi.fn(() => undefined),
}));
vi.mock('../../src/bot/middleware/queued-messages.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/bot/middleware/queued-messages.js')>()),
  replayIntoThread: vi.fn(async () => {}),
  stopTurn: vi.fn(async () => ({ stopped: false, dropped: 0 })),
}));

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-reopen-'));
process.env.TELECODER_TEST_HOME = home;
const PROJECT = path.join(home, 'project');
fs.mkdirSync(PROJECT);

const { handleSpinoffCommand, handleBranchCallback } = await import('../../src/bot/handlers/branch.handler.js');
const { forgetThread, resetDeletedThreadsForTest, unforgetThread } = await import('../../src/bot/deleted-threads.js');
const { resetBranchLinksForTest, recordBranchLink, REOPEN_BUTTON_TEXT } = await import('../../src/bot/branch-links.js');
const { getStateDir } = await import('../../src/utils/json-store.js');
const { BOT_ID } = await import('../../src/config.js');

/** The ids of the links on disk. */
const linkIds = (): string[] => (JSON.parse(fs.readFileSync(path.join(getStateDir(), `branch-links-${BOT_ID}.json`), 'utf-8')) as { links: Array<{ id: string }> }).links.map((l) => l.id);
const { sessionManager } = await import('../../src/claude/session-manager.js');
const { sessionJsonlPath } = await import('../../src/claude/session-jsonl.js');

afterAll(() => {
  delete process.env.TELECODER_TEST_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  resetBranchLinksForTest();
  resetDeletedThreadsForTest();
});

const record = (uuid: string, type: 'user' | 'assistant', text: string) => JSON.stringify({
  type,
  uuid,
  sessionId: 'source-session',
  message: { role: type, content: [{ type: 'text', text }], ...(type === 'assistant' ? { stop_reason: 'end_turn' } : {}) },
});

function sourceChat(chatId: number): void {
  const sessionId = `source-${chatId}`;
  const file = sessionJsonlPath(PROJECT, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [record('u1', 'user', 'Plan X'), record('a1', 'assistant', 'Here is the plan.')].join('\n') + '\n');
  sessionManager.createSession(String(chatId), PROJECT).claudeSessionId = sessionId;
}

type Markup = { inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> };

function fakeApi(threadId: number) {
  return {
    createForumTopic: vi.fn(async () => ({ message_thread_id: threadId, name: '🌱 project', icon_color: 0 })),
    sendMessage: vi.fn(async () => ({ message_id: 600 })),
    editMessageReplyMarkup: vi.fn(async (_chat: number, _msg: number, _other: { reply_markup: Markup }) => true),
  };
}

/** Spin off from `chatId` into thread 21; the confirmation is message 81. */
async function spinOff(chatId: number) {
  sourceChat(chatId);
  const message = {
    message_id: 80,
    text: '/spinoff do X',
    chat: { id: chatId, type: 'private' },
    entities: [{ type: 'bot_command', offset: 0, length: '/spinoff'.length }],
  };
  const ctx = {
    chat: message.chat,
    from: { id: 1 },
    message,
    update: { update_id: 1, message },
    me: { username: 'telecoder_bot', has_topics_enabled: true },
    api: fakeApi(21),
    reply: vi.fn(async () => ({ message_id: 81 })),
  };
  await handleSpinoffCommand(ctx as unknown as Context);
  return ctx;
}

function tap(chatId: number, data: string, api = fakeApi(22)) {
  return {
    chat: { id: chatId, type: 'private' },
    from: { id: 1 },
    me: { username: 'telecoder_bot', has_topics_enabled: true },
    callbackQuery: { id: 'q', data, message: { message_id: 81, chat: { id: chatId, type: 'private' } } },
    api,
    answerCallbackQuery: vi.fn(async (_other?: { url?: string; text?: string }) => true),
    editMessageReplyMarkup: vi.fn(async (_other: { reply_markup: Markup }) => true),
  };
}

describe('reopening a deleted branch', () => {
  it('offers to reopen the branch once its thread is let go, and reopens it in a new thread', async () => {
    const chatId = 901;
    await spinOff(chatId);
    const branchKey = `${chatId}:21`;
    const branchSession = sessionManager.getSession(branchKey)?.claudeSessionId;
    expect(branchSession).toBeTruthy();

    const api = fakeApi(0);
    await forgetThread(api as unknown as Api, branchKey, 'test');
    expect(api.editMessageReplyMarkup).toHaveBeenCalledTimes(1);
    const [editChat, editMsg, { reply_markup }] = api.editMessageReplyMarkup.mock.calls[0];
    expect([editChat, editMsg]).toEqual([chatId, 81]);
    const button = reply_markup.inline_keyboard[0][0];
    expect(button.text).toBe(REOPEN_BUTTON_TEXT);

    const ctx = tap(chatId, button.callback_data!);
    await handleBranchCallback(ctx as unknown as Context);

    expect(ctx.api.createForumTopic).toHaveBeenCalledWith(chatId, expect.stringContaining('🌱'));
    const reopened = sessionManager.getSession(`${chatId}:22`);
    expect(reopened?.claudeSessionId).toBe(branchSession);
    expect(reopened?.workingDirectory).toBe(PROJECT);
    // The banner goes into the new thread.
    expect(ctx.api.sendMessage).toHaveBeenCalledWith(chatId, expect.any(String), expect.objectContaining({ message_thread_id: 22 }));
    // The tap can't open the thread, so it says where to go; the button links there.
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: 'Reopened in a new thread. Tap Open to go there.' });
    const relinked = ctx.api.editMessageReplyMarkup.mock.calls[0][2].reply_markup.inline_keyboard[0][0];
    expect(relinked.url).toBe('https://t.me/telecoder_bot/22');

    // A second tap on the old button finds the branch open.
    const again = tap(chatId, button.callback_data!);
    await handleBranchCallback(again as unknown as Context);
    expect(again.api.createForumTopic).not.toHaveBeenCalled();
    expect(again.answerCallbackQuery).toHaveBeenCalledWith({ text: 'That branch is open already.' });

    // Deleted again, it offers to reopen again.
    const api2 = fakeApi(0);
    await forgetThread(api2 as unknown as Api, `${chatId}:22`, 'test');
    expect(api2.editMessageReplyMarkup.mock.calls[0][2].reply_markup.inline_keyboard[0][0].text).toBe(REOPEN_BUTTON_TEXT);
  });

  it('relinks every message that offered the branch, so none reopens it a second time', async () => {
    const chatId = 907;
    await spinOff(chatId);
    // A second message linking to the same branch, as a tapped reply and its confirmation do.
    recordBranchLink({ chatId, messageId: 85, originKey: String(chatId), threadKey: `${chatId}:21`, keep: [] });
    const api = fakeApi(0);
    await forgetThread(api as unknown as Api, `${chatId}:21`, 'test');
    expect(api.editMessageReplyMarkup.mock.calls.map(([, msg]) => msg).sort()).toEqual([81, 85]);
    const [first, second] = api.editMessageReplyMarkup.mock.calls.map(([, , o]) => o.reply_markup.inline_keyboard[0][0]);

    const ctx = tap(chatId, first.callback_data!);
    await handleBranchCallback(ctx as unknown as Context);
    expect(ctx.api.editMessageReplyMarkup.mock.calls.map(([, msg]) => msg).sort()).toEqual([81, 85]);
    for (const [, , o] of ctx.api.editMessageReplyMarkup.mock.calls) {
      expect(o.reply_markup.inline_keyboard[0][0].url).toBe('https://t.me/telecoder_bot/22');
    }

    const other = tap(chatId, second.callback_data!);
    await handleBranchCallback(other as unknown as Context);
    expect(other.api.createForumTopic).not.toHaveBeenCalled();
    expect(other.answerCallbackQuery).toHaveBeenCalledWith({ text: 'That branch is open already.' });
  });

  it('leaves messages alone when an unrelated thread goes', async () => {
    const chatId = 902;
    await spinOff(chatId);
    const api = fakeApi(0);
    await forgetThread(api as unknown as Api, `${chatId}:99`, 'test');
    expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
  });

  it('drops the links that lived in a thread that goes', async () => {
    // A branch taken from thread 5 into thread 6: the message linking to 6 is in 5.
    recordBranchLink({ chatId: 904, messageId: 70, originKey: '904:5', threadKey: '904:6', keep: [] });
    await forgetThread(fakeApi(0) as unknown as Api, '904:5', 'test');
    const api = fakeApi(0);
    await forgetThread(api as unknown as Api, '904:6', 'test');
    expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
  });

  it('opens no second thread for a branch that was restored in the web app', async () => {
    const chatId = 908;
    recordBranchLink({ chatId, messageId: 81, originKey: String(chatId), threadKey: `${chatId}:21`, keep: [] });
    const api = fakeApi(0);
    await forgetThread(api as unknown as Api, `${chatId}:21`, 'test');
    const button = api.editMessageReplyMarkup.mock.calls[0]![2].reply_markup.inline_keyboard[0][0];
    unforgetThread(`${chatId}:21`);
    const ctx = tap(chatId, button.callback_data!);
    await handleBranchCallback(ctx as unknown as Context);
    expect(ctx.api.createForumTopic).not.toHaveBeenCalled();
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('restored') }));
  });

  it('forgets a link whose message can no longer be edited', async () => {
    recordBranchLink({ chatId: 905, messageId: 70, originKey: '905', threadKey: '905:6', keep: [] });
    const api = fakeApi(0);
    api.editMessageReplyMarkup.mockRejectedValueOnce(new Error('Bad Request: message to edit not found'));
    await forgetThread(api as unknown as Api, '905:6', 'test');
    const ctx = tap(905, `branch:reopen:${linkIds()[0] ?? 'none'}`);
    await handleBranchCallback(ctx as unknown as Context);
    expect(ctx.api.createForumTopic).not.toHaveBeenCalled();
  });
});
