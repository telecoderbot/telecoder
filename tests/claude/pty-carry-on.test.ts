/**
 * A turn that is running when its bot goes down.
 *
 * Claude works on meanwhile, in the Claude host, and the next bot runs the turn
 * again from its journal. That has to end in the one reply the turn has, with the
 * prompt typed once, wherever in the turn the restart or the crash came. The
 * provider is the real one here, at a stand-in for claude's terminal: an input
 * box that takes a paste, a clear and Enter, over a session log on disk.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Context } from 'grammy';
import type { JournalEntries } from '../../src/claude/journal.js';
import type { KeptSession } from '../../src/claude/kept-session.js';

// Every bot in here loads its modules afresh, which on a busy machine takes a while.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const fake = vi.hoisted(() => {
  process.env.CLAUDE_BIN = '/bin/true';
  // Before any import: the state directories are resolved as modules load.
  const nodePath = process.getBuiltinModule('path');
  process.env.TELECODER_TEST_HOME = process.getBuiltinModule('fs')
    .mkdtempSync(nodePath.join(process.getBuiltinModule('os').tmpdir(), 'telecoder-carry-on-'));

  const RULE = '─'.repeat(100);

  /** Claude's terminal, which goes on whether a bot is at it or not. */
  class Tui {
    box = '';
    working = false;
    ended = false;
    /** What the bots typed, a write at a time. */
    typed: string[] = [];
    /** The prompts claude got. */
    prompts: string[] = [];
    meta: unknown;
    at: Pty | null = null;
    /** Called after something was typed, with the box and claude as that left them. */
    onTyped: (data: string) => void = () => {};
    onPrompt: (prompt: string) => void = () => {};

    constructor(readonly pid: number) {}

    type(data: string): void {
      this.typed.push(data);
      const pasted = /^\x1b\[200~([^]*)\x1b\[201~$/.exec(data)?.[1];
      if (pasted !== undefined) this.box += pasted;
      else if (data === '\x15') this.box = '';
      else if (data === '\r' && this.box) {
        this.prompts.push(this.box);
        this.working = true;
        this.onPrompt(this.box);
        this.box = '';
      }
      this.onTyped(data);
      this.draw();
    }

    screen(): string {
      const rows = [
        '● Earlier output', RULE, `❯ ${this.box}`, RULE,
        `  ⏵⏵ auto mode on (shift+tab to cycle)${this.working ? ' · esc to interrupt' : ''}`,
      ];
      return `\x1b[2J\x1b[H${rows.join('\r\n')}`;
    }

    draw(): void { this.at?.hear(this.screen()); }

    exit(): void {
      this.ended = true;
      this.at?.exited();
    }
  }

  /** What one bot has of a terminal, until it goes. */
  class Pty {
    private readonly dataListeners: ((data: string) => void)[] = [];
    private readonly exitListeners: ((exit: { exitCode: number }) => void)[] = [];
    readonly pid: number;
    constructor(readonly tui: Tui) {
      this.pid = tui.pid;
      tui.at = this;
    }
    private get mine(): boolean { return this.tui.at === this; }
    write(data: string): void { if (this.mine) this.tui.type(data); }
    kill(): void { if (this.mine) this.tui.exit(); }
    onData(listener: (data: string) => void) {
      this.dataListeners.push(listener);
      queueMicrotask(() => this.tui.draw());
      return { dispose() {} };
    }
    onExit(listener: (exit: { exitCode: number }) => void) {
      this.exitListeners.push(listener);
      return { dispose() {} };
    }
    hear(data: string): void { for (const listener of this.dataListeners) listener(data); }
    exited(): void { for (const listener of this.exitListeners) listener({ exitCode: 0 }); }
    keep(meta: unknown): void { if (this.mine) this.tui.meta = JSON.parse(JSON.stringify(meta)); }
  }

  return { Tui, Pty, tuis: [] as Tui[] };
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
});

vi.mock('../../src/claude/pty-backend.js', () => ({
  claudesOutliveRestart: () => true,
  leaveClaudeHost: async () => {},
  keepWithClaude: (pty: InstanceType<typeof fake.Pty>, meta: unknown) => pty.keep(meta),
  spawnPty: () => {
    const tui = new fake.Tui(1000 + fake.tuis.length);
    tui.onPrompt = (text) => record(prompt(text));
    fake.tuis.push(tui);
    return new fake.Pty(tui);
  },
}));

const chat = vi.hoisted(() => ({ session: {} as { workingDirectory: string; claudeSessionId?: string } }));
vi.mock('../../src/claude/session-manager.js', () => ({
  sessionManager: {
    getSession: () => chat.session,
    resumeLastSession: () => undefined,
    setClaudeSessionId: (_key: string, id: string) => { chat.session.claudeSessionId = id; },
    startNewConversation: () => {},
  },
}));

const KEY = '1'; // a user the test env allows
const ESC = '\x1b';
const CLEAR = '\x15';
const pasteOf = (text: string) => `\x1b[200~${text}\x1b[201~`;

let uuid = 0;
const prompt = (text: string) => ({ type: 'user', uuid: `u${uuid++}`, message: { role: 'user', content: text } });
const reply = (text: string) => ({
  type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'text', text }] },
});
const over = { type: 'system', subtype: 'turn_duration', durationMs: 1200 };
const interrupted = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } };
const taskReport = {
  type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>done</task-notification>' },
};

function record(...records: object[]): void {
  const dir = path.join(process.env.TELECODER_TEST_HOME!, '.claude', 'projects', chat.session.workingDirectory.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${chat.session.claudeSessionId}.jsonl`), records.map((r) => `${JSON.stringify(r)}\n`).join(''));
}

/** The turn's journal, as it is on disk. */
let disk = '{}';

/** Let time pass until `holds`. */
async function until(holds: () => boolean): Promise<void> {
  for (let passed = 0; !holds(); passed += 50) {
    if (passed > 120_000) throw new Error(`still not after two minutes: ${holds}`);
    await vi.advanceTimersByTimeAsync(50);
  }
}

/** Let time pass until `promise` settles. */
async function passTime<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  await until(() => settled);
  return promise;
}

/** A bot that has just started. */
async function bot() {
  vi.resetModules();
  (await import('../../src/claude/ipc-server.js')).setIpcAddress(45678, 'token');
  const { getPtyProvider } = await import('../../src/providers/claude-provider.js');
  const { journalIn } = await import('../../src/claude/journal.js');
  const { beginClosing } = await import('../../src/utils/closing.js');
  const provider = getPtyProvider();
  let here = true;
  const entries = JSON.parse(disk) as JournalEntries;
  const save = () => { if (here) disk = JSON.stringify(entries); };
  const gone = () => {
    here = false;
    for (const tui of fake.tuis) tui.at = null;
  };
  return {
    provider,
    /** Run the turn, as far as its journal says it isn't done yet. */
    run: (abortController = new AbortController()) =>
      provider.sendToAgent(KEY, 'do it', { journal: journalIn(entries, save), abortController }),
    /** Take over the claude that kept running. */
    adopt: (tui = fake.tuis.at(-1)!) =>
      passTime(provider.adopt({ pty: new fake.Pty(tui), meta: tui.meta, screen: tui.screen() }, tui.meta as KeptSession, {} as Context, true)),
    stop: async () => {
      beginClosing();
      await passTime(provider.shutdown());
      gone();
    },
    crash: gone,
  };
}

/** A first bot whose turn claude has got to work on. */
async function working() {
  const first = await bot();
  void first.run().catch(() => {});
  await until(() => 'confirmed' in JSON.parse(disk));
  return { first, tui: fake.tuis[0]! };
}

function finish(tui: InstanceType<typeof fake.Tui>, ...records: object[]): void {
  record(...records);
  tui.working = false;
  tui.draw();
}

beforeEach(() => {
  vi.useFakeTimers();
  fake.tuis.length = 0;
  chat.session = { workingDirectory: os.tmpdir() };
  disk = '{}';
});

afterEach(() => { vi.useRealTimers(); });

afterAll(() => {
  fs.rmSync(process.env.TELECODER_TEST_HOME!, { recursive: true, force: true });
  delete process.env.TELECODER_TEST_HOME;
});

describe('a turn claude is working on when the bot restarts', () => {
  it('is followed to its end by the next bot', async () => {
    const { first, tui } = await working();
    record(reply('On it.'));
    await first.stop();

    const next = await bot();
    await next.adopt();
    const response = next.run();
    await vi.advanceTimersByTimeAsync(3_000);
    finish(tui, reply('Done.'), over);

    expect((await passTime(response)).text).toBe('On it.\n\nDone.');
    expect(tui.prompts).toEqual(['do it']);
    expect(fake.tuis).toHaveLength(1);
  });

  it("gives its reply when it ended without a bot, and not what claude did next", async () => {
    const { first, tui } = await working();
    await first.stop();
    finish(tui, reply('Done.'), over, taskReport, reply('The build finished too.'), over);

    const next = await bot();
    await next.adopt();

    expect((await passTime(next.run())).text).toBe('Done.');
    expect(tui.prompts).toEqual(['do it']);
  });

  it('goes on at any number of restarts', async () => {
    const { first, tui } = await working();
    await first.stop();
    for (let i = 0; i < 3; i++) {
      const next = await bot();
      await next.adopt();
      void next.run().catch(() => {});
      await vi.advanceTimersByTimeAsync(1_000);
      await next.stop();
    }

    const last = await bot();
    await last.adopt();
    const response = last.run();
    finish(tui, reply('Done.'), over);

    expect((await passTime(response)).text).toBe('Done.');
    expect(tui.prompts).toEqual(['do it']);
  });

  it('is still waited for while a tool runs in it and nothing moves', async () => {
    const { first, tui } = await working();
    record(reply('This takes a while.'));
    // Nothing on screen says that claude is busy: the journal has to.
    const toolStarts = async () =>
      (await import('../../src/claude/ipc-server.js')).getActiveTurn(chat.session.claudeSessionId!)!.onToolStart!('toolu_1');
    expect(await toolStarts()).toBe(true);
    tui.working = false;
    tui.draw();
    await first.stop();

    const next = await bot();
    await next.adopt();
    const response = next.run();
    const settled = vi.fn();
    void response.then(settled);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(settled).not.toHaveBeenCalled();
    // One that was waiting for permission comes in again, and isn't new.
    expect(await toolStarts()).toBe(false);

    finish(tui, reply('Done.'), over);
    expect((await passTime(response)).text).toBe('This takes a while.\n\nDone.');
  });

  it('is stopped by the next bot when it was cancelled just before', async () => {
    const { first, tui } = await working();
    record(reply('On it.'));
    await first.stop();
    tui.typed.length = 0;
    tui.onTyped = (data) => { if (data === ESC) finish(tui, interrupted); };

    const next = await bot();
    await next.adopt();
    const cancelled = new AbortController();
    cancelled.abort();

    expect((await passTime(next.run(cancelled))).text).toBe('On it.');
    expect(tui.typed).toEqual([ESC]);
  });
});

describe('a turn whose claude is gone when the next bot starts', () => {
  it('still gives the reply that is in the log', async () => {
    const { first, tui } = await working();
    await first.stop();
    finish(tui, reply('Done.'), over);
    tui.exit();

    const next = await bot();

    expect((await passTime(next.run())).text).toBe('Done.');
    // It is asked nothing, so there's no need for another claude.
    expect(fake.tuis).toHaveLength(1);
  });

  it('was cut off when the log has no end of it, and is not sent again by itself', async () => {
    const { first, tui } = await working();
    record(reply('On it.'));
    await first.stop();
    tui.exit();

    const next = await bot();

    await expect(passTime(next.run())).rejects.toMatchObject({ name: 'TurnCutOffError' });
    expect(fake.tuis).toHaveLength(1);
  });

  it('starts over when its prompt never went in', async () => {
    const first = await bot();
    void first.run().catch(() => {});
    await vi.advanceTimersByTimeAsync(200); // still waiting for the input box
    await first.stop();
    fake.tuis[0]!.exit();

    const next = await bot();
    const response = next.run();
    await until(() => fake.tuis[1]?.prompts.length === 1);
    finish(fake.tuis[1]!, reply('Done.'), over);

    expect((await passTime(response)).text).toBe('Done.');
    expect(fake.tuis[0]!.prompts).toEqual([]);
  });
});

describe('a bot that crashes while it gives claude the prompt', () => {
  /** Crash as soon as `when` is typed, then go on in the next bot, up to the reply. */
  async function crashAt(when: string) {
    const first = await bot();
    void first.run().catch(() => {});
    await vi.advanceTimersByTimeAsync(100);
    const tui = fake.tuis[0]!;
    tui.onTyped = (data) => {
      if (data !== when) return;
      tui.onTyped = () => {};
      first.crash();
    };
    await until(() => tui.typed.includes(when));
    await vi.advanceTimersByTimeAsync(500);
    tui.typed.length = 0;

    const next = await bot();
    await next.adopt();
    const response = next.run();
    await until(() => tui.prompts.length === 1);
    finish(tui, reply('Done.'), over);
    return { tui, text: (await passTime(response)).text };
  }

  it('before Enter: it is taken out of the box and typed again', async () => {
    const { tui, text } = await crashAt(pasteOf('do it'));

    expect(tui.prompts).toEqual(['do it']);
    expect(tui.typed.indexOf(CLEAR)).toBeGreaterThanOrEqual(0);
    expect(tui.typed.indexOf(CLEAR)).toBeLessThan(tui.typed.indexOf(pasteOf('do it')));
    expect(text).toBe('Done.');
  });

  it('right after Enter: the log says that claude has it, and it is not typed again', async () => {
    const { tui, text } = await crashAt('\r');

    expect(tui.prompts).toEqual(['do it']);
    expect(tui.typed).toEqual([]);
    expect(text).toBe('Done.');
  });
});
