import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context } from 'grammy';

const secrets = vi.hoisted(() => ({ inDoubt: new Map<string, Promise<void>>() }));
vi.mock('../../src/claude/secret-request.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/claude/secret-request.js')>(),
  secretInDoubt: (_key: string, message: { text?: string }) => secrets.inDoubt.get(message.text ?? ''),
}));

import { createSecretGate } from '../../src/bot/middleware/secret-gate.js';

const text = (t: string, from = 1): Context => {
  const message = { message_id: 5, date: 0, chat: { id: from, type: 'private' }, text: t };
  return { chat: message.chat, from: { id: from }, message, update: { update_id: 1, message } } as unknown as Context;
};

/** Sends each at the same moment. What went on so far is in what it returns. */
function atOnce(...contexts: Context[]): string[] {
  const gate = createSecretGate();
  const went: string[] = [];
  for (const ctx of contexts) void gate(ctx, async () => { went.push(ctx.message!.text!); });
  return went;
}

beforeEach(() => {
  vi.useFakeTimers();
  secrets.inDoubt.clear();
});
afterEach(() => vi.useRealTimers());

describe('the gate for what may be a secret', () => {
  it('holds up nothing else', () => {
    expect(atOnce(text('one'), text('two'))).toEqual(['one', 'two']);
  });

  it('holds one until it is known, with what the same person sends behind it', async () => {
    let known!: () => void;
    secrets.inDoubt.set('hunter2', new Promise((resolve) => { known = resolve; }));
    const went = atOnce(text('before'), text('hunter2'), text('/cancel'), text('from someone else', 2));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(went).toEqual(['before', 'from someone else']);
    known();
    await vi.advanceTimersByTimeAsync(10);
    expect(went).toEqual(['before', 'from someone else', 'hunter2', '/cancel']);
  });

  it('gives up on that after a while', async () => {
    secrets.inDoubt.set('hunter2', new Promise(() => {}));
    const went = atOnce(text('hunter2'), text('/cancel'));
    await vi.advanceTimersByTimeAsync(9_900);
    expect(went).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(went).toEqual(['hunter2', '/cancel']);
  });
});
