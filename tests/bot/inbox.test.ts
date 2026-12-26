/**
 * What the bot was still waiting to deal with when it went down, and what the
 * next one makes of it.
 *
 * A restart here is a real one as far as the code can tell: the modules are
 * loaded again, so all that's left of the last bot is what it had on disk. The
 * bot is the one createBot assembles, with real auth, collectors, sequentialize
 * and handlers. Only Telegram and the provider are stood in for.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { Api, type Bot } from 'grammy';

const fx = vi.hoisted(() => {
  // Before any import: the state directories are resolved as modules load.
  const nodeFs = process.getBuiltinModule('fs');
  const nodeOs = process.getBuiltinModule('os');
  const nodePath = process.getBuiltinModule('path');
  process.env.TELECODER_TEST_HOME = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'telecoder-inbox-'));
  return {
    calls: [] as { method: string; payload: Record<string, unknown>; sentId?: number }[],
    /** What reached the provider, which is to say Claude. */
    prompts: [] as string[],
    finish: new Map<string, () => void>(),
    nextId: 5000,
    /** Whether Claude is waiting for the user to send a secret. */
    secretAsked: false,
    /** Messages that don't land until `until` resolves. */
    held: undefined as { text: RegExp; until: Promise<void> } | undefined,
  };
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
});

vi.mock('../../src/providers/provider-router.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/providers/provider-router.js')>();
  return {
    ...actual,
    sendToAgent: (_key: string, message: string, options?: { abortController?: AbortController }) =>
      new Promise((resolve) => {
        fx.prompts.push(message);
        fx.finish.set(message, () => resolve({ text: `answer to ${message}`, toolsUsed: [] }));
        options?.abortController?.signal.addEventListener('abort', () => {
          resolve({ text: '🛑 Cancelled.', toolsUsed: [] });
        });
      }),
  };
});

// A real side call to Haiku for the topic, on every message.
vi.mock('../../src/claude/auto-topic-haiku.js', () => ({ summarizeTopicWithHaiku: async () => null, topicCallsInFlight: () => 0 }));

// Nothing here spawns a claude to call back, and a listener would outlive the test.
vi.mock('../../src/claude/ipc-server.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/claude/ipc-server.js')>();
  return { ...actual, startIpcServer: async () => ({ port: 45678 }) };
});

vi.mock('../../src/claude/secret-request.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/claude/secret-request.js')>();
  return { ...actual, mayBeSecret: (key: string, message: { date: number }) => fx.secretAsked || actual.mayBeSecret(key, message) };
});

const CHAT = 1; // In the suite's ALLOWED_USER_IDS.
const GROUP = -1009990001; // In the suite's ALLOWED_GROUP_IDS.
const WAIT = { timeout: 5_000, interval: 20 };
const HOME = process.env.TELECODER_TEST_HOME!;
const INBOX = path.join(HOME, '.telecoder', 'inbox-123456789.json');
const FORWARDED = { forward_origin: { type: 'hidden_user', date: 0, sender_user_name: 'Ada' } };
const LEFT_OVER = '🔔 This was waiting for Claude when I went down';

interface Running {
  bot: Bot;
  queue: typeof import('../../src/bot/middleware/queued-messages.js');
  closing: typeof import('../../src/utils/closing.js');
  config: typeof import('../../src/config.js')['config'];
}

let now: Running;
let nextUpdateId = 1;
let nextMessageId = 100;
/** How long a plain message waits for forwards behind it. */
let commentWaitMs = 0;

/** Start a bot with nothing in memory. The last one, if any, is as good as dead: nothing gives it time to do anything. */
async function start(): Promise<Running> {
  vi.resetModules();
  const { createBot } = await import('../../src/bot/bot.js');
  const queue = await import('../../src/bot/middleware/queued-messages.js');
  const closing = await import('../../src/utils/closing.js');
  const { config } = await import('../../src/config.js');
  const { sessionManager } = await import('../../src/claude/session-manager.js');
  const bot = await createBot();
  config.FORWARD_COMMENT_WAIT_MS = commentWaitMs;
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
  bot.api.config.use(async (_prev, method, payload) => {
    // A dead process sends nothing.
    if (now.bot !== bot) await new Promise<never>(() => {});
    const call: (typeof fx.calls)[number] = { method, payload: payload as Record<string, unknown> };
    fx.calls.push(call);
    if (method === 'sendMessage') {
      if (fx.held?.text.test(String(call.payload.text))) await fx.held.until;
      call.sentId = fx.nextId++;
      return { ok: true, result: { message_id: call.sentId, date: 0, chat: { id: CHAT, type: 'private' } } } as never;
    }
    return { ok: true, result: true } as never;
  });
  for (const chat of [CHAT, GROUP]) sessionManager.createSession(String(chat), HOME);
  now = { bot, queue, closing, config };
  return now;
}

/**
 * The bot is gone, and another one is started: with `goneFor` set, that much
 * later. With `crashes`, it goes down again before a turn has started.
 */
async function restart({ goneFor = 0, crashes = false }: { goneFor?: number; crashes?: boolean } = {}): Promise<void> {
  if (goneFor > 0) {
    const file = JSON.parse(fs.readFileSync(INBOX, 'utf-8')) as { aliveAt: number };
    fs.writeFileSync(INBOX, JSON.stringify({ ...file, aliveAt: file.aliveAt - goneFor }));
  }
  fx.calls.length = 0;
  fx.prompts.length = 0;
  fx.finish.clear();
  const { queue, closing } = await start();
  if (crashes) closing.beginClosing();
  await queue.resendWaiting();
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

function deliver(update: object): void {
  void now.bot.handleUpdate(update as never);
}

function updateFor(text: string, chatId = CHAT, extra: Record<string, unknown> = {}) {
  return {
    update_id: nextUpdateId++,
    message: {
      message_id: nextMessageId++,
      date: Math.floor(Date.now() / 1000),
      chat: chatFor(chatId),
      from: { id: CHAT, is_bot: false, first_name: 'u' },
      text,
      entities: entitiesFor(text),
      ...extra,
    },
  };
}

function send(text: string, chatId = CHAT, extra: Record<string, unknown> = {}): number {
  const update = updateFor(text, chatId, extra);
  deliver(update);
  return update.message.message_id;
}

function edit(messageId: number, text: string): Promise<void> {
  return now.bot.handleUpdate({
    update_id: nextUpdateId++,
    edited_message: { ...updateFor(text).message, message_id: messageId, edit_date: Math.floor(Date.now() / 1000) },
  } as never);
}

function tap(data: string, onMessage = 4000): Promise<void> {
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

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const callsTo = (method: string) => fx.calls.filter((c) => c.method === method);
const textsSent = () => callsTo('sendMessage').map((c) => String(c.payload.text));
const repliesTo = (messageId: number) => callsTo('sendMessage').filter((c) =>
  (c.payload.reply_parameters as { message_id?: number } | undefined)?.message_id === messageId);
const promptsAre = (...prompts: string[]) => vi.waitFor(() => expect(fx.prompts).toEqual(prompts), WAIT);
/** Resolves with the id of the notice saying the message is waiting. */
const waitingNotice = (messageId: number) => vi.waitFor(() => {
  const ack = repliesTo(messageId).find((c) => String(c.payload.text).startsWith('⏳'));
  expect(ack?.sentId).toBeDefined();
  return ack!.sentId!;
}, WAIT);
/** What is on disk, as the texts of the messages in it. */
const onDisk = () => (JSON.parse(fs.readFileSync(INBOX, 'utf-8')) as {
  items: { update: { message?: { text?: string }; callback_query?: { data: string } } }[];
}).items.map(({ update }) => update.message?.text ?? update.callback_query?.data);

/** A turn on 'first', and each of `texts` waiting behind it. */
async function waitingBehindATurn(...texts: string[]): Promise<number[]> {
  send('first');
  await promptsAre('first');
  const ids = texts.map((text) => send(text));
  for (const id of ids) await waitingNotice(id);
  return ids;
}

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
  fx.finish.clear();
  fx.held = undefined;
  fx.secretAsked = false;
  commentWaitMs = 0;
  await start();
});

describe('a message waiting behind a turn when the bot goes down', () => {
  it('goes to Claude once the bot is back, and the notice over it comes down', async () => {
    const [second] = await waitingBehindATurn('second');
    const notice = await waitingNotice(second!);

    await restart();

    await promptsAre('second');
    await vi.waitFor(() => expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toContain(notice), WAIT);
    // It isn't told a second time that it's waiting.
    expect(repliesTo(second!).filter((c) => String(c.payload.text).startsWith('⏳'))).toEqual([]);
  });

  it('keeps its place in line, and new messages go behind it', async () => {
    await waitingBehindATurn('second', 'third');

    await restart();
    send('new');

    await promptsAre('second');
    fx.finish.get('second')!();
    await promptsAre('second', 'third');
    fx.finish.get('third')!();
    await promptsAre('second', 'third', 'new');
  });

  it('is not sent again by the restart after that', async () => {
    await waitingBehindATurn('second');
    await restart();
    await promptsAre('second');

    await restart();
    await pause(700);

    expect(fx.prompts).toEqual([]);
  });

  it('goes as it was edited', async () => {
    const [second] = await waitingBehindATurn('second');
    await edit(second!, 'second, fixed');

    await restart();

    await promptsAre('second, fixed');
  });

  it.each([
    ['taken back', (id: number) => tap(`queued:${id}`)],
    ['set aside', (id: number) => tap(`queued:park:${id}`)],
  ])('stays %s', async (_what, settleIt) => {
    const [second] = await waitingBehindATurn('second');
    await settleIt(second!);

    await restart();
    await pause(700);

    expect(fx.prompts).toEqual([]);
  });

  it('is gone when Claude was given it during the turn', async () => {
    await waitingBehindATurn('second');
    const { midTurnHookAnswer } = await import('../../src/claude/mid-turn-messages.js');
    expect(JSON.stringify(midTurnHookAnswer(String(CHAT), CHAT, {}))).toContain('second');

    await restart();
    await pause(700);

    expect(fx.prompts).toEqual([]);
  });

  it('gets past the group gate again, which took its mention out the first time', async () => {
    send('@probe_bot first', GROUP);
    await promptsAre('first');
    await waitingNotice(send('@probe_bot second', GROUP));

    await restart();

    await promptsAre('second');
  });

  it('is still followed by what was to follow it', async () => {
    send('first');
    await promptsAre('first');
    send('/refocus the task');
    await vi.waitFor(() => expect(textsSent().filter((t) => t.startsWith('⏳'))).toHaveLength(1), WAIT);

    await restart();

    await vi.waitFor(() => expect(fx.prompts).toEqual([expect.stringMatching(/^\/compact .*The task: the task$/)]), WAIT);
    fx.finish.get(fx.prompts[0]!)!();
    await vi.waitFor(() => expect(fx.prompts[1]).toBe('the task'), WAIT);
  });
});

describe('a bot that stops on request', () => {
  it("doesn't let what is waiting through when the turn in front of it ends", async () => {
    await waitingBehindATurn('second');

    now.closing.beginClosing();
    await now.queue.leaveWaiting();
    fx.finish.get('first')!();
    await pause(700);
    expect(fx.prompts).toEqual(['first']);

    await restart();
    await promptsAre('second');
  });

  it('knows the notice that was on its way, so the next bot can take it down', async () => {
    send('first');
    await promptsAre('first');
    let landed!: () => void;
    fx.held = { text: /^⏳/, until: new Promise((resolve) => { landed = resolve; }) };
    const second = send('second');
    await vi.waitFor(() => expect(repliesTo(second)).toHaveLength(1), WAIT);

    const left = now.queue.leaveWaiting();
    setTimeout(landed, 50);
    await left;
    const notice = repliesTo(second)[0]!.sentId;
    await restart();

    await promptsAre('second');
    await vi.waitFor(() => expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toContain(notice), WAIT);
  });
});

describe('messages still being gathered when the bot goes down', () => {
  it('are gathered by the next one', async () => {
    now.config.FORWARD_COMMENT_WAIT_MS = 10_000;
    commentWaitMs = 200;
    send('which of these is right?');
    send('it is 4', CHAT, FORWARDED);
    send('it is 5', CHAT, FORWARDED);
    await vi.waitFor(() => expect(onDisk()).toEqual(['which of these is right?', 'it is 4', 'it is 5']), WAIT);

    await restart();

    await vi.waitFor(() => expect(fx.prompts).toHaveLength(1), WAIT);
    expect(fx.prompts[0]).toMatch(/^User sent 3 messages together, 2 of them forwarded\./);
    expect(onDisk()).toHaveLength(1);
  });

  it('go as they were once in line, and are not gathered with each other', async () => {
    now.config.FORWARD_COMMENT_WAIT_MS = 100;
    commentWaitMs = 100;
    send('first');
    await promptsAre('first');
    const comment = send('these two');
    send('it is 4', CHAT, FORWARDED);
    await waitingNotice(comment);
    const other = send('it is 5', CHAT, FORWARDED);
    await waitingNotice(other);
    expect(onDisk()).toHaveLength(3); // The turn's, and the two waiting.

    await restart();

    await vi.waitFor(() => expect(fx.prompts).toHaveLength(1), WAIT);
    expect(fx.prompts[0]).toMatch(/^User sent 2 messages together, 1 of them forwarded\./);
    fx.finish.get(fx.prompts[0]!)!();
    await vi.waitFor(() => expect(fx.prompts).toHaveLength(2), WAIT);
    expect(fx.prompts[1]).toContain('it is 5');
    expect(fx.prompts[1]).not.toContain('it is 4');
  });
});

describe('a message sent while a secret is asked for', () => {
  it('is never written down', async () => {
    fx.secretAsked = true;
    send('hunter2');
    await promptsAre('hunter2');

    expect(fs.readFileSync(INBOX, 'utf-8')).not.toContain('hunter2');
  });
});

describe('an update Telegram hands over twice', () => {
  it('is dealt with once, by the same bot or the next', async () => {
    const update = updateFor('only once');
    deliver(structuredClone(update));
    await promptsAre('only once');
    deliver(structuredClone(update));
    fx.finish.get('only once')!();
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);

    // The bot went down before it could confirm it.
    await restart();
    deliver(structuredClone(update));
    await pause(300);

    expect(fx.prompts).toEqual([]);
  });
});

describe('a bot command', () => {
  it('that was waiting its turn runs once the bot is back', async () => {
    await waitingBehindATurn('/effort');

    await restart();

    await vi.waitFor(() => expect(textsSent().some((t) => /effort/i.test(t))).toBe(true), WAIT);
  });

  it("isn't run again when the bot went down during it, as /botrebuild has it do", async () => {
    const welcome = /^👋/;
    fx.held = { text: welcome, until: new Promise(() => {}) };
    send('/start');
    await vi.waitFor(() => expect(textsSent().some((t) => welcome.test(t))).toBe(true), WAIT);
    expect(onDisk()).toEqual([]);

    await restart();
    await pause(300);

    expect(textsSent()).toEqual([]);
  });

  it('that only carries a prompt goes again, or the prompt would be lost', async () => {
    const notice = /^🎯/;
    fx.held = { text: notice, until: new Promise(() => {}) };
    send('/refocus the task');
    await vi.waitFor(() => expect(textsSent().some((t) => notice.test(t))).toBe(true), WAIT);

    fx.held = undefined;
    await restart();

    await vi.waitFor(() => expect(fx.prompts[0]).toMatch(/^\/compact /), WAIT);
  });
});

describe('a button tapped during a turn', () => {
  it('does what it says once the bot is back', async () => {
    await waitingBehindATurn();
    void tap('effort:low');
    await vi.waitFor(() => expect(onDisk()).toContain('effort:low'), WAIT);

    await restart();

    await vi.waitFor(() => expect(callsTo('editMessageText').some((c) => /low/i.test(String(c.payload.text)))).toBe(true), WAIT);
    expect(onDisk()).toEqual([]);
  });
});

describe('a message that waited out more than a restart', () => {
  const HOUR = 60 * 60_000;

  it('is asked about when the bot was gone for long, and goes on Send', async () => {
    const [second] = await waitingBehindATurn('second');
    const notice = await waitingNotice(second!);

    await restart({ goneFor: 2 * HOUR });
    now.queue.armReminders();

    await vi.waitFor(() => expect(repliesTo(second!).map((c) => String(c.payload.text)))
      .toEqual([expect.stringContaining(LEFT_OVER)]), WAIT);
    expect(fx.prompts).toEqual([]);
    expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toContain(notice);

    await tap(`queued:send:${second}`);
    await promptsAre('second');
  });

  it('is asked about when one bot after the other crashed with it on hand', async () => {
    const [second] = await waitingBehindATurn('second');
    for (let i = 0; i < 3; i++) await restart({ crashes: true });

    await restart();
    now.queue.armReminders();

    await vi.waitFor(() => expect(repliesTo(second!).map((c) => String(c.payload.text)))
      .toEqual([expect.stringContaining('crashed a few times')]), WAIT);
    expect(fx.prompts).toEqual([]);
  });
});
