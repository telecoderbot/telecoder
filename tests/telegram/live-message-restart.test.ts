/**
 * What a running turn has in the chat, over a restart of the bot.
 *
 * Its live message, its action log and its task card are each one message that
 * follows the turn. The next bot goes on with the ones that are there: a second
 * set would leave the first looking like a turn that never ends. Each test runs a
 * turn in one bot, starts the next from the turn's journal as it is on disk, and
 * looks at the chat the way its user would.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Context } from 'grammy';
import type { JournalEntries } from '../../src/claude/journal.js';
import type { ToolResultEvent } from '../../src/providers/types.js';

// Every bot in here loads its modules afresh, which on a busy machine takes a while.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const verbosity = vi.hoisted(() => ({ actionLog: false }));
vi.mock('../../src/utils/verbosity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/verbosity.js')>()),
  resolveVerbosityFlags: () => ({
    showUsageFooter: true,
    notifyCompaction: true,
    fullToolInputs: true,
    sendCompletionPing: true,
    showToolResults: verbosity.actionLog,
    toolResultMaxLines: 20,
    toolResultMaxChars: 2000,
    showDiffs: verbosity.actionLog,
    diffMaxLines: 25,
    useActionLog: verbosity.actionLog,
  }),
}));

const CLAUDE_SESSION = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-live-restart-'));
vi.mock('../../src/claude/session-manager.js', () => ({
  sessionManager: { getSession: () => ({ workingDirectory: scratch, claudeSessionId: CLAUDE_SESSION }) },
}));

const CHAT = 7201;
const KEY = String(CHAT);

/** The messages in the chat, in order, and those with a button under them. */
let messages: Map<number, string>;
let buttons: Set<number>;
let nextId: number;
/** Called before a message is posted. */
let onPost: (text: string) => void;

function post(text: string): { message_id: number } {
  onPost(text);
  messages.set(nextId, text);
  return { message_id: nextId++ };
}

const api = {
  sendMessage: async (_chatId: number, text: string) => post(text),
  editMessageText: async (_chatId: number, id: number, text: string) => {
    messages.set(id, text);
    buttons.delete(id); // as Telegram does for an edit that names none
    return true;
  },
  editMessageReplyMarkup: async (_chatId: number, id: number) => buttons.add(id),
  deleteMessage: async (_chatId: number, id: number) => messages.delete(id),
};
const ctx = {
  chat: { id: CHAT, type: 'private' },
  message: { message_id: 1 },
  api,
  reply: async (text: string) => post(text),
} as unknown as Context;

const chat = () => [...messages.values()];

/** The turn's journal, as it is on disk. */
let disk: string;

/** A bot that has just started, and runs the turn from where its journal says it is. */
async function bot() {
  // The one before it is gone, and its timers with it.
  const now = Date.now();
  vi.clearAllTimers();
  vi.setSystemTime(now);
  vi.resetModules();
  const { messageSender } = await import('../../src/telegram/message-sender.js');
  const { journalIn } = await import('../../src/claude/journal.js');
  const { beginClosing } = await import('../../src/utils/closing.js');
  const entries = JSON.parse(disk) as JournalEntries;
  await messageSender.startStreaming(ctx, 'ship it', journalIn(entries, () => { disk = JSON.stringify(entries); }));
  return { sender: messageSender, beginClosing };
}

const bash = (command: string): ToolResultEvent => ({
  toolUseId: `t-${command}`, toolName: 'Bash', input: { command }, content: 'ok', isError: false,
});

function writeTask(id: string, subject: string, status: string): void {
  const dir = path.join(scratch, 'tasks', CLAUDE_SESSION);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, subject, status, blocks: [], blockedBy: [] }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('CLAUDE_CONFIG_DIR', scratch);
  verbosity.actionLog = false;
  messages = new Map();
  buttons = new Set();
  nextId = 50;
  onPost = () => {};
  disk = '{}';
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

beforeAll(async () => {
  // A conversation to branch from, which is what the button under an answer is for.
  const { sessionJsonlPath } = await import('../../src/claude/session-jsonl.js');
  const log = sessionJsonlPath(scratch, CLAUDE_SESSION);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, '{}\n');
});

afterAll(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

describe('a turn that goes on after a restart', () => {
  it('goes on in its live message, which takes the answer', async () => {
    const first = await bot();
    first.sender.updateStream(ctx, 'On it.');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(chat()).toEqual([expect.stringMatching(/^On it\.\n\n/)]);

    const next = await bot();
    next.sender.updateStream(ctx, 'On it.\n\nNearly there.');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(chat()).toEqual([expect.stringMatching(/^On it\.\n\nNearly there\.\n\n/)]);

    await next.sender.finishStreaming(ctx, 'On it.\n\nDone.');
    expect(chat()).toEqual(['On it.\n\nDone.']);
  });

  it('says what it was running, and for how long', async () => {
    const first = await bot();
    first.sender.updateToolOperation(KEY, 'Bash', { command: 'npm test' }, ctx);
    await vi.advanceTimersByTimeAsync(60_000);

    await bot();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(chat()).toEqual([expect.stringMatching(/1m 10s[^]*npm test/)]);
  });

  it('answers under what was posted below the live message', async () => {
    const first = await bot();
    post('A file.');
    first.sender.noteInterveningPost(KEY);

    const next = await bot();
    await next.sender.finishStreaming(ctx, 'Done.');
    expect(chat()).toEqual(['✅ Done — full response below ↓', 'A file.', 'Done.']);
  });

  it('takes away what a longer reply had run on into', async () => {
    const first = await bot();
    first.sender.updateStream(ctx, 'word '.repeat(1_200));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(chat()).toHaveLength(2);

    const next = await bot();
    await next.sender.finishStreaming(ctx, 'Done.');
    expect(chat()).toEqual(['Done.']);
  });

  it('goes on with its action log', async () => {
    verbosity.actionLog = true;
    const first = await bot();
    await first.sender.postToolResult(ctx, bash('ls'), 20, 2_000);
    await vi.advanceTimersByTimeAsync(5_000);

    const next = await bot();
    await next.sender.postToolResult(ctx, bash('npm test'), 20, 2_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(chat()).toEqual([
      '⏳ Working — live log below ↓', expect.stringMatching(/^⏳ Action Log[^]*\$ ls\n[^]*\$ npm test\n/),
    ]);

    await next.sender.finishStreaming(ctx, 'Done.');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(chat()).toEqual([
      '✅ Done — full response below ↓', expect.stringMatching(/^📋 Action Log[^]*\$ ls\n[^]*\$ npm test\n/), 'Done.',
    ]);
  });

  it('goes on with its task card', async () => {
    const claudeWritesTask = async (sender: Awaited<ReturnType<typeof bot>>['sender'], status: string) => {
      sender.updateToolOperation(KEY, 'TaskUpdate', { taskId: '1' }, ctx);
      writeTask('1', 'Tag the release', status);
      sender.clearToolOperation(KEY);
      await vi.advanceTimersByTimeAsync(6_000);
    };
    const first = await bot();
    await claudeWritesTask(first.sender, 'in_progress');
    expect(chat().filter((text) => text.includes('Tag the release'))).toEqual([expect.stringContaining('◼︎ Tag the release')]);

    const next = await bot();
    await claudeWritesTask(next.sender, 'completed');
    expect(chat().filter((text) => text.includes('Tag the release'))).toEqual([expect.stringContaining('✔︎ Tag the release')]);

    await next.sender.finishStreaming(ctx, 'Done.');
    expect(chat().at(-1)).toBe('Done.');
  });

  it('comes down under an answer that was given just before', async () => {
    const first = await bot();
    post('Which one?');
    await first.sender.noteQuestionPosted(ctx, KEY);
    await first.sender.noteQuestionAnswered(ctx, KEY);
    await vi.advanceTimersByTimeAsync(500);

    const next = await bot();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(chat()).toEqual(['Which one?', expect.stringMatching(/\.\.\.$/)]);

    await next.sender.finishStreaming(ctx, 'Done.');
    expect(chat()).toEqual(['Which one?', 'Done.']);
  });
});

describe('an answer that a restart comes in the middle of', () => {
  it('is left as it is once it is there, with its button', async () => {
    const first = await bot();
    await first.sender.finishStreaming(ctx, 'Done.');
    expect(chat()).toEqual(['Done.']);
    expect(buttons.size).toBe(1);

    const next = await bot();
    await next.sender.finishStreaming(ctx, 'Done.');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(chat()).toEqual(['Done.']);
    expect(buttons.size).toBe(1);
  });

  it('goes on with the part that was next', async () => {
    const answer = ['One. ', 'Two. ', 'Three. '].map((word) => word.repeat(Math.ceil(3_500 / word.length))).join('\n\n');
    const first = await bot();
    post('A file.');
    first.sender.noteInterveningPost(KEY);
    onPost = (text) => { if (text.startsWith('One.')) first.beginClosing(); };
    void first.sender.finishStreaming(ctx, answer);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(chat()).toHaveLength(3);

    onPost = () => {};
    const next = await bot();
    await next.sender.finishStreaming(ctx, answer);
    const [, , ...parts] = chat();
    expect(parts.map((text) => text.slice(0, 4))).toEqual(['One.', 'Two.', 'Thre']);
  });
});
