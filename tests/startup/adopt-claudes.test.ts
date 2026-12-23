/**
 * What a bot does at startup with the claudes that kept running without it:
 * goes on with those it can, and ends the rest. The provider is the real one,
 * the Claude host a stand-in that only remembers what it was told to keep.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as os from 'os';
import type { Api } from 'grammy';
import type { KeptSession } from '../../src/claude/kept-session.js';

const fake = vi.hoisted(() => {
  process.env.CLAUDE_BIN = '/bin/true';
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

vi.mock('../../src/claude/pty-backend.js', () => ({
  claudesOutliveRestart: () => fake.hosted,
  runningClaudes: () => fake.running.splice(0),
  takeRequests: () => { fake.calls.push('takeRequests'); },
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
  _getOrCreateSession(key: string, options?: Record<string, unknown>): { term: InstanceType<typeof fake.FakePty>; inTurn: boolean };
  hasLiveSession(key: string): boolean;
  getSessionPid(key: string): number | undefined;
  shutdown(): Promise<void>;
};

const cwd = os.tmpdir();
const KEY = '1'; // a user the test env allows

/** A bot that has just started: its modules afresh. */
async function bot() {
  vi.resetModules();
  // The host's hook server, at the address it keeps for this bot.
  (await import('../../src/claude/ipc-server.js')).setIpcAddress(45678, 'token');
  const { getPtyProvider } = await import('../../src/providers/claude-provider.js');
  const { adoptRunningClaudes } = await import('../../src/startup/adopt-claudes.js');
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
    expect(fake.calls.at(-1)).toBe('takeRequests');
  });

  it.each<[string, (kept: KeptSession) => void]>([
    ['was in the middle of a turn', (k) => { k.busy = true; }],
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
    expect(fake.calls.at(-1)).toBe('takeRequests');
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
  it('ends a claude in the middle of a turn and leaves the host', async () => {
    const { provider } = await bot();
    const session = provider._getOrCreateSession(KEY);
    session.inTurn = true;
    await provider.shutdown();
    expect(session.term.killed).toBe(true);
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
