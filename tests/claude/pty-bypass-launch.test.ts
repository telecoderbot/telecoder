/**
 * Which claudes are launched with `--dangerously-skip-permissions`.
 *
 * Only a chat in bypass gets the flag: a session launched with it keeps
 * bypass's rules in plan mode, so plan mode there doesn't stop an edit (see
 * launchesBypassed). A chat that moves into bypass or out of it gets a new
 * claude at its next message, resuming the conversation, unless the old one
 * has background work that a restart would cut off.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const fake = vi.hoisted(() => {
  process.env.CLAUDE_BIN = '/bin/true';
  class FakeTerm {
    pid = 4343;
    killed = false;
    onData() { return { dispose() {} }; }
    onExit() { return { dispose() {} }; }
    write() {}
    resize() {}
    kill() { this.killed = true; }
  }
  return {
    FakeTerm,
    spawns: [] as Array<{ args: string[]; term: InstanceType<typeof FakeTerm> }>,
    mode: undefined as string | undefined,
    busy: false,
  };
});

vi.mock('node-pty', () => ({
  spawn: (_file: string, args: string[]) => {
    const term = new fake.FakeTerm();
    fake.spawns.push({ args, term });
    return term;
  },
}));

vi.mock('../../src/claude/session-manager.js', () => ({
  sessionManager: {
    getSession: () => ({ workingDirectory: process.cwd(), claudeSessionId: 'aaaaaaaa-bbbb-cccc-dddd-ffffffffffff' }),
    setClaudeSessionId: () => {},
    startNewConversation: () => {},
  },
}));

vi.mock('../../src/claude/session-jsonl.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/claude/session-jsonl.js')>();
  return { ...actual, claudeSessionFileExists: () => true, hasForeignThinkingSignatures: () => false };
});

vi.mock('../../src/claude/ipc-server.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/claude/ipc-server.js')>();
  return { ...actual, getIpcPort: () => 45679 };
});

vi.mock('../../src/claude/background-work.js', () => ({
  hasBackgroundWork: () => fake.busy,
  hasBashToolShell: () => false,
}));

const { PtyProvider } = await import('../../src/claude/pty-provider.js');
const { userPreferences } = await import('../../src/providers/user-preferences.js');

type Internals = {
  _getOrCreateSession(key: string): unknown;
  _applyPermissionMode(session: unknown, key: string): Promise<void>;
};
const KEY = '4343';
const FLAG = '--dangerously-skip-permissions';

describe('the bypass flag at spawn', () => {
  beforeEach(() => {
    fake.spawns.length = 0;
    fake.mode = undefined;
    fake.busy = false;
    vi.spyOn(userPreferences, 'getPermissionMode').mockImplementation(() => fake.mode as never);
  });

  it.each([undefined, 'auto', 'manual', 'acceptEdits', 'plan'])(
    'launches a chat in %s mode without it, so plan mode asks before an edit',
    (mode) => {
      fake.mode = mode;
      (new PtyProvider() as unknown as Internals)._getOrCreateSession(KEY);
      expect(fake.spawns[0].args).not.toContain(FLAG);
    },
  );

  it('launches a chat in bypass with it', () => {
    fake.mode = 'bypassPermissions';
    (new PtyProvider() as unknown as Internals)._getOrCreateSession(KEY);
    expect(fake.spawns[0].args).toContain(FLAG);
  });

  it('keeps the live claude when the mode changes within one kind of launch', () => {
    const provider = new PtyProvider() as unknown as Internals;
    const first = provider._getOrCreateSession(KEY);
    fake.mode = 'plan';
    expect(provider._getOrCreateSession(KEY)).toBe(first);
    expect(fake.spawns).toHaveLength(1);
  });

  it.each([
    ['into bypass', 'auto', 'bypassPermissions', true],
    ['out of bypass', 'bypassPermissions', 'plan', false],
  ] as const)('starts a new claude for a chat that moved %s, resuming the conversation', (_what, from, to, flagged) => {
    fake.mode = from;
    const provider = new PtyProvider() as unknown as Internals;
    provider._getOrCreateSession(KEY);
    fake.mode = to;
    provider._getOrCreateSession(KEY);

    expect(fake.spawns).toHaveLength(2);
    expect(fake.spawns[0].term.killed).toBe(true);
    expect(fake.spawns[1].args.includes(FLAG)).toBe(flagged);
    expect(fake.spawns[1].args).toContain('--resume');
  });

  it('keeps a claude with background work, rather than cut the work off', () => {
    const provider = new PtyProvider() as unknown as Internals;
    const first = provider._getOrCreateSession(KEY);
    fake.busy = true;
    fake.mode = 'bypassPermissions';
    expect(provider._getOrCreateSession(KEY)).toBe(first);
    expect(fake.spawns[0].term.killed).toBe(false);
  });

  it("refuses a bypass turn on a claude kept for its work, which can't reach bypass", async () => {
    const provider = new PtyProvider() as unknown as Internals;
    const session = provider._getOrCreateSession(KEY);
    fake.busy = true;
    fake.mode = 'bypassPermissions';
    provider._getOrCreateSession(KEY);
    await expect(provider._applyPermissionMode(session, KEY)).rejects.toThrow(/background work/);
  });
});
