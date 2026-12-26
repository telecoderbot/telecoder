import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Context } from 'grammy';

const state = vi.hoisted(() => ({ log: '' as string | undefined, tracked: [] as string[] }));
const sendMessage = vi.hoisted(() => vi.fn(async () => 1));

vi.mock('../../src/claude/session-manager.js', () => ({
  sessionManager: {
    getSession: () => ({ claudeSessionId: 'session', workingDirectory: '/work' }),
    setLastRelayedAssistantText: (_key: string, text: string) => { state.tracked.push(text); },
  },
}));
vi.mock('../../src/claude/session-jsonl.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readTurnInLog: () => ({ upToEnd: state.log, records: state.log, ended: true }),
  lastAssistantTurnText: (raw: string) => raw,
}));
vi.mock('../../src/telegram/message-sender.js', () => ({ messageSender: { sendMessage } }));
vi.mock('../../src/telegram/send.js', () => ({ replyFormatted: vi.fn(async () => ({ message_id: 1 })) }));

const { relayCatchUpIfMissed } = await import('../../src/bot/handlers/message/turn-notify.js');

const ctx = {} as Context;
const BEFORE = 'Two ways to do this, and they differ in what happens to the old rows.';
const AFTER = 'Going with the migration, then.';

describe('relayCatchUpIfMissed', () => {
  beforeEach(() => {
    state.tracked = [];
    sendMessage.mockClear();
  });

  it('posts nothing when the reply is all the log holds', async () => {
    state.log = AFTER;
    await relayCatchUpIfMissed(ctx, '42', { text: AFTER, logFrom: 0 });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(state.tracked).toEqual([AFTER]);
  });

  it('does not repeat what the turn posted above a question it asked', async () => {
    state.log = `${BEFORE}\n\n${AFTER}`;
    await relayCatchUpIfMissed(ctx, '42', { text: AFTER, sentEarlier: BEFORE, logFrom: 0 });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(state.tracked).toEqual([`${BEFORE}\n\n${AFTER}`]);
  });

  it('does not repeat it when the turn ended at the question, with no reply after', async () => {
    state.log = BEFORE;
    await relayCatchUpIfMissed(ctx, '42', { text: '', sentEarlier: BEFORE, logFrom: 0 });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('still recovers a first half that never reached the chat', async () => {
    state.log = `${BEFORE}\n\n${AFTER}`;
    await relayCatchUpIfMissed(ctx, '42', { text: AFTER, logFrom: 0 });
    expect(sendMessage.mock.calls.map((call) => call[1])).toEqual([`${BEFORE}\n\n${AFTER}`]);
  });

  it('posts only the rest when the chat got the start of it', async () => {
    state.log = `${BEFORE}\n\n${AFTER}`;
    await relayCatchUpIfMissed(ctx, '42', { text: BEFORE, logFrom: 0 });
    expect(sendMessage.mock.calls.map((call) => call[1])).toEqual([AFTER]);
  });

  it('leaves the previous reply alone after a prompt Claude never got', async () => {
    state.log = `${BEFORE}\n\n${AFTER}`;
    await relayCatchUpIfMissed(ctx, '42', { text: 'Held for approval.' });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(state.tracked).toEqual([]);
  });
});
