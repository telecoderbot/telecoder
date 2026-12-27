/** The line a turn leaves in the log when it is over: which one, how it ended, how long it took, and nothing that was said. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'grammy';

const fx = vi.hoisted(() => ({
  /** What Claude does with the prompt. */
  claude: async (): Promise<{ text: string }> => ({ text: 'secret plans, in full' }),
  guard: { proceed: true, message: '' },
}));
vi.mock('../../src/providers/provider-router.js', () => ({ sendToAgent: () => fx.claude() }));
vi.mock('../../src/claude/memory-guard.js', () => ({ guardSpawn: async () => fx.guard }));
vi.mock('../../src/telegram/message-sender.js', () => ({
  messageSender: {
    startStreaming: async () => {}, finishStreaming: async () => {}, cancelStreaming: async () => {},
    sendCompletionNotification: async () => {}, hasLive: () => false,
  },
}));
vi.mock('../../src/bot/handlers/message/turn-notify.js', () => ({ closeTurn: async () => {}, relayCatchUpIfMissed: async () => {} }));

const { carryOut, startTurn } = await import('../../src/bot/turns.js');
const { cancelRequest, clearQueue } = await import('../../src/claude/request-queue.js');
const { ClaudeApiError } = await import('../../src/claude/pty-provider.js');
const { keep } = await import('../../src/bot/inbox.js');

const KEY = '42:7';
const PROMPT = 'my secret plans';
/** When the message was sent: some seconds before the bot begins with it. */
const SENT_AT = new Date('2026-12-27T15:00:00Z');

let lines: string[];
const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

function sent(messageId?: number): Context {
  const message = messageId && { message_id: messageId, date: SENT_AT.getTime() / 1000 };
  return { update: { update_id: 1, ...(message ? { message } : {}) }, ...(message ? { message } : {}), reply: async () => ({ message_id: 1 }) } as unknown as Context;
}
const start = (ctx = sent(9321), spec = {}) => startTurn(ctx, KEY, { prompt: PROMPT, label: 'Message', ...spec });
/** Has Claude take `seconds`, and then do `what`. */
const claudeTakes = (seconds: number, what: () => Promise<{ text: string }> = async () => ({ text: 'secret plans, in full' })) => {
  fx.claude = async () => { later(seconds); return what(); };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: SENT_AT.getTime() + 3_000 });
  lines = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { if (String(args[0]).startsWith('[Turns]')) lines.push(args.join(' ')); });
  }
  fx.guard = { proceed: true, message: '' };
});
afterEach(() => {
  expect(lines.join()).not.toContain('secret');
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the line in the log', () => {
  it('says how long it took, and how long after the message was sent it began', async () => {
    claudeTakes(252);
    await start();
    expect(lines).toEqual(['[Turns] 42:7: message 9321 done after 4m 12s, began 3s after it was sent']);
  });

  it('names what started it when that was no message', async () => {
    claudeTakes(12);
    await start(sent(), { label: 'Scheduled', scheduled: true });
    await start(sent(), { label: 'Suggestion' });
    expect(lines).toEqual(['[Turns] 42:7: scheduled turn done after 12s', '[Turns] 42:7: suggestion turn done after 12s']);
  });

  it('says that it was stopped', async () => {
    claudeTakes(5, async () => { await cancelRequest(KEY); return { text: 'as far as it got' }; });
    await start();
    expect(lines).toEqual(['[Turns] 42:7: message 9321 stopped after 5s, began 3s after it was sent']);
  });

  it('says what kind of error it failed with, once', async () => {
    claudeTakes(5, async () => { throw new ClaudeApiError(`400 about ${PROMPT}`); });
    await start();
    expect(lines).toEqual(['[Turns] 42:7: message 9321 failed (ClaudeApiError) after 5s, began 3s after it was sent']);
  });

  it('is there for one that never began', async () => {
    fx.guard = { proceed: false, message: 'no room' };
    await start();
    fx.guard = { proceed: true, message: '' };
    let done!: () => void;
    claudeTakes(5, () => new Promise((resolve) => { done = () => resolve({ text: '' }); }));
    const running = start();
    const waiting = start(sent(9322));
    clearQueue(KEY);
    await waiting;
    await vi.waitFor(() => expect(done).toBeDefined());
    done();
    await running;
    expect(lines).toEqual([
      '[Turns] 42:7: message 9321 dropped for lack of memory',
      '[Turns] 42:7: message 9322 cancelled while it waited',
      '[Turns] 42:7: message 9321 done after 5s, began 3s after it was sent',
    ]);
  });

  it('counts from the start for one that went on over a restart, and names the conversation', async () => {
    claudeTakes(60);
    const ctx = sent(9321);
    const turn = {
      prompt: PROMPT, label: 'Message',
      done: { started: { v: SENT_AT.getTime() + 1_000 }, turn: { v: { claudeSessionId: '0ee4ba7f-6350-42c4-a7c4-51fa95d1a036' } } },
    };
    await carryOut(ctx, keep(KEY, ctx.update, { turn }), turn);
    expect(lines).toEqual([
      '[Turns] 42:7: message 9321 done after 1m 2s, began 1s after it was sent, went on over a restart, conversation 0ee4ba7f',
    ]);
  });
});
