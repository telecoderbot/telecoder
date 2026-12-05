/**
 * A message the memory guard dropped comes back with "↩️ Send it again": the
 * notice carries the button, and a tap sends the kept text down the typed
 * path again (guard included), once, and only for whoever sent it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Context } from 'grammy';

const guard = vi.hoisted(() => ({ outcome: { proceed: false, message: '🧠 Dropped.' } }));
const ran = vi.hoisted(() => [] as string[]);

vi.mock('../../src/claude/memory-guard.js', () => ({ guardSpawn: vi.fn(async () => guard.outcome) }));
vi.mock('../../src/bot/handlers/message/shared.js', () => ({
  fireAutoTopic: vi.fn(),
  requireSession: vi.fn(async () => true),
  runQueuedTurn: vi.fn(async (_ctx: unknown, _key: string, _text: string, _label: string, run: () => Promise<void>) => run()),
}));
vi.mock('../../src/telegram/streaming-turn.js', () => ({
  progressCallbacks: () => ({}),
  toolCallbacks: () => ({}),
  withStreamingTurn: vi.fn(async (_ctx: unknown, _key: string, text: string) => { ran.push(text); }),
}));
vi.mock('../../src/utils/admins.js', () => ({ getAdminIds: () => [1] }));

const { runTurn } = await import('../../src/bot/handlers/message/turn-runner.js');
const { handleResendCallback, clearDroppedMessages, RESEND_LABEL } = await import('../../src/bot/handlers/resend-dropped.js');

const CHAT = -100123;
const KEY = `${CHAT}`;

interface Fake {
  ctx: Context;
  replies: { text: string; markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }[];
  answers: string[];
  edits: string[];
  markupCleared: number;
}

function fake(fromId: number, data?: string, noticeText = '🧠 Dropped.'): Fake {
  const f: Fake = { replies: [], answers: [], edits: [], markupCleared: 0 } as unknown as Fake;
  f.ctx = {
    chat: { id: CHAT, type: 'supergroup' },
    from: { id: fromId },
    ...(data ? { callbackQuery: { data, message: { message_id: 9, text: noticeText } } } : {}),
    reply: async (text: string, opts?: { reply_markup?: Fake['replies'][number]['markup'] }) => { f.replies.push({ text, markup: opts?.reply_markup }); },
    answerCallbackQuery: async (o?: { text?: string }) => { f.answers.push(o?.text ?? ''); },
    editMessageText: async (text: string) => { f.edits.push(text); },
    editMessageReplyMarkup: async () => { f.markupCleared++; },
  } as unknown as Context;
  return f;
}

/** Drop `text` for user `from` and return the button's callback data. */
async function drop(text: string, from = 7): Promise<string> {
  const f = fake(from);
  await runTurn(f.ctx, KEY, text);
  const button = f.replies[0].markup!.inline_keyboard[0][0];
  expect(button.text).toBe(RESEND_LABEL);
  return button.callback_data;
}

beforeEach(() => {
  clearDroppedMessages();
  ran.length = 0;
  guard.outcome = { proceed: false, message: '🧠 Dropped.' };
});

describe('resending a dropped message', () => {
  it('puts the button on the notice and sends the kept text on a tap, once', async () => {
    const data = await drop('refactor the parser');
    expect(ran).toEqual([]);

    guard.outcome = { proceed: true, message: '' };
    const tap = fake(7, data);
    await handleResendCallback(tap.ctx);
    expect(ran).toEqual(['refactor the parser']);
    expect(tap.edits).toEqual(['🧠 Dropped.\n\n↩️ Sent again.']);

    const again = fake(7, data);
    await handleResendCallback(again.ctx);
    expect(ran).toEqual(['refactor the parser']);
    expect(again.answers[0]).toContain('no longer kept');
  });

  it('goes through the guard again, which can drop it again with a fresh button', async () => {
    const data = await drop('hello');
    const tap = fake(7, data);
    await handleResendCallback(tap.ctx);
    expect(ran).toEqual([]);
    expect(tap.replies[0].markup!.inline_keyboard[0][0].callback_data).not.toBe(data);
  });

  it('lets the sender and an admin send it again, not a bystander', async () => {
    const data = await drop('mine');
    guard.outcome = { proceed: true, message: '' };

    const bystander = fake(42, data);
    await handleResendCallback(bystander.ctx);
    expect(ran).toEqual([]);
    expect(bystander.answers[0]).toContain('Only whoever sent it');

    await handleResendCallback(fake(1, data).ctx);
    expect(ran).toEqual(['mine']);
  });

  it('says so for a button it no longer knows, and takes it down', async () => {
    const tap = fake(7, 'rsd:unknown');
    await handleResendCallback(tap.ctx);
    expect(ran).toEqual([]);
    expect(tap.markupCleared).toBe(1);
  });
});
