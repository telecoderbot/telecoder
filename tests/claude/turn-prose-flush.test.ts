import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Context } from 'grammy';

const log = vi.hoisted(() => ({ text: undefined as string | undefined, sessionId: 'abc' as string | undefined }));

vi.mock('../../src/claude/session-manager.js', () => ({
  sessionManager: {
    getSession: () => ({ workingDirectory: '/tmp/x', claudeSessionId: log.sessionId }),
  },
}));
vi.mock('../../src/claude/session-jsonl.js', () => ({
  readLastAssistantTurnText: () => log.text,
}));

import { memoryJournal, type Journal } from '../../src/claude/journal.js';
import { dialogHooks, flushTurnProse, type DialogChat } from '../../src/claude/turn-prose-flush.js';
import { deliveredProse, stripDeliveredPrefix } from '../../src/claude/turn-prose.js';

const ctx = { chat: { id: 42 } } as unknown as Context;
const KEY = '42';
/** The turn's. */
let journal: Journal;

function fakeChat(): DialogChat & { posts: string[]; calls: string[] } {
  const posts: string[] = [];
  const calls: string[] = [];
  return {
    posts,
    calls,
    sendMessage: async (_ctx, text) => { posts.push(text); calls.push('send'); return posts.length; },
    noteQuestionPosted: async () => { calls.push('posted'); },
    noteQuestionAnswered: async () => { calls.push('answered'); },
  };
}

beforeEach(() => {
  journal = memoryJournal();
  log.text = undefined;
  log.sessionId = 'abc';
});

describe('flushTurnProse', () => {
  it('posts what the turn has written so far and remembers it', async () => {
    const chat = fakeChat();
    log.text = 'Here is why I am asking.';

    await flushTurnProse(KEY, journal, ctx, chat);

    expect(chat.posts).toEqual(['Here is why I am asking.']);
    expect(deliveredProse(journal)).toBe('Here is why I am asking.');
  });

  it('posts only what is new the second time, and nothing when nothing is', async () => {
    const chat = fakeChat();
    log.text = 'First.';
    await flushTurnProse(KEY, journal, ctx, chat);
    await flushTurnProse(KEY, journal, ctx, chat);
    log.text = 'First.\n\nSecond.';
    await flushTurnProse(KEY, journal, ctx, chat);

    expect(chat.posts).toEqual(['First.', 'Second.']);
    // The end of the turn then sends only what came after.
    expect(stripDeliveredPrefix('First.\n\nSecond.\n\nThe answer.', deliveredProse(journal))).toBe('The answer.');
  });

  it('leaves the prose for the end of the turn when it could not be posted', async () => {
    const chat = fakeChat();
    chat.sendMessage = async () => { throw new Error('network'); };
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    log.text = 'Not lost.';

    await flushTurnProse(KEY, journal, ctx, chat);

    expect(deliveredProse(journal)).toBeUndefined();
  });

  it('does nothing before claude has a session to read', async () => {
    const chat = fakeChat();
    log.sessionId = undefined;
    log.text = 'Unreachable.';

    await flushTurnProse(KEY, journal, ctx, chat);

    expect(chat.posts).toEqual([]);
  });
});

describe('dialogHooks', () => {
  it('posts the prose above a dialog, counts the dialog, and notes its answer', async () => {
    const chat = fakeChat();
    log.text = 'The plan follows.';
    const hooks = dialogHooks({ sessionKey: KEY, journal, ctx, flushes: () => true, chat: async () => chat });

    await hooks.beforePost!();
    await hooks.posted!();
    await hooks.settled!();

    expect(chat.posts).toEqual(['The plan follows.']);
    expect(chat.calls).toEqual(['send', 'posted', 'answered']);
  });

  it('counts the dialog without posting any prose when the turn has none of its own', async () => {
    // Before the prompt is submitted the log's last turn is the one before:
    // posting it would repeat a reply the chat already has.
    const chat = fakeChat();
    log.text = "The previous turn's reply.";
    const hooks = dialogHooks({ sessionKey: KEY, journal, ctx, flushes: () => false, chat: async () => chat });

    await hooks.beforePost!();
    await hooks.posted!();
    await hooks.settled!();

    expect(chat.posts).toEqual([]);
    expect(chat.calls).toEqual(['posted', 'answered']);
  });
});
