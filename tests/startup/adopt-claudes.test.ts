/**
 * What a bot does at startup with the claudes that kept running without it:
 * goes on with those it can, and ends the rest. The provider and the inbox are the
 * real ones, the Claude host a stand-in that only remembers what it was told to keep.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import type { Api } from 'grammy';
import type { KeptSession } from '../../src/claude/kept-session.js';

// Every bot in here loads its modules afresh, which on a busy machine takes a while.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const fake = vi.hoisted(() => {
  process.env.CLAUDE_BIN = '/bin/true';
  // Before any import: the state directories are resolved as modules load.
  const nodePath = process.getBuiltinModule('path');
  process.env.TELECODER_TEST_HOME = process.getBuiltinModule('fs')
    .mkdtempSync(nodePath.join(process.getBuiltinModule('os').tmpdir(), 'telecoder-adopt-'));
  class FakePty {
    killed = false;
    meta: unknown;
    constructor(readonly pid: number) {}
    onData() { return { dispose() {} }; }
    onExit() { return { dispose() {} }; }
    write() {}
    kill() { this.killed = true; }
  }
  return {
    FakePty,
    hosted: true,
    spawned: [] as InstanceType<typeof FakePty>[],
    running: [] as Array<{ pty: InstanceType<typeof FakePty>; meta: unknown; screen: string }>,
    calls: [] as string[],
  };
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
});

vi.mock('../../src/claude/pty-backend.js', () => ({
  claudesOutliveRestart: () => fake.hosted,
  runningClaudes: () => fake.running.splice(0),
  leaveClaudeHost: async () => { fake.calls.push('leave'); },
  keepWithClaude: (pty: { meta: unknown }, meta: unknown) => { pty.meta = JSON.parse(JSON.stringify(meta)); },
  spawnPty: () => {
    const pty = new fake.FakePty(1000 + fake.spawned.length);
    fake.spawned.push(pty);
    return pty;
  },
}));

const sessions = vi.hoisted(() => ({ byKey: new Map<string, { workingDirectory: string; claudeSessionId?: string }>() }));
vi.mock('../../src/claude/session-manager.js', () => ({
  sessionManager: {
    getSession: (key: string) => sessions.byKey.get(key),
    resumeLastSession: () => undefined,
    setClaudeSessionId: (key: string, id: string) => { sessions.byKey.get(key)!.claudeSessionId = id; },
    startNewConversation: () => {},
  },
}));

type Internals = {
  _getOrCreateSession(key: string, options?: Record<string, unknown>): {
    term: InstanceType<typeof fake.FakePty>; turn: unknown; btwOpen: boolean;
  };
  adopt(...args: unknown[]): Promise<void>;
  hasLiveSession(key: string): boolean;
  getSessionPid(key: string): number | undefined;
  shutdown(): Promise<void>;
};

const cwd = os.tmpdir();
const KEY = '1'; // a user the test env allows

/** A bot that has just started: its modules afresh, and in its inbox the turns that were `under way`. */
async function bot(underWay: { tries?: number }[] = []) {
  vi.resetModules();
  // The host's hook server, at the address it keeps for this bot.
  (await import('../../src/claude/ipc-server.js')).setIpcAddress(45678, 'token');
  const { getPtyProvider } = await import('../../src/providers/claude-provider.js');
  const { adoptRunningClaudes } = await import('../../src/startup/adopt-claudes.js');
  const inbox = await import('../../src/bot/inbox.js');
  for (const [i, { tries }] of underWay.entries()) {
    const message = { message_id: 100 + i, date: 0, chat: { id: Number(KEY), type: 'private', first_name: 'u' }, text: 'go on' };
    const turn = { prompt: 'go on', label: 'Message', done: {} };
    inbox.keep(KEY, { update_id: i, message } as never, { turn, started: true, tries });
  }
  return { provider: getPtyProvider() as unknown as Internals, adopt: () => adoptRunningClaudes({} as Api) };
}

/** A claude a bot started and left running, changed by `edit` before the next one sees it. */
async function leftRunning(edit: (kept: KeptSession) => void = () => {}) {
  const { provider } = await bot();
  const pty = provider._getOrCreateSession(KEY).term;
  await provider.shutdown();
  const kept = pty.meta as KeptSession;
  edit(kept);
  fake.running = [{ pty, meta: kept, screen: 'screen' }];
  return pty;
}

afterAll(() => {
  fs.rmSync(process.env.TELECODER_TEST_HOME!, { recursive: true, force: true });
  delete process.env.TELECODER_TEST_HOME;
});

beforeEach(() => {
  fake.hosted = true;
  fake.spawned.length = 0;
  fake.running = [];
  fake.calls.length = 0;
  sessions.byKey = new Map([[KEY, { workingDirectory: cwd }]]);
});

describe('a claude that kept running', () => {
  it('is the one the next message uses', async () => {
    const pty = await leftRunning();
    expect(pty.killed).toBe(false);
    const { provider, adopt } = await bot();
    await adopt();
    expect(provider.getSessionPid(KEY)).toBe(pty.pid);
    expect(provider._getOrCreateSession(KEY).term).toBe(pty);
    expect(fake.spawned).toHaveLength(1);
  });

  it('is taken over for someone let in with /allow too', async () => {
    const pty = await leftRunning((k) => { k.sessionKey = '77'; });
    sessions.byKey.set('77', sessions.byKey.get(KEY)!);
    const { provider, adopt } = await bot();
    (await import('../../src/utils/user-roster.js')).admitUser({ id: 77 }, Number(KEY));
    await adopt();
    expect(provider.getSessionPid('77')).toBe(pty.pid);
  });

  it.each<[string, { tries?: number }[], boolean]>([
    ['goes on', [{ tries: 1 }], true],
    ["isn't there any more, so that the rest is claude's own", [], false],
  ])('is taken over in the middle of a turn, which %s', async (_what, underWay, goesOn) => {
    const pty = await leftRunning((k) => { k.busy = true; k.inTurn = true; });
    const { provider, adopt } = await bot(underWay);
    const adopted = vi.spyOn(provider, 'adopt');
    await adopt();
    expect(pty.killed).toBe(false);
    expect(provider.getSessionPid(KEY)).toBe(pty.pid);
    expect(adopted.mock.calls[0]!.at(-1)).toBe(goesOn);
  });

  it('is ended when every bot crashed on its turn', async () => {
    const pty = await leftRunning((k) => { k.busy = true; k.inTurn = true; });
    const { adopt } = await bot([{ tries: 3 }]);
    await adopt();
    expect(pty.killed).toBe(true);
  });

  it.each<[string, (kept: KeptSession) => void]>([
    ['was in the middle of something that ended with its bot', (k) => { k.busy = true; delete k.inTurn; }],
    ['nothing was said to yet', (k) => { k.idUnclaimed = true; }],
    ['another build kept', (k) => { k.version = 999; }],
    ['is in another conversation than its chat', (k) => { k.claudeSessionId = 'other'; }],
    ['is in another directory than its chat', (k) => { k.cwd = '/elsewhere'; }],
    ['belongs to a chat no longer allowed', (k) => { k.sessionKey = '987654'; }],
  ])('is ended when it %s', async (_why, edit) => {
    const pty = await leftRunning(edit);
    const { provider, adopt } = await bot();
    await adopt();
    expect(pty.killed).toBe(true);
    expect(provider.hasLiveSession(KEY)).toBe(false);
  });

  it('is replaced at the next message when this bot would start it differently', async () => {
    const pty = await leftRunning();
    process.env.SOME_SETTING_FOR_CLAUDE = 'changed';
    try {
      const { provider, adopt } = await bot();
      await adopt();
      expect(pty.killed).toBe(false);
      expect(provider._getOrCreateSession(KEY).term).not.toBe(pty);
      expect(pty.killed).toBe(true);
    } finally {
      delete process.env.SOME_SETTING_FOR_CLAUDE;
    }
  });

  it('stays through such a change while background work runs in it', async () => {
    const pty = await leftRunning();
    process.env.SOME_SETTING_FOR_CLAUDE = 'changed';
    try {
      const { provider, adopt } = await bot();
      await adopt();
      const { taskTracker } = await import('../../src/telegram/task-tracker.js');
      vi.spyOn(taskTracker, 'getBackgroundedCount').mockReturnValue(1);
      expect(provider._getOrCreateSession(KEY).term).toBe(pty);
    } finally {
      delete process.env.SOME_SETTING_FOR_CLAUDE;
    }
  });
});

describe('a bot shutting down', () => {
  it('leaves a claude in the middle of a turn running, for the next bot to go on with', async () => {
    const { provider } = await bot();
    const session = provider._getOrCreateSession(KEY);
    session.turn = {};
    await provider.shutdown();
    expect(session.term.killed).toBe(false);
    expect(session.term.meta).toMatchObject({ busy: true, inTurn: true });
    expect(fake.calls).toEqual(['leave']);
  });

  it('leaves one it is doing something else at running too', async () => {
    const { provider } = await bot();
    const session = provider._getOrCreateSession(KEY);
    session.btwOpen = true;
    await provider.shutdown();
    expect(session.term.killed).toBe(false);
    expect(session.term.meta).toMatchObject({ busy: true, inTurn: false });
    expect(fake.calls).toEqual(['leave']);
  });

  it('ends them all without a Claude host', async () => {
    fake.hosted = false;
    const { provider, adopt } = await bot();
    await adopt();
    const { term } = provider._getOrCreateSession(KEY);
    await provider.shutdown();
    expect(term.killed).toBe(true);
    expect(fake.calls).toEqual([]);
  });
});
