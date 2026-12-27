/**
 * The monitor relay over a restart of the bot, with the claude still running:
 * the next bot knows the tasks and the card, and reads on in the log from where
 * the last one stopped.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as realOs from 'os';
import type { Bot } from 'grammy';
import type { KeptRelay } from '../../src/claude/monitor-relay.js';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
});

// What it says is its own business.
vi.mock('../../src/bot/handlers/message/turn-notify.js', () => ({
  closeSelfStartedTurn: async (ctx: { api: { sendMessage: (chat: number, text: string) => Promise<unknown> } }) => {
    await ctx.api.sendMessage(12345, STATUS_LINE);
  },
}));

const STATUS_LINE = '(status line)';
const CWD = '/home/someone/dev/telecoder';
const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const KEY = '12345';
let home: string;
let log: string;

/** The relay as a bot that has just started has it: nothing in memory. */
async function freshBot() {
  vi.resetModules();
  const relay = await import('../../src/claude/monitor-relay.js');
  const { taskTracker } = await import('../../src/telegram/task-tracker.js');
  const wakeups = await import('../../src/claude/session-wakeups.js');
  return { ...relay, ...wakeups, taskTracker };
}

function finished(toolUseId: string): string {
  const text = `<task-notification><task-id>t</task-id><tool-use-id>${toolUseId}</tool-use-id><status>completed</status><summary>ok</summary></task-notification>`;
  return `${JSON.stringify({ type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: text } })}\n`;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(realOs.tmpdir(), 'keep-relay-'));
  process.env.TELECODER_TEST_HOME = home;
  log = path.join(home, '.claude', 'projects', CWD.replace(/\//g, '-'), `${SESSION_ID}.jsonl`);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, '');
});

afterEach(() => {
  delete process.env.TELECODER_TEST_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

it('retires a task that finished while no bot was there, and keeps the one still running', async () => {
  const before = await freshBot();
  before.onAsyncToolArmed('bash_background', KEY, CWD, SESSION_ID, 'build', 'toolu_1', 1_000, 'npm run build');
  before.onAsyncToolArmed('monitor', KEY, CWD, SESSION_ID, 'watch', 'toolu_2');
  before.markTurnEnd(KEY);
  before.suspendRelays();
  // As the host has it: through JSON.
  const kept = JSON.parse(JSON.stringify(before.keepRelay(KEY)));
  fs.appendFileSync(log, finished('toolu_1'));

  const after = await freshBot();
  after.restoreRelay(KEY, kept, false);
  expect(after.taskTracker.getTasks(KEY).map((t) => t.description)).toEqual(['watch']);
  expect(after.hasSelfStartedTurn(KEY)).toBe(true); // claude is answering the notice
  expect(JSON.parse(JSON.stringify(after.keepRelay(KEY)))?.card.running.map(([id]: [string]) => id)).toEqual(['toolu_2']);
  after.teardown(KEY);
  before.teardown(KEY);
});

it('reads nothing twice', async () => {
  const before = await freshBot();
  before.onAsyncToolArmed('bash_background', KEY, CWD, SESSION_ID, 'build', 'toolu_1');
  fs.appendFileSync(log, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'already sent' }] } })}\n`);
  before.markTurnEnd(KEY);
  before.suspendRelays();
  const kept = JSON.parse(JSON.stringify(before.keepRelay(KEY)));

  const after = await freshBot();
  after.restoreRelay(KEY, kept, false);
  expect(after.keepRelay(KEY)).toEqual(kept);
  expect(after.hasSelfStartedTurn(KEY)).toBe(false);
  after.teardown(KEY);
  before.teardown(KEY);
});

describe("in the middle of a turn of the chat's", () => {
  const line = (rec: object) => `${JSON.stringify(rec)}\n`;
  const said = (role: 'user' | 'assistant', text: string) => line({ type: role, message: { role, content: [{ type: 'text', text }] } });
  const closed = line({ type: 'system', subtype: 'turn_duration' });

  /** The bot went down with a turn of its own under way, and claude finished it, and then one of its own. */
  async function cutOff() {
    const before = await freshBot();
    before.onAsyncToolArmed('bash_background', KEY, CWD, SESSION_ID, 'build', 'toolu_1');
    fs.appendFileSync(log, said('assistant', 'Looking.'));
    before.markTurnSent(KEY);
    fs.appendFileSync(log, said('user', 'Go on'));
    before.suspendRelays();
    const kept = JSON.parse(JSON.stringify(before.keepRelay(KEY)));
    before.teardown(KEY);
    fs.appendFileSync(log, said('assistant', 'Done.') + closed + finished('toolu_1') + said('assistant', 'The build passed.'));
    return kept;
  }

  it("leaves the rest of it to the turn, and then goes on with claude's own", async () => {
    const kept = await cutOff();
    const after = await freshBot();
    after.restoreRelay(KEY, kept, true);
    expect(after.hasSelfStartedTurn(KEY)).toBe(false);
    expect(after.taskTracker.getTasks(KEY)).toHaveLength(1); // read once the turn is out
    after.markTurnStart(KEY); // the turn, run again from the top
    after.markTurnOver(KEY);
    after.markTurnEnd(KEY);
    expect(after.hasSelfStartedTurn(KEY)).toBe(true);
    expect(after.taskTracker.getTasks(KEY)).toHaveLength(0);
    expect(after.keepRelay(KEY)?.reply).toEqual(['The build passed.']);
    after.teardown(KEY);
  });

  it("takes it for claude's own when nobody goes on with it", async () => {
    const kept = await cutOff();
    const after = await freshBot();
    after.restoreRelay(KEY, kept, false);
    expect(after.hasSelfStartedTurn(KEY)).toBe(true);
    expect(after.keepRelay(KEY)?.reply).toEqual(['The build passed.']); // "Done." has been sent on
    after.teardown(KEY);
  });
});

it("counts a turn of claude's own from where it began, also when a restart came in between", async () => {
  const at = (seconds: number, rec: object) =>
    fs.appendFileSync(log, `${JSON.stringify({ ...rec, timestamp: new Date(Date.UTC(2026, 11, 27, 15, 0, seconds)).toISOString() })}\n`);
  const before = await freshBot();
  before.onAsyncToolArmed('bash_background', KEY, CWD, SESSION_ID, 'build', 'toolu_1');
  before.markTurnEnd(KEY);
  at(0, JSON.parse(finished('toolu_1')) as object);
  await vi.waitFor(() => expect(before.hasSelfStartedTurn(KEY)).toBe(true), { timeout: 3_000 });
  before.suspendRelays();
  const kept = JSON.parse(JSON.stringify(before.keepRelay(KEY)));
  at(50, { type: 'system', subtype: 'turn_duration' });

  const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
  const after = await freshBot();
  after.restoreRelay(KEY, kept, false);
  expect(logged.mock.calls.flat()).toContain(`[Turns] ${KEY}: a turn of Claude's own done after 50s, conversation aaaaaaaa`);
  logged.mockRestore();
  after.teardown(KEY);
  before.teardown(KEY);
});

it('keeps a pending wake-up', async () => {
  const before = await freshBot();
  before.noteSessionCrons(KEY, [{}]);
  const kept = JSON.parse(JSON.stringify(before.wakeupsToKeep(KEY)));
  const after = await freshBot();
  expect(after.hasPendingWakeup(KEY)).toBe(false);
  after.restoreWakeups(KEY, kept);
  expect(after.hasPendingWakeup(KEY)).toBe(true);
});

describe('a reply on its way to the chat', () => {
  const line = (rec: object) => `${JSON.stringify(rec)}\n`;
  const REPLY = ['one', 'two', 'three'].map((word) => `${word} `.repeat(600).trim());
  const wrote = finished('toolu_1')
    + line({ type: 'assistant', message: { content: [{ type: 'text', text: REPLY.join('\n\n') }] } })
    + line({ type: 'system', subtype: 'turn_duration' });

  /** What reached the chat: each message of the reply by its first word, and the status line. */
  let chat: string[];
  /** What the host has of the relay. */
  let host: string | undefined;
  /** What a message waits for on its way. */
  let onItsWay: (word: string) => Promise<void> | void;

  /** Hold back the message that starts with `at` until `land` is called. */
  function hold(at: string): { land: () => void; sending: Promise<void> } {
    let land!: () => void;
    const landed = new Promise<void>((resolve) => { land = resolve; });
    const sending = new Promise<void>((resolve) => {
      onItsWay = (word) => {
        if (word !== at) return undefined;
        resolve();
        return landed;
      };
    });
    return { land, sending };
  }

  beforeEach(() => {
    chat = [];
    host = undefined;
    onItsWay = () => {};
  });

  /** A bot with a chat to post in, and a host that keeps what it knows, unless its claudes end with it. */
  async function start({ hasHost = true } = {}) {
    const bot = await freshBot();
    const closing = await import('../../src/utils/closing.js');
    const journal = await import('../../src/claude/journal.js');
    // Loads the provider, which would otherwise take the keeper's place later.
    await import('../../src/telegram/message-sender.js');
    const api = {
      sendMessage: async (_chat: number, text: string) => {
        const what = text === STATUS_LINE ? text : text.split(' ')[0]!;
        // Not the background card, which is there too.
        if (what === text || /^\w/.test(what)) {
          await onItsWay(what);
          chat.push(what);
        }
        return { message_id: 1 };
      },
    };
    bot.setMonitorRelayBot({ api } as unknown as Bot);
    bot.setRelayKeeper((sessionKey) => {
      if (hasHost) host = JSON.stringify(bot.keepRelay(sessionKey));
      return hasHost;
    });
    return { ...bot, ...closing, ...journal };
  }
  const fromHost = () => JSON.parse(host!) as KeptRelay;

  /** Claude answers a task that reported back, and that answer is on its way until its part `at`. */
  async function answering(at: string, options?: { hasHost: boolean }) {
    const bot = await start(options);
    bot.onAsyncToolArmed('bash_background', KEY, CWD, SESSION_ID, 'build', 'toolu_1');
    bot.markTurnEnd(KEY);
    const part = hold(at);
    fs.appendFileSync(log, wrote);
    await part.sending;
    return { bot, part };
  }

  it('is finished by the next bot after a crash, without what was there already', async () => {
    const { bot } = await answering('two');
    expect(chat).toEqual(['one']);
    onItsWay = () => {};

    const after = await start();
    after.restoreRelay(KEY, fromHost(), false);
    await after.whenRepliesSent();
    expect(chat).toEqual(['one', 'two', 'three', STATUS_LINE]);
    expect(fromHost().outbox).toEqual([]);
    after.teardown(KEY);
    bot.teardown(KEY);
  });

  it('gets as far as the message under way when the bot is told to stop, and goes on from there', async () => {
    const { bot, part } = await answering('two');
    bot.beginClosing();
    bot.suspendRelays();
    const settled = bot.whenStepsDone(5_000);
    part.land();
    await settled;
    expect(chat).toEqual(['one', 'two']);

    const after = await start();
    after.restoreRelay(KEY, fromHost(), false);
    await after.whenRepliesSent();
    expect(chat).toEqual(['one', 'two', 'three', STATUS_LINE]);
    after.teardown(KEY);
    bot.teardown(KEY);
  });

  it('leaves the one behind it to the next bot when this one is told to stop', async () => {
    const { bot, part } = await answering('two');
    fs.appendFileSync(log, finished('toolu_2')
      + line({ type: 'assistant', message: { content: [{ type: 'text', text: 'four' }] } })
      + line({ type: 'system', subtype: 'turn_duration' }));
    await vi.waitFor(() => expect(bot.keepRelay(KEY)!.outbox).toHaveLength(2));
    bot.beginClosing();
    bot.suspendRelays();
    const settled = bot.whenStepsDone(5_000);
    part.land();
    await settled;
    // As the provider does on its way out, for every claude.
    host = JSON.stringify(bot.keepRelay(KEY));
    onItsWay = () => {};

    const after = await start();
    after.restoreRelay(KEY, fromHost(), false);
    await after.whenRepliesSent();
    expect(chat).toEqual(['one', 'two', 'three', STATUS_LINE, 'four', STATUS_LINE]);
    after.teardown(KEY);
    bot.teardown(KEY);
  });

  it('is there in full before a bot stops whose claudes end with it', async () => {
    const { bot, part } = await answering('one', { hasHost: false });
    bot.beginClosing();
    const settled = bot.whenStepsDone(5_000);
    part.land();
    await settled;
    expect(chat).toEqual(['one', 'two', 'three', STATUS_LINE]);
    bot.teardown(KEY);
  });

  it('goes out when its claude ends with a stopping bot in the middle of it', async () => {
    const bot = await start({ hasHost: false });
    bot.onAsyncToolArmed('bash_background', KEY, CWD, SESSION_ID, 'build', 'toolu_1');
    bot.markTurnEnd(KEY);
    fs.appendFileSync(log, wrote.split('\n').slice(0, 2).join('\n') + '\n');
    bot.beginClosing();
    bot.teardown(KEY);
    await vi.waitFor(() => expect(chat).toEqual(['one', 'two', 'three']));
  });
});
