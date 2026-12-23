/**
 * A message the memory guard dropped comes back with "↩️ Send it again": the
 * notice carries the button, and a tap sends the kept text down the typed
 * path again (guard included), once, and only for whoever sent it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Context } from 'grammy';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const guard = vi.hoisted(() => ({ outcome: { proceed: false, message: '🧠 Dropped.' } }));
const ran = vi.hoisted(() => [] as string[]);
let deleteFails = false;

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
const { runUploadTurn, imageAttachment } = await import('../../src/bot/handlers/photo.handler.js');
const { handleResendCallback, resendKeyboard, clearKeptMessages, RESEND_LABEL } = await import('../../src/bot/handlers/resend.js');

const CHAT = -100123;
const KEY = `${CHAT}`;

interface Fake {
  ctx: Context;
  replies: { text: string; markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }[];
  answers: string[];
  edits: string[];
  markupCleared: number;
  deleted: number;
}

function fake(fromId: number, data?: string, noticeText = '🧠 Dropped.'): Fake {
  const f: Fake = { replies: [], answers: [], edits: [], markupCleared: 0, deleted: 0 } as unknown as Fake;
  f.ctx = {
    chat: { id: CHAT, type: 'supergroup' },
    from: { id: fromId },
    ...(data ? { callbackQuery: { data, message: { message_id: 9, text: noticeText } } } : {}),
    reply: async (text: string, opts?: { reply_markup?: Fake['replies'][number]['markup'] }) => { f.replies.push({ text, markup: opts?.reply_markup }); },
    answerCallbackQuery: async (o?: { text?: string }) => { f.answers.push(o?.text ?? ''); },
    editMessageText: async (text: string) => { f.edits.push(text); },
    editMessageReplyMarkup: async () => { f.markupCleared++; },
    deleteMessage: async () => {
      if (deleteFails) throw new Error("message can't be deleted");
      f.deleted++;
    },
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
  clearKeptMessages();
  ran.length = 0;
  deleteFails = false;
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
    expect(tap.deleted).toBe(1); // the guard's notice has nothing left to say
    expect(tap.edits).toEqual([]);

    const again = fake(7, data);
    await handleResendCallback(again.ctx);
    expect(ran).toEqual(['refactor the parser']);
    expect(again.answers[0]).toContain('no longer kept');
  });

  it('marks the notice as sent again when it cannot be deleted', async () => {
    const data = await drop('hello');
    guard.outcome = { proceed: true, message: '' };
    deleteFails = true;
    const tap = fake(7, data);
    await handleResendCallback(tap.ctx);
    expect(ran).toEqual(['hello']);
    expect(tap.edits).toEqual(['🧠 Dropped.\n\n↩️ Sent again.']);
  });

  it('keeps an error it sits under, marked as sent again', async () => {
    const data = resendKeyboard(KEY, { prompt: 'hello' }, 7).inline_keyboard[0][0].callback_data;
    guard.outcome = { proceed: true, message: '' };
    const tap = fake(7, data, '❌ Error: not delivered');
    await handleResendCallback(tap.ctx);
    expect(ran).toEqual(['hello']);
    expect(tap.deleted).toBe(0);
    expect(tap.edits).toEqual(['❌ Error: not delivered\n\n↩️ Sent again.']);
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

  it('sends an upload again as its note, with its images read back from the uploads folder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-resend-'));
    const png = path.join(dir, 'photo.png');
    // A 1x1 PNG.
    fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'));
    try {
      const f = fake(7);
      await runUploadTurn(f.ctx, KEY, 'User sent an image.', [imageAttachment(png)]);
      const data = f.replies[0].markup!.inline_keyboard[0][0].callback_data;

      guard.outcome = { proceed: true, message: '' };
      await handleResendCallback(fake(7, data).ctx);
      expect(ran).toEqual(['User sent an image.']);

      // Gone from the folder by the time of the tap: say so rather than send it without them.
      guard.outcome = { proceed: false, message: '🧠 Dropped.' };
      const g = fake(7);
      await runUploadTurn(g.ctx, KEY, 'User sent an image.', [imageAttachment(png)]);
      fs.rmSync(png);
      guard.outcome = { proceed: true, message: '' };
      const tap = fake(7, g.replies[0].markup!.inline_keyboard[0][0].callback_data);
      await handleResendCallback(tap.ctx);
      expect(ran).toEqual(['User sent an image.']);
      expect(tap.replies[0].text).toContain('gone from the uploads folder');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
