/** /botrestart full as a launcher's worker answers it: asks first, and only a fresh yes restarts. */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Context } from 'grammy';

const fx = vi.hoisted(() => ({
  work: null as null | { busy: { name: string; detail: string }[]; unanswered: string[] },
  restarts: 0,
  siblings: [] as string[],
}));

vi.mock('worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('worker_threads')>();
  return { ...actual, default: actual, isMainThread: false, parentPort: null };
});
// Run by hand, the suite has a terminal; the bot this stands for doesn't.
vi.mock('tty', async (importOriginal) => {
  const actual = await importOriginal<typeof import('tty')>();
  return { ...actual, default: actual, isatty: () => false };
});
vi.mock('../../src/worker-restart.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/worker-restart.js')>();
  return {
    ...actual,
    checkFullRestart: async () => fx.work,
    requestFullRestart: () => { fx.restarts++; return true; },
    requestSiblingRestart: async (name: string) => { fx.siblings.push(name); return { success: true, name }; },
  };
});

const { handleBotRestart, handleBotRestartCallback } = await import('../../src/bot/handlers/command/admin.js');

type Sent = { text: string; buttons: string[] };

function makeCtx(input: { text?: string; data?: string; askedAt?: number }): { ctx: Context; sent: Sent[] } {
  const sent: Sent[] = [];
  const ctx = {
    chat: { id: 1, type: 'private' },
    message: input.text ? { text: input.text, message_id: 1 } : undefined,
    callbackQuery: input.data
      ? { data: input.data, message: { message_id: 2, chat: { id: 1 }, date: Math.floor((input.askedAt ?? Date.now()) / 1000) } }
      : undefined,
    answerCallbackQuery: async () => true,
    editMessageReplyMarkup: async () => true,
    reply: async (text: string, opts?: { reply_markup?: { inline_keyboard?: { callback_data: string }[][] } }) => {
      sent.push({ text, buttons: (opts?.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data) });
      return { message_id: 3, chat: { id: 1 } };
    },
  };
  return { ctx: ctx as unknown as Context, sent };
}

beforeEach(() => {
  fx.work = { busy: [{ name: 'TeleCoder 1', detail: '1 background task' }], unanswered: [] };
  fx.restarts = 0;
  fx.siblings = [];
  vi.stubEnv('pm_id', '12');
  vi.stubEnv('autorestart', 'true');
  vi.stubEnv('INVOCATION_ID', '');
});

describe('/botrestart full', () => {
  it('asks first, naming what it ends, and is no bot name', async () => {
    const { ctx, sent } = makeCtx({ text: '/botrestart full' });
    await handleBotRestart(ctx);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('• TeleCoder 1: 1 background task');
    expect(sent[0].buttons).toEqual(['botrestart:full_go', 'botrestart:cancel']);
    expect(fx.restarts).toBe(0);
    expect(fx.siblings).toEqual([]);
  });

  it('is in the menu, and that asks too', async () => {
    const menu = makeCtx({ text: '/botrestart' });
    await handleBotRestart(menu.ctx);
    expect(menu.sent[0].buttons).toContain('botrestart:full');

    const tap = makeCtx({ data: 'botrestart:full' });
    await handleBotRestartCallback(tap.ctx);
    expect(tap.sent[0].buttons).toContain('botrestart:full_go');
    expect(fx.restarts).toBe(0);
  });

  it('restarts on a yes', async () => {
    const { ctx, sent } = makeCtx({ data: 'botrestart:full_go' });
    await handleBotRestartCallback(ctx);
    expect(fx.restarts).toBe(1);
    expect(sent[0].text).toContain('Restarting TeleCoder completely');
  });

  it('asks again when the question is old', async () => {
    const { ctx, sent } = makeCtx({ data: 'botrestart:full_go', askedAt: Date.now() - 60 * 60_000 });
    await handleBotRestartCallback(ctx);
    expect(fx.restarts).toBe(0);
    expect(sent[0].buttons).toContain('botrestart:full_go');
  });

  it('offers nothing where pm2 would not start it again', async () => {
    vi.stubEnv('autorestart', 'false');
    const { ctx, sent } = makeCtx({ text: '/botrestart full' });
    await handleBotRestart(ctx);
    expect(sent[0].text).toContain('Cannot restart TeleCoder completely');
    expect(sent[0].buttons).toEqual([]);
  });

  it('says how to get there from a launcher that predates it', async () => {
    fx.work = null;
    vi.stubEnv('name', 'telecoder');
    const { ctx, sent } = makeCtx({ text: '/botrestart full' });
    await handleBotRestart(ctx);
    expect(sent[0].text).toContain('pm2 restart telecoder');
    expect(sent[0].buttons).toEqual([]);
  });
});
