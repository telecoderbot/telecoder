import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context } from 'grammy';
import type { Message, MessageOrigin } from 'grammy/types';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const mocked = { ...actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
  return { ...mocked, default: mocked };
});
vi.mock('../../src/utils/admins.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/admins.js')>()),
  isAdmin: (id: number | undefined) => id === 1,
}));
vi.mock('../../src/bot/middleware/queued-messages.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/bot/middleware/queued-messages.js')>()),
  replayInPlace: vi.fn(async () => true),
}));

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-collect-'));
process.env.TELECODER_TEST_HOME = home;

const { collectMessages, countLine, forgetCollections, handleCollect, handleCollectCallback, initCollections, STATUS_REPOST_MS } =
  await import('../../src/bot/handlers/collect.handler.js');
const { replayInPlace } = await import('../../src/bot/middleware/queued-messages.js');

const origin: MessageOrigin = { type: 'hidden_user', date: 0, sender_user_name: 'Ada' };

let nextStatusId = 100;
const api = {
  sendMessage: vi.fn(async () => ({ message_id: nextStatusId++ })),
  deleteMessage: vi.fn(async () => true),
  editMessageText: vi.fn(async () => true),
};

function msgCtx(messageId: number, extra: Partial<Message> = {}, from = 1): Context {
  const message = { message_id: messageId, date: 0, chat: { id: 1, type: 'private' }, from: { id: from }, ...extra };
  return { chat: { id: 1 }, from: { id: from }, message, update: { update_id: messageId, message }, api, reply: vi.fn() } as unknown as Context;
}

function tapCtx(action: string, statusId: number, from = 1): Context {
  return {
    chat: { id: 1 },
    from: { id: from },
    callbackQuery: { data: `collect:${action}`, message: { message_id: statusId, chat: { id: 1 } } },
    api,
    answerCallbackQuery: vi.fn(async () => true),
    editMessageReplyMarkup: vi.fn(async () => true),
  } as unknown as Context;
}

describe('/collect', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    forgetCollections();
    fs.rmSync(path.join(home, '.telecoder'), { recursive: true, force: true });
    vi.mocked(replayInPlace).mockClear();
    api.sendMessage.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('passes messages on while nothing is being collected', async () => {
    const next = vi.fn(async () => {});
    await collectMessages(msgCtx(1, { text: 'hi' }), next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("collects the owner's messages, and lets commands and others' through", async () => {
    await handleCollect(msgCtx(1, { text: '/collect' }));
    const next = vi.fn(async () => {});

    await collectMessages(msgCtx(2, { text: 'look at these' }), next);
    await collectMessages(msgCtx(3, { text: 'one', forward_origin: origin }), next);
    expect(next).not.toHaveBeenCalled();

    await collectMessages(msgCtx(4, { text: '/cancel' }), next);
    await collectMessages(msgCtx(5, { text: 'not mine' }, 2), next);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('moves the status below what came in, with the count', async () => {
    await handleCollect(msgCtx(1, { text: '/collect' }));
    const statusId = nextStatusId - 1;
    await collectMessages(msgCtx(2, { text: 'one', forward_origin: origin }), vi.fn());
    await vi.advanceTimersByTimeAsync(STATUS_REPOST_MS);

    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(api.sendMessage.mock.calls[1]![1]).toContain('1 message so far, 1 forwarded.');
    expect(api.deleteMessage).toHaveBeenCalledWith(1, statusId);
  });

  it('sends the lot through again as one message carrying the rest', async () => {
    await handleCollect(msgCtx(1, { text: '/collect which is right?' }));
    await collectMessages(msgCtx(2, { text: 'one', forward_origin: origin }), vi.fn());
    await collectMessages(msgCtx(3, { photo: [] }), vi.fn());

    await handleCollectCallback(tapCtx('send', nextStatusId - 1));

    expect(replayInPlace).toHaveBeenCalledOnce();
    const [update, changes] = vi.mocked(replayInPlace).mock.calls[0]!;
    expect(update.message!.text).toBe('which is right?');
    expect((changes as { bundle: Message[] }).bundle.map((m) => m.message_id)).toEqual([2, 3]);

    // It's over: the next message goes on as usual.
    const next = vi.fn(async () => {});
    await collectMessages(msgCtx(4, { text: 'hi' }), next);
    expect(next).toHaveBeenCalledOnce();
  });

  it('discards without sending', async () => {
    await handleCollect(msgCtx(1, { text: '/collect' }));
    await collectMessages(msgCtx(2, { text: 'x' }), vi.fn());
    await handleCollectCallback(tapCtx('discard', nextStatusId - 1));
    expect(replayInPlace).not.toHaveBeenCalled();
    expect(api.editMessageText).toHaveBeenLastCalledWith(1, nextStatusId - 1, '🗑 Discarded 1 message.', expect.anything());
  });

  it("won't send for someone else", async () => {
    await handleCollect(msgCtx(1, { text: '/collect' }));
    await collectMessages(msgCtx(2, { text: 'x' }), vi.fn());
    const tap = tapCtx('send', nextStatusId - 1, 2);
    await handleCollectCallback(tap);
    expect(replayInPlace).not.toHaveBeenCalled();
    expect(tap.answerCallbackQuery).toHaveBeenCalledWith({ text: expect.stringMatching(/^Only/) });
  });

  it('survives a restart', async () => {
    await handleCollect(msgCtx(1, { text: '/collect' }));
    await collectMessages(msgCtx(2, { text: 'kept' }), vi.fn());
    const statusId = nextStatusId - 1;

    forgetCollections();
    initCollections();
    await handleCollectCallback(tapCtx('send', statusId));
    expect(vi.mocked(replayInPlace).mock.calls[0]![0].message!.text).toBe('kept');
  });

  it('counts what it holds', () => {
    const u = (fwd: boolean) => ({ update_id: 0, message: { forward_origin: fwd ? origin : undefined } as Message });
    expect(countLine([])).toBe('Nothing yet.');
    expect(countLine([u(false)])).toBe('1 message so far.');
    expect(countLine([u(true), u(true)])).toBe('2 messages so far, all forwarded.');
    expect(countLine([u(true), u(false), u(false)])).toBe('3 messages so far, 1 forwarded.');
  });
});
