/**
 * /botrebuild and /botrestart while Telegram refuses all the bot sends: they go ahead,
 * and how it went is said once it can be. The launcher is stood in for by its own tally
 * at the other end of the worker's port, which hands back the ids it was given.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { Api, Context, type Bot } from 'grammy';

const fx = vi.hoisted(() => {
  const nodeFs = process.getBuiltinModule('fs');
  const nodeOs = process.getBuiltinModule('os');
  const nodePath = process.getBuiltinModule('path');
  const { EventEmitter } = process.getBuiltinModule('events');
  process.env.TELECODER_TEST_HOME = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'telecoder-refused-'));
  const answer = (msg: object) => queueMicrotask(() => { port.emit('message', msg); });
  const port = Object.assign(new EventEmitter(), {
    postMessage(msg: { type: string }) {
      state.asked.push(msg);
      if (msg.type === 'launcher_stale') answer({ type: 'launcher_stale_result', stale: false, fullRestart: true });
      if (msg.type === 'restart_all_when_idle' && state.launcherAnswers) answer({ type: 'restart_all_when_idle_result', names: ['One', 'Two'] });
    },
  });
  const state = {
    port,
    /** A bot of its own, without a launcher. */
    alone: false,
    /** What the bot asked of the launcher. */
    asked: [] as { type: string; [key: string]: unknown }[],
    launcherAnswers: true,
    /** What it ran. */
    ran: [] as string[],
    buildFails: false,
    remote: { kind: 'same', ref: 'origin/main' } as { kind: string; ref: string },
    build: null as string | null,
  };
  return state;
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
});
vi.mock('worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('worker_threads')>();
  const mocked = { ...actual, parentPort: fx.port, get isMainThread() { return fx.alone; } };
  return Object.defineProperty(mocked, 'default', { value: mocked });
});
// Run by hand, the suite has a terminal; the bot this stands for doesn't.
vi.mock('tty', async (importOriginal) => {
  const actual = await importOriginal<typeof import('tty')>();
  return { ...actual, default: actual, isatty: () => false };
});
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile = (file: string, args: string[], _opts: unknown, done: (error: Error | null, out: string, err: string) => void) => {
    fx.ran.push([file, ...args].join(' '));
    done(fx.buildFails ? new Error('exit 2') : null, '', fx.buildFails ? 'src/x.ts: no good' : '');
  };
  return { ...actual, default: { ...actual, execFile }, execFile };
});
vi.mock('../../src/utils/install-mode.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/utils/install-mode.js')>(),
  isCheckout: () => true,
}));
// Not this checkout's own, which may well be behind.
vi.mock('../../src/utils/version-check.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/utils/version-check.js')>(),
  checkRemote: async () => fx.remote,
}));
vi.mock('../../src/utils/build-info.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/utils/build-info.js')>(),
  describeRunningBuild: () => fx.build,
}));
vi.mock('../../src/utils/git-pull.js', () => ({
  pullTrackedBranch: async () => {
    fx.ran.push('pull');
    return { kind: 'pulled', ref: 'origin/main', count: 1, subjects: ['fix: it'], installed: false };
  },
}));

const { BOT_ID } = await import('../../src/config.js');
const { handleBotRebuild, handleBotRestart, handleBotRestartCallback } = await import('../../src/bot/handlers/command/admin.js');
const { initRestartWhenIdle } = await import('../../src/restart-when-idle.js');
const { resetPace, watchPace } = await import('../../src/telegram/live-pace.js');
const { finishRestartStatus } = await import('../../src/restart-status.js');
const { IdleRestart } = await import('../../src/utils/idle-restart.js');

const CHAT = 1;
const THREAD = 77;
/** As long as the last part of the block this is about. */
const REFUSED_FOR_S = 2_899;

let api: Api;
let refusesUntil: number;
let calls: { method: string; payload: Record<string, unknown> }[];
const sent = () => calls.filter((c) => c.method === 'sendMessage').map((c) => ({ text: String(c.payload.text), thread: c.payload.message_thread_id }));
const askedFor = (type: string) => fx.asked.filter((msg) => msg.type === type);

/** Telegram takes nothing, from now until it has been refusing for {@link REFUSED_FOR_S}. */
const refuse = () => { refusesUntil = Date.now() + REFUSED_FOR_S * 1000; };
const untilItIsOver = () => vi.advanceTimersByTimeAsync(REFUSED_FOR_S * 1000 + 10_000);

function command(text: string, thread?: number): Context {
  return new Context({
    update_id: 1,
    message: {
      message_id: 10, date: 0, text,
      chat: { id: CHAT, type: 'private', first_name: 'u' },
      from: { id: CHAT, is_bot: false, first_name: 'u' },
      ...(thread ? { message_thread_id: thread, is_topic_message: true } : {}),
    },
  } as never, api, {} as never);
}

/** The launcher's end of the last /botrebuild: its tally, shown by whichever bot is there by then. */
function launcherTally() {
  const { chatId, messageId, note } = askedFor('restart_all_when_idle').at(-1) as unknown as { chatId: number; messageId: number; note?: string };
  const tally = new IdleRestart({ instance: 'One', chatId, messageId, note }, ['One', 'Two']);
  const show = async () => {
    fx.port.emit('message', { type: 'drain_render', chatId: tally.origin.chatId, messageId: tally.origin.messageId, ...tally.render() });
    await vi.advanceTimersByTimeAsync(0);
  };
  return {
    waitsFor: async (name: string, work: string) => { tally.busy(name, work); await show(); },
    restarts: async (...names: string[]) => { for (const name of names) { tally.restarting(name); tally.down(name); tally.up(name); } await show(); },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('pm_id', '12');
  vi.stubEnv('autorestart', 'true');
  vi.stubEnv('INVOCATION_ID', '');
  fs.mkdirSync(path.join(process.env.TELECODER_TEST_HOME!, '.telecoder'), { recursive: true });
  Object.assign(fx, { alone: false, launcherAnswers: true, buildFails: false, remote: { kind: 'same', ref: 'origin/main' }, build: null });
  fx.asked.length = 0;
  fx.ran.length = 0;
  fx.port.removeAllListeners();
  resetPace();
  calls = [];
  refusesUntil = 0;
  api = new Api('123456789:TEST_TOKEN');
  api.config.use(async (_prev, method, payload) => {
    const retry_after = Math.ceil((refusesUntil - Date.now()) / 1000);
    if (retry_after > 0) {
      return { ok: false, error_code: 429, description: `Too Many Requests: retry after ${retry_after}`, parameters: { retry_after } } as never;
    }
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: method === 'sendMessage' ? { message_id: 5000 + calls.length, date: 0, chat: { id: CHAT } } : true } as never;
  });
  watchPace({ api } as Bot);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
afterAll(() => {
  fs.rmSync(process.env.TELECODER_TEST_HOME!, { recursive: true, force: true });
  delete process.env.TELECODER_TEST_HOME;
});

describe('/botrebuild while Telegram refuses what the bot sends', () => {
  it('restarts the bots, and says how that ended in the thread it was asked in', async () => {
    refuse();
    await handleBotRebuild(command('/botrebuild', THREAD));
    expect(fx.ran).toEqual(['npm run build']);
    expect(askedFor('restart_all_when_idle')).toHaveLength(1);

    // Told to the bot that comes after the one that was asked, which knows nothing of it.
    initRestartWhenIdle(api);
    const launcher = launcherTally();
    await launcher.waitsFor('Two', '1 message being handled');
    await launcher.restarts('One', 'Two');
    expect(sent()).toEqual([]);

    await untilItIsOver();
    expect(sent()).toEqual([
      { text: expect.stringMatching(/^📬 Telegram refused this bot's messages for 48 minutes/), thread: THREAD },
      { text: '✅ All 2 bots are on the new build.', thread: THREAD },
    ]);
  });

  it('says so in the chat when it was asked outside a thread', async () => {
    refuse();
    await handleBotRebuild(command('/botrebuild'));
    initRestartWhenIdle(api);
    await launcherTally().restarts('One', 'Two');
    await untilItIsOver();
    expect(sent().at(-1)).toEqual({ text: expect.stringMatching(/^✅ All 2 bots/), thread: undefined });
  });

  it('gets a status message that did go out right in the end', async () => {
    await handleBotRebuild(command('/botrebuild', THREAD));
    const status = sent().length;
    expect(sent().map((m) => m.text)).toEqual(['🔨 Building...']);
    initRestartWhenIdle(api);
    const launcher = launcherTally();
    await launcher.waitsFor('Two', '1 message being handled');
    refuse();
    await launcher.restarts('One');
    await launcher.restarts('Two');
    await untilItIsOver();
    expect(sent()).toHaveLength(status);
    const edits = calls.filter((c) => c.method === 'editMessageText');
    expect(edits.at(-1)?.payload).toMatchObject({
      message_id: 5000 + status, text: '✅ All 2 bots are on the new build.', reply_markup: { inline_keyboard: [] },
    });
  });

  it('says so later when the launcher does not take it', async () => {
    fx.launcherAnswers = false;
    refuse();
    const done = handleBotRebuild(command('/botrebuild', THREAD));
    await vi.advanceTimersByTimeAsync(3_000);
    await done;
    await untilItIsOver();
    expect(sent().at(-1)).toEqual({ text: expect.stringContaining('the launcher did not take the restart'), thread: THREAD });
  });
});

describe('a restart is only heard of in the message that said it was under way', () => {
  const edits = () => calls.filter((c) => c.method === 'editMessageText').map((c) => c.payload);

  it('/botrebuild goes from building to all bots being back, with the version', async () => {
    fx.build = 'abc1234 fix: it';
    fx.remote = { kind: 'behind', ref: 'origin/main' };
    // Which bots is no longer a choice.
    await handleBotRebuild(command('/botrebuild one', THREAD));
    expect(askedFor('restart_all_when_idle')).toEqual([expect.objectContaining({ chatId: CHAT, messageId: 5001 })]);

    initRestartWhenIdle(api);
    const launcher = launcherTally();
    await launcher.waitsFor('Two', '1 message being handled');
    expect(edits().at(-1)).toMatchObject({ reply_markup: { inline_keyboard: [[{ callback_data: 'botrebuild:idle_force' }, { callback_data: 'botrebuild:idle_cancel' }]] } });
    await launcher.restarts('One', 'Two');
    expect(sent()).toEqual([{ text: '🔨 Building...', thread: THREAD }]);
    expect(edits().at(-1)).toMatchObject({
      message_id: 5001,
      text: '✅ All 2 bots are on the new build.\nVersion: abc1234 fix: it\n\n'
        + "⚠️ origin/main has commits this checkout doesn't. /botrebuild pull brings them in and builds them.",
      reply_markup: { inline_keyboard: [] },
    });
  });

  it('/botrestart all asks for all at once', async () => {
    await handleBotRestart(command('/botrestart all'));
    expect(askedFor('restart_all_when_idle')).toEqual([expect.objectContaining({ messageId: 5001, now: true })]);
    expect(askedFor('restart_all')).toEqual([]);
  });

  it('/botrestart all still restarts them when the launcher says nothing', async () => {
    fx.launcherAnswers = false;
    const done = handleBotRestart(command('/botrestart all'));
    await vi.advanceTimersByTimeAsync(3_000);
    await done;
    expect(askedFor('restart_all')).toHaveLength(1);
    await finishRestartStatus(api);
    expect(edits().at(-1)).toMatchObject({ message_id: 5001, text: '✅ TeleCoder restarted and is ready.' });
  });

  it('/botrestart one is ended by the next bot, once', async () => {
    fx.build = 'abc1234 fix: it';
    await handleBotRestart(command('/botrestart one', THREAD));
    const before = sent().length;
    await finishRestartStatus(api);
    await finishRestartStatus(api);
    expect(sent()).toHaveLength(before);
    expect(edits()).toEqual([expect.objectContaining({ message_id: 5001, text: '✅ TeleCoder restarted and is ready.\nVersion: abc1234 fix: it' })]);
  });

  it('is ended in the thread when Telegram refused that message', async () => {
    refuse();
    await handleBotRestart(command('/botrestart one', THREAD));
    await finishRestartStatus(api);
    await untilItIsOver();
    expect(sent().at(-1)).toEqual({ text: '✅ TeleCoder restarted and is ready.', thread: THREAD });
  });

  it('a bot that comes back long after, or after a crash, says nothing', async () => {
    await handleBotRestart(command('/botrestart one'));
    calls = [];
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await finishRestartStatus(api);
    await finishRestartStatus(api);
    expect(calls).toEqual([]);
  });

  it('a build at a time', async () => {
    const first = handleBotRebuild(command('/botrebuild'));
    await handleBotRebuild(command('/botrebuild'));
    await first;
    expect(fx.ran).toEqual(['npm run build']);
    expect(sent().map((m) => m.text)).toContain('🔨 A build is running already, and the bots restart after it.');
  });
});

describe('the other ways to restart while Telegram refuses what the bot sends', () => {
  it.each([
    ['/botrebuild pull', ['pull', 'npm run build'], 'restart_all_when_idle'],
    ['/botrestart one', [], 'restart'],
    ['/botrestart all', [], 'restart_all_when_idle'],
  ])('%s goes ahead', async (text, ran, request) => {
    refuse();
    await (text.startsWith('/botrebuild') ? handleBotRebuild : handleBotRestart)(command(text));
    expect(fx.ran).toEqual(ran);
    expect(askedFor(request)).toHaveLength(1);
  });

  it('a yes to restarting everything goes ahead', async () => {
    refuse();
    const message = { message_id: 9, date: Math.floor(Date.now() / 1000), chat: { id: CHAT, type: 'private', first_name: 'u' } };
    const ctx = new Context({
      update_id: 2,
      callback_query: { id: 'cb', from: { id: CHAT, is_bot: false, first_name: 'u' }, chat_instance: 'x', data: 'botrestart:full_go', message },
    } as never, api, {} as never);
    // As letTapsGoUnanswered (unanswered-taps.ts) has it.
    vi.spyOn(ctx, 'answerCallbackQuery').mockResolvedValue(true);
    await handleBotRestartCallback(ctx);
    expect(askedFor('full_restart')).toHaveLength(1);
  });

  it.each(['/botrestart', '/botrebuild'])('%s of a bot without a launcher goes ahead', async (text) => {
    fx.alone = true;
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const exitCode = process.exitCode;
    const tap = new Context({
      update_id: 3,
      callback_query: {
        id: 'cb', from: { id: CHAT, is_bot: false, first_name: 'u' }, chat_instance: 'x', data: `${text.slice(1)}:one`,
        message: { message_id: 9, date: 0, chat: { id: CHAT, type: 'private', first_name: 'u' } },
      },
    } as never, api, {} as never);
    vi.spyOn(tap, 'answerCallbackQuery').mockResolvedValue(true);
    refuse();
    try {
      if (text === '/botrestart') await handleBotRestartCallback(tap);
      else await handleBotRebuild(command('/botrebuild'));
      expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM');
    } finally {
      process.exitCode = exitCode;
    }
  });

  it('a build that fails is said later, and restarts nothing', async () => {
    fx.buildFails = true;
    refuse();
    await handleBotRebuild(command('/botrebuild', THREAD));
    expect(askedFor('restart_all_when_idle')).toEqual([]);
    const file = path.join(process.env.TELECODER_TEST_HOME!, '.telecoder', `outbox-${BOT_ID}.json`);
    expect(fs.readFileSync(file, 'utf-8')).toContain('Build failed');
    await untilItIsOver();
    expect(sent().at(-1)).toEqual({ text: expect.stringMatching(/^❌ Build failed\.[^]*no good/), thread: THREAD });
  });
});
