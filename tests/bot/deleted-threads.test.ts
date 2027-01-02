/**
 * A deleted thread is let go of — its turn stopped, its claude ended, its
 * session, name and settings dropped — when /threaddelete deletes it, or when
 * a send into it fails the way a send into a deleted thread does. The parts
 * that hold the state are stubbed, so these tests see what gets let go.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Bot, Context } from 'grammy';
import { GrammyError } from 'grammy';
import * as fs from 'fs';
import * as path from 'path';
import { BOT_ID } from '../../src/config.js';
import { getStateDir } from '../../src/utils/json-store.js';

const stopTurn = vi.fn(async () => ({ stopped: true, dropped: 0 }));
vi.mock('../../src/bot/middleware/queued-messages.js', () => ({ stopTurn }));
const clearConversation = vi.fn();
vi.mock('../../src/providers/provider-router.js', () => ({ clearConversation }));
const clearSession = vi.fn();
vi.mock('../../src/claude/session-manager.js', () => ({ sessionManager: { clearSession } }));
const forgetThreadTitle = vi.fn();
const markThreadName = vi.fn(async (_key: string, _mark: string, _on: boolean) => 'renamed');
vi.mock('../../src/telegram/thread-titles.js', () => ({ forgetThreadTitle, markThreadName }));
const forgetPrefs = vi.fn();
vi.mock('../../src/providers/user-preferences.js', () => ({ userPreferences: { forgetThread: forgetPrefs } }));

const { forgetThread, isThreadGoneError, watchForDeletedThreads, resetDeletedThreadsForTest, probeThread, sweepDeletedThreads, isThreadForgotten, unforgetThread } =
  await import('../../src/bot/deleted-threads.js');
const { sessionHistory } = await import('../../src/claude/session-history.js');
const { recordBranchLink, resetBranchLinksForTest } = await import('../../src/bot/branch-links.js');
const { handleThreadDelete, handleThreadDeleteCallback, handleThreadKeep } = await import('../../src/bot/handlers/command/thread.js');
const { isThreadKept, setThreadKept, resetKeptThreadsForTest } = await import('../../src/bot/kept-threads.js');

const CHAT = 37620077;
const THREAD = 4242;
const KEY = `${CHAT}:${THREAD}`;
const api = {} as never;

function letGo(): boolean {
  return clearConversation.mock.calls.some(([key]) => key === KEY);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetDeletedThreadsForTest();
  resetKeptThreadsForTest();
});

describe('isThreadGoneError', () => {
  it('knows the answers Telegram gives for a deleted thread', () => {
    expect(isThreadGoneError('Bad Request: message thread not found')).toBe(true);
    expect(isThreadGoneError('Bad Request: TOPIC_ID_INVALID')).toBe(true);
  });

  it('leaves other failures alone', () => {
    expect(isThreadGoneError('Bad Request: message is not modified')).toBe(false);
    expect(isThreadGoneError('Forbidden: bot was blocked by the user')).toBe(false);
    expect(isThreadGoneError(undefined)).toBe(false);
  });
});

describe('forgetThread', () => {
  it('stops the turn and drops everything the thread had', async () => {
    expect(await forgetThread(api, KEY, 'test')).toBe(true);
    expect(stopTurn).toHaveBeenCalledWith(api, KEY);
    expect(clearSession).toHaveBeenCalledWith(KEY);
    expect(forgetThreadTitle).toHaveBeenCalledWith(KEY);
    expect(forgetPrefs).toHaveBeenCalledWith(KEY);
    expect(letGo()).toBe(true);
  });

  it('acts once, however often the news comes', async () => {
    await forgetThread(api, KEY, 'first');
    expect(await forgetThread(api, KEY, 'second')).toBe(false);
    expect(clearConversation).toHaveBeenCalledTimes(1);
  });

  it('keeps when it was, for the web app, until the thread is restored', async () => {
    const onDisk = () => JSON.parse(fs.readFileSync(path.join(getStateDir(), `deleted-threads-${BOT_ID}.json`), 'utf8'));
    await forgetThread(api, KEY, 'test');
    expect(onDisk()).toEqual({ threads: [KEY], at: { [KEY]: expect.any(Number) } });
    unforgetThread(KEY);
    expect(onDisk()).toEqual({ threads: [], at: {} });
    expect(isThreadForgotten(KEY)).toBe(false);
  });

  it('never touches a chat itself, only its threads', async () => {
    expect(await forgetThread(api, String(CHAT), 'test')).toBe(false);
    expect(clearConversation).not.toHaveBeenCalled();
  });

  it('drops the thread\'s keep mark', async () => {
    setThreadKept(KEY, true);
    await forgetThread(api, KEY, 'test');
    expect(isThreadKept(KEY)).toBe(false);
  });

  it('remembers what it let go across a restart', async () => {
    await forgetThread(api, KEY, 'test');
    vi.resetModules();
    const fresh = await import('../../src/bot/deleted-threads.js');
    expect(fresh.isThreadForgotten(KEY)).toBe(true);
    expect(fresh.isThreadForgotten(`${CHAT}:9999`)).toBe(false);
  });

  it('still lets go when stopping the turn fails', async () => {
    stopTurn.mockRejectedValueOnce(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await forgetThread(api, KEY, 'test');
    expect(letGo()).toBe(true);
  });
});

describe('watchForDeletedThreads', () => {
  type Transformer = (prev: (...a: unknown[]) => Promise<unknown>, method: string, payload: unknown) => Promise<unknown>;
  function install(): Transformer {
    let transformer: Transformer | undefined;
    const bot = { api: { config: { use: (t: Transformer) => { transformer = t; } } } } as unknown as Bot;
    watchForDeletedThreads(bot);
    return transformer!;
  }
  const failing = (description: string) => async () => ({ ok: false, error_code: 400, description });

  it('lets go of the thread a send failed on as deleted', async () => {
    const transform = install();
    const res = await transform(failing('Bad Request: message thread not found'), 'sendMessage', { chat_id: CHAT, message_thread_id: THREAD, text: 'hi' });
    expect(res).toMatchObject({ ok: false });
    await vi.waitFor(() => expect(letGo()).toBe(true));
  });

  it('ignores other failures, and failures with no thread to blame', async () => {
    const transform = install();
    await transform(failing('Bad Request: message is not modified'), 'editMessageText', { chat_id: CHAT, message_thread_id: THREAD });
    await transform(failing('Bad Request: message thread not found'), 'editMessageText', { chat_id: CHAT, message_id: 5 });
    await transform(async () => ({ ok: true, result: true }), 'sendMessage', { chat_id: CHAT, message_thread_id: THREAD });
    await new Promise((r) => setTimeout(r, 0));
    expect(clearConversation).not.toHaveBeenCalled();
  });
});

/** A Bot API that turns the probe down the way Telegram does: by thread first, then by the button. */
function probeApi(deleted: Set<number>) {
  const refuse = (description: string) => new GrammyError('probe', { ok: false, error_code: 400, description }, 'sendMessage', {});
  return {
    sendMessage: vi.fn(async (_chat: number, _text: string, other: { message_thread_id: number }) => {
      throw refuse(deleted.has(other.message_thread_id)
        ? 'Bad Request: message thread not found'
        : "Bad Request: inline keyboard button URL 'not a url' is invalid: Disallowed character in URL host");
    }),
    deleteMessage: vi.fn(async () => true),
    editMessageReplyMarkup: vi.fn(async () => true),
  };
}

describe('probeThread', () => {
  it('tells a live thread from a deleted one by how the send is refused', async () => {
    const fake = probeApi(new Set([7]));
    expect(await probeThread(fake as never, CHAT, 6)).toBe('alive');
    expect(await probeThread(fake as never, CHAT, 7)).toBe('gone');
    // What it sends can't go through: the button's URL isn't one.
    const [, , other] = fake.sendMessage.mock.calls[0] as unknown as [number, string, { reply_markup: { inline_keyboard: Array<Array<{ url: string }>> } }];
    expect(other.reply_markup.inline_keyboard[0][0].url).toBe('not a url');
  });

  it('takes any other refusal as no answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fake = probeApi(new Set());
    fake.sendMessage.mockRejectedValueOnce(new GrammyError('x', { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }, 'sendMessage', {}));
    expect(await probeThread(fake as never, CHAT, 6)).toBe('unknown');
    fake.sendMessage.mockRejectedValueOnce(new Error('socket hang up'));
    expect(await probeThread(fake as never, CHAT, 6)).toBe('unknown');
  });

  it('deletes the message again if the send went through after all', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fake = probeApi(new Set());
    fake.sendMessage.mockResolvedValueOnce({ message_id: 55 } as never);
    expect(await probeThread(fake as never, CHAT, 6)).toBe('unsendable-sent');
    expect(fake.deleteMessage).toHaveBeenCalledWith(CHAT, 55);
  });
});

describe('sweepDeletedThreads', () => {
  const PRIVATE = 5550001;
  const knownThread = (chatId: number, threadId: number) =>
    sessionHistory.saveSession(`${chatId}:${threadId}`, `conv_${chatId}_${threadId}`, '/tmp', '', undefined);

  beforeEach(() => {
    resetBranchLinksForTest();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('lets go of the threads that are gone, and only those', async () => {
    knownThread(PRIVATE, 11);
    knownThread(PRIVATE, 12);
    const fake = probeApi(new Set([12]));
    expect(await sweepDeletedThreads(fake as never, 0)).toEqual([`${PRIVATE}:12`]);
    expect(isThreadForgotten(`${PRIVATE}:12`)).toBe(true);
    expect(isThreadForgotten(`${PRIVATE}:11`)).toBe(false);
    // A thread let go isn't asked about again.
    fake.sendMessage.mockClear();
    await sweepDeletedThreads(fake as never, 0);
    expect(fake.sendMessage.mock.calls.map(([, , other]) => other.message_thread_id)).not.toContain(12);
  });

  it('asks about a branch a message links to, and offers to reopen it once gone', async () => {
    recordBranchLink({ chatId: PRIVATE, messageId: 70, originKey: String(PRIVATE), threadKey: `${PRIVATE}:31`, keep: [] });
    const fake = probeApi(new Set([31]));
    expect(await sweepDeletedThreads(fake as never, 0)).toContain(`${PRIVATE}:31`);
    expect(fake.editMessageReplyMarkup).toHaveBeenCalledWith(PRIVATE, 70, expect.anything());
  });

  it('leaves group topics and chats themselves alone', async () => {
    knownThread(-1009990001, 41);
    sessionHistory.saveSession(String(PRIVATE), 'conv_chat', '/tmp', '', undefined);
    const fake = probeApi(new Set([41]));
    await sweepDeletedThreads(fake as never, 0);
    expect(fake.sendMessage.mock.calls.some(([chat]) => chat === -1009990001)).toBe(false);
    expect(isThreadForgotten('-1009990001:41')).toBe(false);
  });

  it('stops asking once a probe is sent as a message', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    knownThread(PRIVATE, 51);
    const fake = probeApi(new Set());
    fake.sendMessage.mockResolvedValue({ message_id: 56 } as never);
    await sweepDeletedThreads(fake as never, 0);
    const asked = fake.sendMessage.mock.calls.length;
    await sweepDeletedThreads(fake as never, 0);
    expect(fake.sendMessage.mock.calls.length).toBe(asked);
  });
});

describe('/threaddelete', () => {
  function ctxFor(opts: { threadId?: number; text?: string; callback?: string; deleteForumTopic?: () => Promise<unknown> }) {
    const message = {
      message_id: 1,
      chat: { id: CHAT },
      text: opts.text ?? '/threaddelete',
      is_topic_message: opts.threadId !== undefined,
      message_thread_id: opts.threadId,
    };
    const deleteForumTopic = vi.fn(opts.deleteForumTopic ?? (async () => true));
    const ctx = {
      chat: { id: CHAT },
      message: opts.callback ? undefined : message,
      callbackQuery: opts.callback ? { data: opts.callback, message } : undefined,
      api: { deleteForumTopic, editMessageText: vi.fn(async () => true) },
      reply: vi.fn(async () => ({})),
      answerCallbackQuery: vi.fn(async () => true),
    };
    return { ctx: ctx as unknown as Context, raw: ctx, deleteForumTopic };
  }

  it('asks first, and says where to send it outside a thread', async () => {
    const outside = ctxFor({});
    await handleThreadDelete(outside.ctx);
    expect(outside.raw.reply).toHaveBeenCalledWith(expect.stringContaining('inside the thread'));
    expect(outside.deleteForumTopic).not.toHaveBeenCalled();

    const inside = ctxFor({ threadId: THREAD });
    await handleThreadDelete(inside.ctx);
    expect(inside.deleteForumTopic).not.toHaveBeenCalled();
    expect(letGo()).toBe(false);
  });

  it('deletes the thread and lets it go on confirm', async () => {
    const { ctx, deleteForumTopic } = ctxFor({ threadId: THREAD, callback: 'threaddelete:confirm' });
    await handleThreadDeleteCallback(ctx);
    expect(deleteForumTopic).toHaveBeenCalledWith(CHAT, THREAD);
    expect(letGo()).toBe(true);
  });

  it('skips the question with -y', async () => {
    const { ctx, deleteForumTopic } = ctxFor({ threadId: THREAD, text: '/threaddelete -y' });
    await handleThreadDelete(ctx);
    expect(deleteForumTopic).toHaveBeenCalledWith(CHAT, THREAD);
    expect(letGo()).toBe(true);
  });

  it('keeps the session when Telegram refuses to delete the thread', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const refused = new GrammyError('refused', { ok: false, error_code: 400, description: 'Bad Request: not enough rights' }, 'deleteForumTopic', {});
    const { ctx, raw } = ctxFor({ threadId: THREAD, callback: 'threaddelete:confirm', deleteForumTopic: async () => { throw refused; } });
    await handleThreadDeleteCallback(ctx);
    expect(letGo()).toBe(false);
    expect(raw.answerCallbackQuery).toHaveBeenCalledWith({ text: "Couldn't delete the thread." });
  });

  it('lets go of a thread that was already deleted by hand', async () => {
    const gone = new GrammyError('gone', { ok: false, error_code: 400, description: 'Bad Request: TOPIC_ID_INVALID' }, 'deleteForumTopic', {});
    const { ctx } = ctxFor({ threadId: THREAD, callback: 'threaddelete:confirm', deleteForumTopic: async () => { throw gone; } });
    await handleThreadDeleteCallback(ctx);
    expect(letGo()).toBe(true);
  });

  it('keeps the thread on cancel', async () => {
    const { ctx, deleteForumTopic } = ctxFor({ threadId: THREAD, callback: 'threaddelete:cancel' });
    await handleThreadDeleteCallback(ctx);
    expect(deleteForumTopic).not.toHaveBeenCalled();
    expect(letGo()).toBe(false);
  });
});

describe('/threadkeep', () => {
  function keepCtx(text: string, threadId: number | null = THREAD) {
    const ctx = {
      chat: { id: CHAT },
      message: { message_id: 1, chat: { id: CHAT }, text, is_topic_message: threadId !== null, message_thread_id: threadId ?? undefined },
      reply: vi.fn(async (_text: string, _other?: unknown) => ({})),
    };
    return ctx;
  }
  const said = (ctx: ReturnType<typeof keepCtx>) => ctx.reply.mock.calls.at(-1)![0];

  it('keeps the thread and puts the mark on its name', async () => {
    const ctx = keepCtx('/threadkeep');
    await handleThreadKeep(ctx as unknown as Context);
    expect(isThreadKept(KEY)).toBe(true);
    expect(markThreadName).toHaveBeenCalledWith(KEY, '📌 ', true);
    expect(said(ctx)).toContain('Kept.');
  });

  it('says so when the thread is already kept', async () => {
    setThreadKept(KEY, true);
    const ctx = keepCtx('/threadkeep');
    await handleThreadKeep(ctx as unknown as Context);
    expect(said(ctx)).toContain('already kept');
    expect(markThreadName).not.toHaveBeenCalled();
  });

  it('takes the mark off with /threadkeep off', async () => {
    setThreadKept(KEY, true);
    const ctx = keepCtx('/threadkeep off');
    await handleThreadKeep(ctx as unknown as Context);
    expect(isThreadKept(KEY)).toBe(false);
    expect(markThreadName).toHaveBeenCalledWith(KEY, '📌 ', false);
  });

  it('tells a user-named thread its name stays as it is', async () => {
    markThreadName.mockResolvedValueOnce('user-named');
    const ctx = keepCtx('/threadkeep');
    await handleThreadKeep(ctx as unknown as Context);
    expect(said(ctx)).toContain('stays as it is');
  });

  it('asks to be sent inside a thread', async () => {
    const ctx = keepCtx('/threadkeep', null);
    await handleThreadKeep(ctx as unknown as Context);
    expect(said(ctx)).toContain('inside the thread');
    expect(isThreadKept(String(CHAT))).toBe(false);
  });
});
