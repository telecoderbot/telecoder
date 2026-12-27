/**
 * The bot that createBot assembles, with real auth, collectors, sequentialize and
 * handlers, for tests of what those make of a message together. Only Telegram and
 * the provider are stood in for. The one for the provider gives a turn's prompt to
 * Claude once and then waits for the answer, over restarts too, as the real one
 * does.
 *
 * A restart here is a real one as far as the code can tell: the modules are loaded
 * again, so all that's left of the last bot is what it had on disk.
 *
 * This is tests/helpers/whole-bot.ts for the random runs. There the bots before the
 * live one are still at work in the same process, in the middle of anything, so each
 * call knows which bot makes it, and only the live one gets anything done.
 */

import { afterAll, beforeAll, beforeEach, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { Api, type Bot, type Context } from 'grammy';
import type { BranchOpener } from '../../src/bot/middleware/queued-messages.js';
import type { Journal } from '../../src/claude/journal.js';

// Every bot in here loads its modules afresh, which on a busy machine takes a while.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const fx = vi.hoisted(() => {
  // Before any import: the state directories are resolved as modules load.
  const nodeFs = process.getBuiltinModule('fs');
  const nodeOs = process.getBuiltinModule('os');
  const nodePath = process.getBuiltinModule('path');
  process.env.TELECODER_TEST_HOME = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'telecoder-inbox-'));
  return {
    calls: [] as { method: string; payload: Record<string, unknown>; sentId?: number }[],
    /** What was typed at Claude. */
    prompts: [] as string[],
    /** How each turn that is waited on ends, by its prompt. */
    ends: new Map<string, { key: string; signal: AbortSignal; answer: () => void }>(),
    /** What a prompt waits for before it can go in, as behind a turn of Claude's own. */
    busy: undefined as Promise<void> | undefined,
    /** Whether the claude of the turns from before the restart ended with them unfinished. */
    claudeGone: false,
    /** Whether Claude takes its time to stop when told to. */
    slowToStop: false,
    nextId: 5000,
    /** Whether Claude is waiting for the user to send a secret. */
    secretAsked: false,
    /** Calls to Telegram, by the text in them or their method, that don't land until `until` resolves. */
    held: undefined as { text?: RegExp; method?: string; until: Promise<void> } | undefined,
    /** What opens a branch, in place of the real thing. */
    openBranch: undefined as BranchOpener | undefined,
    /** Claude Code's /btw, for the tests that ask it something: what was asked, and the answer it gives. */
    btw: undefined as { asked: string[]; answer: Promise<string> } | undefined,
    /** How long a plain message waits for forwards behind it, in the bots started from here on. */
    commentWaitMs: 0,
    batchMs: 0,
    groq: false,
    /** Which bot is the live one. The timers of the ones before it go on, and may do nothing. */
    gen: 0,
    als: new (process.getBuiltinModule('async_hooks').AsyncLocalStorage)<number>(),
    onPrompt: undefined as undefined | ((key: string, text: string) => void),
    /** What a call to Telegram comes to: how long it takes to get there, and the answer to get back, and whether it's refused. */
    fate: undefined as undefined | ((method: string, payload: Record<string, unknown>) => { there: number; back: number; error?: string }),
    onCall: undefined as undefined | ((call: { method: string; payload: Record<string, unknown>; sentId?: number; error?: string }) => void),
    onWrite: undefined as undefined | ((file: string, text: string) => void),
    stopDelay: undefined as undefined | (() => number),
    /** A turn of Claude's own, as the screen shows it. */
    ownTurn: false,
    onOwnStop: undefined as undefined | (() => void),
    /** Threads of the chat that have a session, over restarts. */
    threads: [] as number[],
    topics: false,
  };
});

// Vitest won't export a hoisted variable where it's declared.
export { fx };

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
});

vi.mock('../../src/utils/json-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/json-store.js')>();
  return {
    ...actual,
    writeJsonFile: (...args: Parameters<typeof actual.writeJsonFile>) => {
      if (fx.als.getStore() !== fx.gen) return undefined as never;
      fx.onWrite?.(String(args[0]), JSON.stringify(args[1]));
      return actual.writeJsonFile(...args);
    },
  };
});

const never = () => new Promise<never>(() => {});

vi.mock('../../src/providers/provider-router.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/providers/provider-router.js')>();
  return {
    ...actual,
    sendToAgent: async (key: string, message: string, { journal, abortController, telegramCtx }: SendOptions) => {
      const gen = fx.als.getStore();
      const alive = async () => { if (gen !== fx.gen) await never(); };
      await telegramCtx.api.getMe();
      await alive();
      if (!journal.get('sent')) {
        journal.waiting();
        while (fx.ownTurn && key === '1') { await new Promise((r) => setTimeout(r, 15)); await alive(); if (abortController.signal.aborted) break; }
        if (abortController.signal.aborted) return { text: '', toolsUsed: [] };
      }
      await journal.step('sent', () => {
        fx.prompts.push(message);
        fx.onPrompt?.(key, message);
        journal.set('turn', { pid: 1 });
        return true;
      });
      await journal.step('quiet', () => {});
      await alive();
      const over = new Promise((resolve) => {
        const end = { key, signal: abortController.signal, answer: () => { if (gen !== fx.gen) return; fx.ends.delete(message); resolve({ text: `answer to ${message}`, toolsUsed: [] }); } };
        fx.ends.set(message, end);
        const stop = () => setTimeout(() => {
          if (gen !== fx.gen) return;
          if (fx.ends.get(message) === end) fx.ends.delete(message);
          resolve({ text: '', toolsUsed: [] });
        }, fx.stopDelay?.() ?? 0);
        if (abortController.signal.aborted) stop();
        else abortController.signal.addEventListener('abort', stop);
      });
      journal.waiting();
      return over;
    },
  };
});

vi.mock('../../src/providers/claude-provider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/providers/claude-provider.js')>();
  const getPtyProvider = () => {
    const pty = actual.getPtyProvider();
    Object.assign(pty, {
      isSessionGenerating: (key: string) => fx.ownTurn && key === '1',
      interruptOwnTurn: (key: string) => { if (!fx.ownTurn || key !== '1') return false; fx.onOwnStop?.(); return true; },
    });
    if (!fx.btw) return pty;
    return Object.assign(pty, {
      hasLiveSession: () => true,
      askBtw: async (_key: string, question: string) => {
        fx.btw!.asked.push(question);
        return { ok: true, answer: await fx.btw!.answer, complete: true };
      },
    });
  };
  return { ...actual, getPtyProvider };
});

// A real side call to Haiku for the topic, on every message.
vi.mock('../../src/claude/auto-topic-haiku.js', () => ({ summarizeTopicWithHaiku: async () => null, topicCallsInFlight: () => 0 }));

// Nothing here spawns a claude to call back, and a listener would outlive the test.
vi.mock('../../src/claude/ipc-server.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/claude/ipc-server.js')>();
  return { ...actual, startIpcServer: async () => ({ port: 45678 }) };
});

interface SendOptions { journal: Journal; abortController: AbortController; telegramCtx: Context }

export const CHAT = 1; // In the suite's ALLOWED_USER_IDS.
export const GROUP = -1009990001; // In the suite's ALLOWED_GROUP_IDS.
export const WAIT = { timeout: 5_000, interval: 20 };
export const HOME = process.env.TELECODER_TEST_HOME!;
export const INBOX = path.join(HOME, '.telecoder', 'inbox-123456789.json');
export const FORWARDED = { forward_origin: { type: 'hidden_user', date: 0, sender_user_name: 'Ada' } };
export const HOUR = 60 * 60_000;

export interface Running {
  bot: Bot;
  queue: typeof import('../../src/bot/middleware/queued-messages.js');
  turns: typeof import('../../src/startup/carry-on-turns.js');
  closing: typeof import('../../src/utils/closing.js');
  config: typeof import('../../src/config.js')['config'];
}

export let now: Running;
let nextUpdateId = 1;

/** Start a bot with nothing in memory. The last one, if any, is as good as dead: nothing gives it time to do anything. */
export async function start(): Promise<Running> {
  // Or that one would go on saying in the file that it's alive.
  (await import('../../src/bot/inbox.js')).forgetInbox();
  vi.resetModules();
  const { createBot } = await import('../../src/bot/bot.js');
  const queue = await import('../../src/bot/middleware/queued-messages.js');
  const turns = await import('../../src/startup/carry-on-turns.js');
  const closing = await import('../../src/utils/closing.js');
  const { config } = await import('../../src/config.js');
  const { sessionManager } = await import('../../src/claude/session-manager.js');
  const bot = await createBot();
  if (fx.openBranch) queue.setBranchOpener(fx.openBranch);
  config.FORWARD_COMMENT_WAIT_MS = fx.commentWaitMs;
  if (fx.batchMs) config.MESSAGE_BATCH_TIMEOUT_MS = fx.batchMs;
  if (fx.groq) config.GROQ_API_KEY = 'x';
  bot.botInfo = {
    id: 123456789,
    is_bot: true,
    first_name: 'probe',
    username: 'probe_bot',
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as never;
  const gen = fx.gen;
  bot.api.config.use(async (_prev, method, payload) => {
    if (gen !== fx.gen) await never();
    if (method === 'getMe') return { ok: true, result: bot.botInfo } as never;
    const { there, back, error } = fx.fate?.(method, payload as Record<string, unknown>) ?? { there: 0, back: 0 };
    if (there > 0) await pause(there);
    // Telegram has it from here, whatever becomes of the bot.
    const call: { method: string; payload: Record<string, unknown>; sentId?: number; error?: string } = { method, payload: payload as Record<string, unknown> };
    if (error) call.error = error;
    else if (/^send/.test(method)) call.sentId = fx.nextId++;
    fx.calls.push(call);
    fx.onCall?.(call);
    if (back > 0) await pause(back);
    if (gen !== fx.gen) await never();
    if (error) return { ok: false, error_code: 400, description: error } as never;
    if (call.sentId !== undefined) return { ok: true, result: { message_id: call.sentId, date: 0, chat: { id: CHAT, type: 'private' } } } as never;
    if (method === 'getFile') return { ok: true, result: { file_id: payload && (payload as { file_id: string }).file_id, file_unique_id: 'u', file_path: `files/${(payload as { file_id: string }).file_id}` } } as never;
    return { ok: true, result: true } as never;
  });
  for (const chat of [CHAT, GROUP, ...fx.threads.map((t) => `${CHAT}:${t}`)]) sessionManager.createSession(String(chat), HOME);
  if (fx.topics) Object.assign(bot.botInfo, { has_topics_enabled: true });
  if (fx.btw) sessionManager.setClaudeSessionId(String(CHAT), 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  now = { bot, queue, turns, closing, config };
  return now;
}

/**
 * The bot is gone, and another one is started: with `goneFor` set, that much
 * later. With `crashes`, it goes down again before it gets anywhere. The chats that
 * have heard that their turn was cut off.
 */
export async function restart({ goneFor = 0, crashes = false, between }: { goneFor?: number; crashes?: boolean; between?: () => Promise<void> } = {}): Promise<string[]> {
  if (goneFor > 0) {
    const file = JSON.parse(fs.readFileSync(INBOX, 'utf-8')) as { aliveAt: number };
    fs.writeFileSync(INBOX, JSON.stringify({ ...file, aliveAt: file.aliveAt - goneFor }));
  }
  fx.calls.length = 0;
  fx.prompts.length = 0;
  fx.ends.clear();
  const { bot, queue, turns, closing } = await start();
  if (crashes) closing.beginClosing();
  const notified = new Set<string>();
  // Where those end up is of no interest when it crashes, and they never get there.
  const carriedOn = turns.carryOnTurns(bot, notified);
  if (!crashes) await carriedOn;
  await between?.();
  await queue.resendWaiting();
  return [...notified];
}

function chatFor(chatId: number) {
  return chatId === GROUP
    ? { id: GROUP, type: 'supergroup', title: 'g' }
    : { id: chatId, type: 'private', first_name: 'u' };
}

/** The entities Telegram would attach: a command at the start, and a mention per @handle. */
function entitiesFor(text: string) {
  const command = text.match(/^\/\w+/);
  return [
    ...(command ? [{ type: 'bot_command', offset: 0, length: command[0].length }] : []),
    ...[...text.matchAll(/@\w+/g)].map((m) => ({ type: 'mention', offset: m.index, length: m[0].length })),
  ];
}

export function deliver(update: object): Promise<void> {
  return fx.als.run(fx.gen, () => now.bot.handleUpdate(update as never));
}

export function updateFor(text: string, chatId = CHAT, extra: Record<string, unknown> = {}) {
  return {
    update_id: nextUpdateId++,
    message: {
      message_id: fx.nextId++,
      date: Math.floor(Date.now() / 1000),
      chat: chatFor(chatId),
      from: { id: CHAT, is_bot: false, first_name: 'u' },
      text,
      entities: entitiesFor(text),
      ...extra,
    },
  };
}

export function send(text: string, chatId = CHAT, extra: Record<string, unknown> = {}): number {
  const update = updateFor(text, chatId, extra);
  deliver(update);
  return update.message.message_id;
}

export function edit(messageId: number, text: string): Promise<void> {
  return now.bot.handleUpdate({
    update_id: nextUpdateId++,
    edited_message: { ...updateFor(text).message, message_id: messageId, edit_date: Math.floor(Date.now() / 1000) },
  } as never);
}

export function tap(data: string, onMessage = 4000): Promise<void> {
  return now.bot.handleUpdate({
    update_id: nextUpdateId++,
    callback_query: {
      id: `cb${nextUpdateId}`,
      from: { id: CHAT, is_bot: false, first_name: 'u' },
      chat_instance: 'x',
      data,
      message: { message_id: onMessage, date: 0, chat: chatFor(CHAT), from: { id: 123456789, is_bot: true, first_name: 'probe' }, text: '⏳' },
    },
  } as never);
}

/** The id of a message sent after everything the bot has sent so far, as ids go in a real chat. */
export const later = () => ({ message_id: fx.nextId++ });

/** Holds the calls to Telegram that `which` is about, until the function it returns is called. */
export function hold(which: { method?: string; text?: RegExp }): () => void {
  let land!: () => void;
  fx.held = { ...which, until: new Promise<void>((resolve) => { land = resolve; }) };
  return land;
}

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const callsTo = (method: string) => fx.calls.filter((c) => c.method === method);
export const textsSent = () => callsTo('sendMessage').map((c) => String(c.payload.text));
export const repliesTo = (messageId: number) => callsTo('sendMessage').filter((c) =>
  (c.payload.reply_parameters as { message_id?: number } | undefined)?.message_id === messageId);
/** What the message with this id says now. */
export const shownIn = (id: number) => callsTo('editMessageText').filter((c) => c.payload.message_id === id).map((c) => String(c.payload.text)).at(-1);
export const promptsAre = (...prompts: string[]) => vi.waitFor(() => expect(fx.prompts).toEqual(prompts), WAIT);
/** Has Claude answer a prompt it has. */
export const answer = async (prompt: string) => {
  await vi.waitFor(() => expect(fx.ends.has(prompt)).toBe(true), WAIT);
  fx.ends.get(prompt)!.answer();
};
/** Resolves with the id of the notice saying the message is waiting. */
export const waitingNotice = (messageId: number) => vi.waitFor(() => {
  const ack = repliesTo(messageId).find((c) => String(c.payload.text).startsWith('⏳'));
  expect(ack?.sentId).toBeDefined();
  return ack!.sentId!;
}, WAIT);
/** What is on disk, as the texts of the messages in it. */
export const onDisk = () => (JSON.parse(fs.readFileSync(INBOX, 'utf-8')) as {
  items: { update: { message?: { text?: string }; callback_query?: { data: string } } }[];
}).items.map(({ update }) => update.message?.text ?? update.callback_query?.data);

/** A turn on 'first', and each of `texts` waiting behind it. */
export async function waitingBehindATurn(...texts: string[]): Promise<number[]> {
  send('first');
  await promptsAre('first');
  const ids = texts.map((text) => send(text));
  for (const id of ids) await waitingNotice(id);
  return ids;
}

/** Starts a bot with nothing on disk for every test in the file. */
export function useWholeBot(): void {
  beforeAll(() => {
    // createBot sets the command menu before there's a chance to stub the API.
    vi.spyOn(Api.prototype, 'setMyCommands').mockResolvedValue(true);
  });

  afterAll(() => {
    fs.rmSync(HOME, { recursive: true, force: true });
    delete process.env.TELECODER_TEST_HOME;
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    fs.rmSync(path.join(HOME, '.telecoder'), { recursive: true, force: true });
    fx.calls.length = 0;
    fx.prompts.length = 0;
    fx.ends.clear();
    fx.held = undefined;
    fx.btw = undefined;
    fx.openBranch = undefined;
    fx.secretAsked = false;
    fx.busy = undefined;
    fx.claudeGone = false;
    fx.slowToStop = false;
    fx.commentWaitMs = 0;
    fx.gen++;
    fx.onPrompt = fx.fate = fx.onCall = fx.onWrite = fx.stopDelay = undefined;
    fx.ownTurn = false;
    fx.threads = [];
    fx.topics = false;
    await fx.als.run(fx.gen, () => start());
  });
}
