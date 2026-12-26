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
vi.mock('../../src/bot/handlers/session-guard.js', () => ({ requireSession: vi.fn(async () => true) }));
vi.mock('../../src/providers/provider-router.js', () => ({
  sendToAgent: vi.fn(async (_key: string, prompt: string) => { ran.push(prompt); return { text: 'Done.', toolsUsed: [] }; }),
}));
vi.mock('../../src/telegram/message-sender.js', () => ({
  messageSender: { startStreaming: async () => {}, finishStreaming: async () => {}, cancelStreaming: async () => {}, sendCompletionNotification: async () => {} },
}));
vi.mock('../../src/bot/handlers/message/turn-notify.js', () => ({ relayCatchUpIfMissed: async () => {}, closeTurn: async () => {} }));
vi.mock('../../src/utils/admins.js', () => ({ getAdminIds: () => [1] }));

const { startTurn } = await import('../../src/bot/turns.js');
const { admitResendTap, handleResendCallback, resendKeyboard, clearKeptMessages, RESEND_LABEL } = await import('../../src/bot/handlers/resend.js');
/** A tap the way it goes when there is nothing to wait for. */
const tapped = async (ctx: Context) => admitResendTap(ctx, () => handleResendCallback(ctx));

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
    update: { update_id: 1 },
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

/** Drop `prompt` for user `from` and return the button's callback data. */
async function drop(prompt: string, from = 7, imagePaths?: string[]): Promise<string> {
  const f = fake(from);
  await startTurn(f.ctx, KEY, { prompt, label: 'Message', imagePaths });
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
    await tapped(tap.ctx);
    expect(ran).toEqual(['refactor the parser']);
    expect(tap.deleted).toBe(1); // the guard's notice has nothing left to say
    expect(tap.edits).toEqual([]);

    const again = fake(7, data);
    await tapped(again.ctx);
    expect(ran).toEqual(['refactor the parser']);
    expect(again.answers[0]).toContain('no longer kept');
  });

  it('marks the notice as sent again when it cannot be deleted', async () => {
    const data = await drop('hello');
    guard.outcome = { proceed: true, message: '' };
    deleteFails = true;
    const tap = fake(7, data);
    await tapped(tap.ctx);
    expect(ran).toEqual(['hello']);
    expect(tap.edits).toEqual(['🧠 Dropped.\n\n↩️ Sent again.']);
  });

  it('keeps an error it sits under, marked as sent again', async () => {
    const data = resendKeyboard(KEY, { prompt: 'hello' }, 7).inline_keyboard[0][0].callback_data;
    guard.outcome = { proceed: true, message: '' };
    const tap = fake(7, data, '❌ Error: not delivered');
    await tapped(tap.ctx);
    expect(ran).toEqual(['hello']);
    expect(tap.deleted).toBe(0);
    expect(tap.edits).toEqual(['❌ Error: not delivered\n\n↩️ Sent again.']);
  });

  it('goes through the guard again, which can drop it again with a fresh button', async () => {
    const data = await drop('hello');
    const tap = fake(7, data);
    await tapped(tap.ctx);
    expect(ran).toEqual([]);
    expect(tap.replies[0].markup!.inline_keyboard[0][0].callback_data).not.toBe(data);
  });

  it('lets the sender and an admin send it again, not a bystander', async () => {
    const data = await drop('mine');
    guard.outcome = { proceed: true, message: '' };

    const bystander = fake(42, data);
    await tapped(bystander.ctx);
    expect(ran).toEqual([]);
    expect(bystander.answers[0]).toContain('Only whoever sent it');

    await tapped(fake(1, data).ctx);
    expect(ran).toEqual(['mine']);
  });

  it('says so for a button it no longer knows, and takes it down', async () => {
    const tap = fake(7, 'rsd:unknown');
    await tapped(tap.ctx);
    expect(ran).toEqual([]);
    expect(tap.markupCleared).toBe(1);
  });

  it('sends an upload again as its note, for as long as its images are in the uploads folder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-resend-'));
    const png = path.join(dir, 'photo.png');
    fs.writeFileSync(png, 'an image');
    const note = `User sent an image.\nSaved at: ${png}`;
    try {
      const [first, second] = [await drop(note, 7, [png]), await drop(note, 7, [png])];
      guard.outcome = { proceed: true, message: '' };
      await tapped(fake(7, first).ctx);
      expect(ran).toEqual([note]);

      // Gone from the folder by the time of the tap: say so rather than send it without them.
      fs.rmSync(png);
      const tap = fake(7, second);
      await tapped(tap.ctx);
      expect(ran).toEqual([note]);
      expect(tap.replies[0].text).toContain('gone from the uploads folder');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
