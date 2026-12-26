/**
 * A question of claude's while the bot restarts. The Claude host is the real one,
 * in a process of its own, and so is the bot, with a stand-in for Telegram. The
 * test calls the bot's tools the way claude's MCP server does. A restart is
 * a bot with fresh modules, as a respawned worker has.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { startClaudeHost, type ClaudeHostProcess } from '../../src/host/host-process.js';

const fx = vi.hoisted(() => {
  const nodeFs = process.getBuiltinModule('fs');
  const nodeOs = process.getBuiltinModule('os');
  const nodePath = process.getBuiltinModule('path');
  process.env.TELECODER_TEST_HOME = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'telecoder-questions-'));
  process.env.TELECODER_PERMISSION_PROMPTS = '1';
  return {
    socket: '' as string,
    calls: [] as { method: string; payload: Record<string, unknown> }[],
    nextId: 5000,
  };
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
});

// What the launcher tells a worker: where the Claude host is.
vi.mock('worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('worker_threads')>();
  return { ...actual, default: actual, workerData: { get claudeHostSocket() { return fx.socket || undefined; } } };
});

vi.mock('../../src/claude/auto-topic-haiku.js', () => ({ summarizeTopicWithHaiku: async () => null, topicCallsInFlight: () => 0 }));

const CHAT = 1; // In the suite's ALLOWED_USER_IDS, and an admin.
const HOME = process.env.TELECODER_TEST_HOME!;
const REQUESTS = path.join(HOME, '.telecoder', 'requests-123456789.json');
const WAIT = { timeout: 8_000, interval: 20 };

type Bot = Awaited<ReturnType<typeof start>>;
let host: ClaudeHostProcess;
let socketDir: string;
let now: Bot | undefined;
let nextUpdateId = 1;

/** Start a bot. `knows` says whether it goes on with the claude that ran before. */
async function start({ knows = true } = {}) {
  vi.resetModules();
  const { createBot } = await import('../../src/bot/bot.js');
  const backend = await import('../../src/claude/pty-backend.js');
  const ipc = await import('../../src/claude/ipc-server.js');
  const { sessionManager } = await import('../../src/claude/session-manager.js');
  const { buildSyntheticCtx } = await import('../../src/claude/synthetic-ctx.js');
  const { settleOpenQuestions } = await import('../../src/startup/open-questions.js');
  const { beginClosing } = await import('../../src/utils/closing.js');
  const { whenStepsDone } = await import('../../src/claude/journal.js');
  const { waitingOn } = await import('../../src/claude/waiting-on-user.js');
  const bot = await createBot({ id: 123456789, is_bot: true, first_name: 'probe', username: 'probe_bot' } as never);
  let dead = false;
  bot.api.config.use(async (_prev, method, payload) => {
    if (dead) await new Promise<never>(() => {});
    fx.calls.push({ method, payload: payload as Record<string, unknown> });
    const message_id = method.startsWith('send') ? fx.nextId++ : 0;
    const poll = method === 'sendPoll' ? { poll: { id: `poll-${message_id}` } } : {};
    return { ok: true, result: { message_id, date: 0, chat: { id: CHAT, type: 'private' }, ...poll } } as never;
  });
  sessionManager.createSession(String(CHAT), HOME);
  if (knows) ipc.registerSessionChat('s1', String(CHAT), buildSyntheticCtx({ api: bot.api, sessionKey: String(CHAT), syntheticText: '' }));
  backend.takeRequests();
  await settleOpenQuestions(bot.api);
  return {
    bot,
    address: { port: ipc.getIpcPort(), token: ipc.getIpcToken() },
    waiting: () => waitingOn(String(CHAT)),
    /** Stop the way a bot does that is told to. */
    async stop() {
      beginClosing();
      await whenStepsDone(3_000);
      await backend.leaveClaudeHost();
      dead = true;
    },
    /** Stop halfway through whatever it is doing. */
    async crash() {
      dead = true;
      await backend.leaveClaudeHost();
    },
  };
}

async function restart(options?: Parameters<typeof start>[0]): Promise<void> {
  await now!.stop();
  fx.calls.length = 0;
  now = await start(options);
}

/** Claude calls a tool. It can give up on it. */
function claudeCalls(route: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const { port, token } = now!.address;
  const giveUp = new AbortController();
  const answer = fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: { 'X-TeleCoder-Token': token, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ session_id: 's1', ...body }),
    signal: giveUp.signal,
  }).then((res) => res.json() as Promise<Record<string, unknown>>);
  answer.catch(() => {});
  return { answer, giveUp: () => giveUp.abort() };
}

const callsTo = (method: string) => fx.calls.filter((c) => c.method === method);
const lastText = () => String(fx.calls.filter((c) => c.payload.text !== undefined).at(-1)?.payload.text);
const stored = () => (JSON.parse(fs.readFileSync(REQUESTS, 'utf-8')) as { requests: object }).requests;

/** What the buttons of the message sent last say, and what they send. */
function buttons(method = 'sendMessage'): Record<string, string> {
  const markup = callsTo(method).at(-1)!.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] };
  return Object.fromEntries(markup.inline_keyboard.flat().map((b) => [b.text, b.callback_data]));
}

const posted = (method = 'sendMessage') => vi.waitFor(() => expect(callsTo(method)).toHaveLength(1), WAIT);

const chat = { id: CHAT, type: 'private', first_name: 'u' };
const from = { id: CHAT, is_bot: false, first_name: 'u' };

function tap(data: string, text = '❓'): Promise<void> {
  return now!.bot.handleUpdate({
    update_id: nextUpdateId++,
    callback_query: {
      id: `cb${nextUpdateId}`, from, chat_instance: 'x', data,
      message: { message_id: 5000, date: 0, chat, from: { id: 123456789, is_bot: true, first_name: 'probe' }, text },
    },
  } as never);
}

function send(text: string, sentAgoMs = 0): Promise<void> {
  const message_id = nextUpdateId + 1000;
  const date = Math.floor((Date.now() - sentAgoMs) / 1000);
  return now!.bot.handleUpdate({ update_id: nextUpdateId++, message: { message_id, date, chat, from, text } } as never);
}

beforeEach(() => {
  socketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-host-'));
  host = startClaudeHost(path.resolve('src/host/claude-host.ts'), socketDir);
  fx.socket = host.socketPath;
  fx.calls.length = 0;
  fx.nextId = 5000;
  fs.rmSync(REQUESTS, { force: true });
});

afterEach(async () => {
  await now?.crash();
  now = undefined;
  await host.stop();
  fs.rmSync(socketDir, { recursive: true, force: true });
});

const QUESTION = { question: 'Which cache?', options: [{ label: 'Redis' }, { label: 'In memory' }] };

describe('a question that is open when the bot restarts', { timeout: 30_000 }, () => {
  it('stays the same question, and its buttons go on working', async () => {
    now = await start();
    const { answer } = claudeCalls('/mcp/ask_user', QUESTION);
    await posted();
    const { since } = now.waiting()!;
    const inMemory = Object.values(buttons())[1]!;

    await restart();
    expect(callsTo('sendMessage')).toEqual([]);
    expect(now.waiting()?.kind).toBe('question');
    // Since it was asked, not since the restart. The two clocks are read a moment apart.
    expect(Math.abs(now.waiting()!.since - since)).toBeLessThan(50);

    await tap(inMemory);
    expect(await answer).toEqual({ success: true, message: 'User selected: In memory' });
    await vi.waitFor(() => expect(stored()).toEqual({}), WAIT);
  });

  it('takes an answer typed while the bot was away', async () => {
    now = await start();
    const { answer } = claudeCalls('/mcp/ask_user', QUESTION);
    await posted();
    await restart();
    await send('neither', 5_000);
    expect(await answer).toEqual({ success: true, message: 'User answered in their own words: neither' });
    expect(lastText()).toMatch(/✅ Answered: ✏️ neither$/);
  });

  it('is not asked again by a bot that crashed, however often', async () => {
    now = await start();
    const { answer } = claudeCalls('/mcp/ask_user', QUESTION);
    await posted();
    const data = Object.values(buttons())[0]!;
    for (let i = 0; i < 2; i++) {
      await now.crash();
      fx.calls.length = 0;
      now = await start();
    }
    expect(callsTo('sendMessage')).toEqual([]);
    await tap(data);
    expect(await answer).toEqual({ success: true, message: 'User selected: Redis' });
  });

  it('is closed when claude gave up on it while the bot was away', async () => {
    now = await start();
    const { answer, giveUp } = claudeCalls('/mcp/ask_user', QUESTION);
    await posted();
    await now.stop();
    giveUp();
    await answer.catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    fx.calls.length = 0;
    now = await start();
    await vi.waitFor(() => expect(lastText()).toMatch(/^❓ Which cache\?[^]*🚫 Claude stopped waiting for an answer\.$/), WAIT);
    expect(now.waiting()).toBeUndefined();
    expect(stored()).toEqual({});
  });

  it("is closed when the bot doesn't go on with the claude that asked", async () => {
    now = await start();
    const { answer } = claudeCalls('/mcp/ask_user', QUESTION);
    await posted();
    await restart({ knows: false });
    expect(await answer).toMatchObject({ success: false });
    await vi.waitFor(() => expect(lastText()).toContain('🚫 Claude stopped waiting for an answer.'), WAIT);
    expect(stored()).toEqual({});
  });

  it('is closed after a restart that ended every claude', async () => {
    now = await start();
    claudeCalls('/mcp/ask_user', QUESTION);
    await posted();
    await now.stop();
    fx.calls.length = 0;
    fx.socket = '';
    now = await start();
    await vi.waitFor(() => expect(lastText()).toContain('🚫 Claude stopped waiting for an answer.'), WAIT);
  });
});

describe('a form', { timeout: 30_000 }, () => {
  it('keeps the answers it had', async () => {
    now = await start();
    const { answer } = claudeCalls('/mcp/ask_user', {
      questions: [
        { question: 'Which cache?', options: [{ label: 'Redis' }, { label: 'In memory' }] },
        { question: 'Which port?', options: [{ label: '80' }, { label: '8080' }] },
      ],
    });
    await posted();
    const id = Object.values(buttons())[0]!.split(':')[1];
    await tap(`qf:${id}:o:0:1`);

    await restart();
    expect(callsTo('sendMessage')).toEqual([]);
    await tap(`qf:${id}:o:1:0`);
    await tap(`qf:${id}:s`);
    expect(await answer).toEqual({ success: true, message: 'User answered:\n1. Which cache? → In memory\n2. Which port? → 80' });
  });
});

describe('a poll', { timeout: 30_000 }, () => {
  it('still counts a vote after a restart', async () => {
    now = await start();
    const { answer } = claudeCalls('/mcp/poll_user', { question: 'Lunch?', options: ['Soup', 'Bread'] });
    await posted('sendPoll');
    await restart();
    expect(callsTo('sendPoll')).toEqual([]);
    await now.bot.handleUpdate({ update_id: nextUpdateId++, poll_answer: { poll_id: 'poll-5000', user: from, option_ids: [1] } } as never);
    expect(await answer).toEqual({ success: true, message: 'User selected: Bread' });
  });
});

describe('a permission prompt', { timeout: 30_000 }, () => {
  it('still lets the command run, or not, after a restart', async () => {
    now = await start();
    const { answer } = claudeCalls('/hook/preToolUse', { tool_name: 'Bash', tool_input: { command: 'sudo reboot' } });
    await posted();
    const allow = buttons()['✅ Allow once']!;
    await restart();
    expect(callsTo('sendMessage')).toEqual([]);
    expect(now.waiting()?.kind).toBe('permission');
    await tap(allow);
    expect(await answer).toBe('__TELECODER_ALLOW__');
  });

  it('is closed when claude is stopped while it is open', async () => {
    now = await start();
    const { giveUp } = claudeCalls('/hook/preToolUse', { tool_name: 'Bash', tool_input: { command: 'sudo reboot' } });
    await posted();
    giveUp();
    await vi.waitFor(() => expect(lastText()).toContain('🚫 Claude stopped waiting for an answer.'), WAIT);
  });
});

describe('a request for a secret', { timeout: 30_000 }, () => {
  const SECRET = 'sk-test-0f9e8d7c6b5a';
  const request = (command: string) => ({ name: 'API_KEY', purpose: 'For the test.', command, cwd: HOME });
  const onDisk = () => fs.readdirSync(path.join(HOME, '.telecoder')).map((f) => fs.readFileSync(path.join(HOME, '.telecoder', f), 'utf-8')).join('\n');

  it('takes a secret sent while the bot was away, and keeps it off the disk', async () => {
    now = await start();
    const { answer } = claudeCalls('/mcp/request_secret', request('sleep 0.3; cat > got; echo ok'));
    await posted();
    await restart();
    await send(SECRET, 5_000);
    expect(callsTo('deleteMessage')).toHaveLength(1);
    await vi.waitFor(() => expect(lastText()).toContain('Running the command'), WAIT);
    expect(onDisk()).toContain('API_KEY');
    expect(onDisk()).not.toContain(SECRET);
    expect(await answer).toMatchObject({ success: true, message: expect.stringContaining('exit 0') });
    expect(fs.readFileSync(path.join(HOME, 'got'), 'utf-8')).toBe(`${SECRET}\n`);
  });

  it('asks again for one that came in just as the bot went down', async () => {
    now = await start();
    const { answer } = claudeCalls('/mcp/request_secret', request('cat > got2'));
    await posted();
    const { beginClosing } = await import('../../src/utils/closing.js');
    beginClosing();
    await send(SECRET);
    await restart();
    expect(onDisk()).not.toContain(SECRET);
    await vi.waitFor(() => expect(lastText()).toContain('⚠️ I restarted just as your message came in, so I lost it. Please send it again.'), WAIT);
    await send(SECRET);
    expect(await answer).toMatchObject({ success: true });
  });

  it("says it can't tell how a command ended that the bot went down under", async () => {
    now = await start();
    const { answer } = claudeCalls('/mcp/request_secret', request('sleep 20'));
    await posted();
    await send(SECRET);
    await vi.waitFor(() => expect(fs.readFileSync(REQUESTS, 'utf-8')).toContain('"running"'), WAIT);
    await now.crash();
    now = await start();
    expect(await answer).toMatchObject({ success: false, message: expect.stringContaining('Whether it finished is unknown') });
    expect(lastText()).toContain("⚠️ I restarted while the command ran, so I can't tell whether it finished.");
  });

  it('keeps what was sent at one nobody waits on any more out of the conversation', async () => {
    now = await start();
    const { answer, giveUp } = claudeCalls('/mcp/request_secret', request('cat'));
    await posted();
    await now.stop();
    giveUp();
    await answer.catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    fx.calls.length = 0;
    now = await start();
    await send(SECRET, 5_000);
    expect(callsTo('deleteMessage')).toHaveLength(1);
    expect(lastText()).toMatch(/^🔐 I took what you sent while I was restarting out of the chat .* it could be API_KEY\./);
    expect(onDisk()).not.toContain(SECRET);
  });
});

describe('a tool that does something in the chat', { timeout: 30_000 }, () => {
  it("doesn't do it twice when the bot went down before it could say so", async () => {
    now = await start();
    fs.writeFileSync(path.join(HOME, 'report.txt'), 'x');
    const ipc = await import('../../src/claude/ipc-server.js');
    const { journalOf } = await import('../../src/claude/open-requests.js');
    const call = () => ipc.handleIpcRequest('/mcp/send_file', {}, JSON.stringify({ session_id: 's1', file_path: path.join(HOME, 'report.txt') }),
      new AbortController().signal, journalOf('r1', '/mcp/send_file'));
    const first = await call();
    expect(first.body).toMatchObject({ success: true });
    expect(await call()).toEqual(first);
    expect(callsTo('sendDocument')).toHaveLength(1);
  });
});
