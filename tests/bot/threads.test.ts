/**
 * /threads: every thread of a private chat, grouped by how it's doing. The
 * chat history, the busy signals and Haiku are stubbed; the waits are real.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Context } from 'grammy';

const MIN = 60 * 1000;
const NOW = Date.UTC(2026, 11, 15, 12);

interface Entry { topic?: string; projectName: string; lastActivity: string; lastMessagePreview: string; lastAssistantPreview?: string }
const history = new Map<string, Entry>();
vi.mock('../../src/claude/session-history.js', () => ({
  sessionHistory: {
    getAllActiveSessions: () => new Map(history),
    getLastSession: (key: string) => history.get(key),
  },
}));
const pendingWork = vi.fn((_key: string): string | undefined => undefined);
const askedAbout = new Set<string>();
vi.mock('../../src/bot/middleware/queued-messages.js', () => ({
  pendingWork,
  questionsAboutSetAside: (key: string) => (askedAbout.has(key) ? [{ messageId: 1 }] : []),
}));
const hasRunningTasks = vi.fn((_key: string) => false);
vi.mock('../../src/telegram/background-activity-card.js', () => ({ hasRunningTasks }));
const putOff = new Set<string>();
vi.mock('../../src/claude/put-off.js', () => ({ isPutOff: (key: string) => putOff.has(key) }));
vi.mock('../../src/claude/scheduler.js', () => ({ scheduler: { listSchedules: () => [] } }));
const judgeThreads = vi.fn();
const quoteKept = vi.fn(async (_items: Array<{ sessionKey: string }>) => true);
const keptVerdicts = new Map<string, { verdict: string; quote?: string }>();
vi.mock('../../src/claude/thread-judge-haiku.js', () => ({
  judgeThreads,
  keptVerdict: (key: string) => keptVerdicts.get(key)?.verdict,
  keptQuote: (key: string) => keptVerdicts.get(key)?.quote,
  quoteKept,
  judgeThreadsCached: async (items: Array<{ summary: unknown }>) => {
    const verdicts = await judgeThreads(items.map((i) => i.summary));
    return verdicts ? { verdicts, failed: false } : { verdicts: items.map(() => undefined), failed: true };
  },
}));
vi.mock('../../src/bot/handlers/command/thread.js', () => ({ deleteThread: vi.fn() }));
vi.mock('../../src/bot/deleted-threads.js', () => ({ isThreadForgotten: () => false }));
vi.mock('../../src/telegram/thread-titles.js', () => ({
  hasImplicitName: () => false,
  threadDisplayName: () => undefined,
  threadName: (topic: string, _prefix: string, project: string) => [project, topic].filter(Boolean).join(' · '),
}));

const threads = await import('../../src/bot/handlers/command/threads.js');
const { judgeForWeb, webStatus } = await import('../../src/bot/web-status.js');
const { startWaiting, resetWaitingForTest } = await import('../../src/claude/waiting-on-user.js');

const CHAT = 37620077;
const keyOf = (thread: number) => `${CHAT}:${thread}`;

function thread(id: number, minutesAgo: number, chat = CHAT): void {
  history.set(`${chat}:${id}`, {
    topic: `topic ${id}`,
    projectName: 'proj',
    lastActivity: new Date(NOW - minutesAgo * MIN).toISOString(),
    lastMessagePreview: `asked ${id}`,
    lastAssistantPreview: `answered ${id}`,
  });
}

function command(type = 'private') {
  return {
    chat: { id: CHAT, type },
    me: { username: 'my_bot' },
    message: { text: '/threads', is_topic_message: true, message_thread_id: 1 },
    reply: vi.fn(async (_text: string, _other?: unknown) => ({ message_id: 500 })),
    api: { editMessageText: vi.fn(async (..._args: unknown[]) => true) },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  history.clear();
  askedAbout.clear();
  resetWaitingForTest();
  pendingWork.mockImplementation(() => undefined);
  hasRunningTasks.mockImplementation(() => false);
  judgeThreads.mockImplementation(async (items: unknown[]) => items.map(() => 'done'));
});

describe('/threads', () => {
  it('groups the threads by how they are doing, each linked', async () => {
    thread(2, 30);
    thread(3, 5);
    thread(4, 90);
    thread(5, 600);
    thread(6, 1, 999); // another chat
    startWaiting(keyOf(2), 'permission', NOW - 12 * MIN);
    pendingWork.mockImplementation((key) => (key === keyOf(3) ? 'working' : undefined));
    judgeThreads.mockImplementation(async () => ['open', 'done']);

    const ctx = command();
    await threads.handleThreads(ctx as unknown as Context);

    const body = ctx.api.editMessageText.mock.calls.at(-1)![2] as string;
    expect(body).toContain('❓ Waiting on you (1)\n• proj · topic 2 · permission prompt · 12m');
    expect(body).toContain('⏳ Working (1)\n• proj · topic 3 · 5m');
    expect(body).toContain('🔸 Loose ends (1)\n• proj · topic 4 · 1h');
    expect(body).toContain('✅ Done (1)\n• proj · topic 5 · 10h');
    expect(body).not.toContain('topic 6');
    // Haiku reads only the finished ones, most recently used first.
    expect(judgeThreads).toHaveBeenCalledWith([
      expect.objectContaining({ topic: 'topic 4' }),
      expect.objectContaining({ topic: 'topic 5' }),
    ]);
    const urls = (ctx.api.editMessageText.mock.calls.at(-1)![3] as { entities: Array<{ url?: string }> }).entities
      .flatMap((e) => (e.url ? [e.url] : []));
    expect(urls).toContain('https://t.me/my_bot/2');
  });

  it('counts a message set aside as waiting on the user once the bot asked about it, and a background task as working', () => {
    pendingWork.mockImplementation((key) => (key === keyOf(2) || key === keyOf(6) ? 'message set aside' : undefined));
    askedAbout.add(keyOf(2));
    hasRunningTasks.mockImplementation((key) => key === keyOf(3));

    expect(threads.threadState(keyOf(2))).toEqual({ state: 'waiting', detail: 'message set aside' });
    expect(threads.threadState(keyOf(3))).toEqual({ state: 'working', detail: 'background task' });
    expect(threads.threadState(keyOf(4))).toEqual({ state: 'unchecked' });
    expect(threads.threadState(keyOf(6))).toEqual({ state: 'unchecked' });

    startWaiting(keyOf(5), 'dialog', NOW - 20 * MIN)(true);
    expect(threads.threadState(keyOf(5))).toEqual({ state: 'waiting', detail: 'Claude Code dialog, timed out', since: NOW - 20 * MIN });
  });

  it('has the ones you put off in a group of their own', () => {
    for (const id of [2, 3, 4]) {
      thread(id, id);
      putOff.add(keyOf(id));
    }
    putOff.delete(keyOf(3));
    startWaiting(keyOf(2), 'question', NOW - 5 * MIN);
    startWaiting(keyOf(3), 'question', NOW - 5 * MIN);
    const rows = threads.surveyStatus(CHAT, NOW);
    putOff.clear();
    expect(rows.map(({ state }) => state)).toEqual(['later', 'waiting', 'unchecked']);
    expect(threads.renderStatus(rows, {}).text.text).toContain('💤 For later (1)\n• proj · topic 2 · question · 5m');
  });

  it('says what goes on in a thread that waits on the user', () => {
    pendingWork.mockImplementation(() => 'working');
    for (const [id, kind] of [[2, 'question'], [3, 'dialog']] as const) startWaiting(keyOf(id), kind, NOW)(true);
    startWaiting(keyOf(4), 'question', NOW);
    startWaiting(keyOf(5), 'question', NOW);
    hasRunningTasks.mockImplementation((key) => key === keyOf(5));

    // Claude went on without the answer. Its own dialog holds it up, and so does an open question.
    expect([2, 3, 4, 5].map((id) => threads.threadState(keyOf(id)).meanwhile)).toEqual(['working', undefined, undefined, 'background task']);
  });

  it('says so when Haiku could not check, and offers a refresh', async () => {
    thread(2, 30);
    judgeThreads.mockImplementation(async () => undefined);

    const ctx = command();
    await threads.handleThreads(ctx as unknown as Context);

    const body = ctx.api.editMessageText.mock.calls.at(-1)![2] as string;
    expect(body).toContain('▫️ Not checked (1)');
    expect(body).toContain('Haiku couldn\'t check');
    const other = ctx.api.editMessageText.mock.calls.at(-1)![3] as { reply_markup: { inline_keyboard: Array<Array<{ callback_data: string }>> } };
    expect(other.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toEqual(['threads:r', 'threads:c']);
  });

  it('only checks the most recently used finished threads', () => {
    const rows = Array.from({ length: threads.MAX_JUDGED + 5 }, (_, i) => ({
      sessionKey: keyOf(i + 2), threadId: i + 2, name: `t${i}`, state: 'unchecked' as const,
      ageMs: i * MIN, lastActivity: String(i), summary: {},
    }));
    expect(threads.rowsToJudge(rows)).toHaveLength(threads.MAX_JUDGED);
  });

  it('works in private chats only', async () => {
    const ctx = command('supergroup');
    await threads.handleThreads(ctx as unknown as Context);
    expect(ctx.reply.mock.calls[0]![0]).toContain('works in private chats');
    expect(judgeThreads).not.toHaveBeenCalled();
  });

  it('says there are no threads yet', () => {
    const { text, keyboard } = threads.renderStatus([], {});
    expect(text.text).toContain('No threads here yet');
    expect(keyboard).toEqual([]);
  });
});

describe('webStatus', () => {
  it('says how each thread is doing, and only counts the ones Haiku has yet to read', async () => {
    history.clear();
    resetWaitingForTest();
    for (const id of [1, 2, 3, 4, 5]) thread(id, id);
    history.get(keyOf(5))!.lastAssistantPreview = undefined;
    startWaiting(keyOf(1), 'question', NOW);
    pendingWork.mockImplementation((key) => (key === keyOf(2) ? 'working' : undefined));
    keptVerdicts.set(keyOf(3), { verdict: 'asks', quote: 'Push it?' });
    judgeThreads.mockReset().mockResolvedValue(['done']);
    expect(webStatus()).toEqual({
      threads: [
        { key: keyOf(1), state: 'waiting', detail: 'question', since: NOW },
        { key: keyOf(2), state: 'working' },
        { key: keyOf(3), state: 'asks', quote: 'Push it?' },
      ],
      unjudged: 1,
    });
    expect(judgeThreads).not.toHaveBeenCalled();
    expect(await judgeForWeb()).toBe(true);
    expect(judgeThreads).toHaveBeenCalledWith([{ topic: 'topic 4', lastUserMessage: 'asked 4', lastReply: 'answered 4' }]);
    judgeThreads.mockResolvedValue(undefined);
    expect(await judgeForWeb()).toBe(false);
    pendingWork.mockReset();
    keptVerdicts.clear();
    resetWaitingForTest();
  });

  it('has what to act on quoted once a thread has its verdict, which counts as something to read', async () => {
    for (const id of [1, 2, 3, 4]) thread(id, id);
    hasRunningTasks.mockImplementation((key) => key === keyOf(4));
    keptVerdicts.set(keyOf(1), { verdict: 'asks' });
    keptVerdicts.set(keyOf(2), { verdict: 'open', quote: 'Run it.' });
    keptVerdicts.set(keyOf(3), { verdict: 'done', quote: '' });
    // What is left to do shows when the task is done.
    keptVerdicts.set(keyOf(4), { verdict: 'open' });
    expect(webStatus()).toEqual({
      threads: [
        { key: keyOf(1), state: 'asks' }, { key: keyOf(2), state: 'open', quote: 'Run it.' }, { key: keyOf(3), state: 'done' },
        { key: keyOf(4), state: 'working', detail: 'background task' },
      ],
      unjudged: 1,
    });
    judgeThreads.mockReset();
    quoteKept.mockClear().mockResolvedValueOnce(false);
    expect(await judgeForWeb()).toBe(false);
    expect(quoteKept.mock.calls[0]![0].map(({ sessionKey }) => sessionKey)).toEqual([keyOf(1)]);
    expect(judgeThreads).not.toHaveBeenCalled();
    keptVerdicts.set(keyOf(3), { verdict: 'done' });
    await judgeForWeb();
    expect(quoteKept.mock.calls[1]![0].map(({ sessionKey }) => sessionKey)).toEqual([keyOf(1), keyOf(3)]);
    hasRunningTasks.mockReset();
    history.delete(keyOf(4));
    keptVerdicts.clear();
  });

  it('has a question at the end of a turn that left a background task running', async () => {
    for (const id of [1, 2, 3]) thread(id, id);
    hasRunningTasks.mockImplementation(() => true);
    keptVerdicts.set(keyOf(1), { verdict: 'asks', quote: 'Which one?' });
    keptVerdicts.set(keyOf(2), { verdict: 'done' });
    expect(webStatus()).toEqual({
      threads: [
        { key: keyOf(1), state: 'asks', meanwhile: 'background task', quote: 'Which one?' },
        { key: keyOf(2), state: 'working', detail: 'background task' },
        { key: keyOf(3), state: 'working', detail: 'background task' },
      ],
      unjudged: 1,
    });
    keptVerdicts.clear();
  });
});
