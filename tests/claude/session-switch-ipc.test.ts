/**
 * Following Claude Code into another session, end to end: the SessionEnd and
 * SessionStart hook commands claude runs, the loopback IPC server they call,
 * the follow, and the live pty that has to answer for the new session from
 * then on.
 *
 * What makes it work is that a hook says which claude ran it, beside the
 * session its payload names: SessionStart names a session the bot has not
 * heard of. After the follow, a hook that names the new session reaches the
 * chat, where it used to find nobody, which the permission gate answers by
 * refusing every tool.
 *
 * The hook commands run for real under /bin/sh with curl, against the real
 * IPC server, with the pty and Telegram stubbed.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import { spawn } from 'child_process';

const fake = vi.hoisted(() => {
  process.env.CLAUDE_BIN = '/bin/true';
  class FakeTerm {
    pid = 4242;
    onData() { return { dispose() {} }; }
    onExit() { return { dispose() {} }; }
    write() {}
    resize() {}
    kill() {}
  }
  return {
    FakeTerm,
    session: undefined as { claudeSessionId?: string; workingDirectory: string; ownerProvider?: string } | undefined,
  };
});

vi.mock('node-pty', () => ({ spawn: () => new fake.FakeTerm() }));

vi.mock('../../src/claude/session-manager.js', () => ({
  sessionManager: {
    getSession: () => fake.session,
    setClaudeSessionId: (_key: string, id: string) => { fake.session!.claudeSessionId = id; },
    startNewConversation: () => { fake.session = { workingDirectory: fake.session!.workingDirectory }; },
    resumeSession: () => {},
  },
}));

vi.mock('../../src/claude/session-history.js', () => ({
  sessionHistory: { findByClaudeSessionId: () => [], updateTopic: () => {} },
}));

vi.mock('../../src/claude/session-jsonl.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/claude/session-jsonl.js')>();
  return { ...actual, claudeSessionFileExists: () => true, hasForeignThinkingSignatures: () => false };
});

vi.mock('../../src/bot/handlers/command/topic-store.js', () => ({
  getSessionTopic: () => undefined,
  setSessionTopic: () => {},
  clearTopic: () => {},
  restoreTopic: () => {},
}));

const {
  startIpcServer,
  getIpcPort,
  getIpcToken,
  registerIpcHandler,
  registerSessionChat,
  IPC_TOKEN_ENV,
  IPC_STARTED_AS_ENV,
} = await import('../../src/claude/ipc-server.js');
const { memoryJournal } = await import('../../src/claude/journal.js');
const { PtyProvider, switchNote } = await import('../../src/claude/pty-provider.js');
const { buildSettingsJson, SESSION_END_MATCHER, SESSION_START_MATCHER } =
  await import('../../src/claude/pty-spawn-config.js');

const KEY = '4242';
const STARTED = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const CLEARED = '11111111-2222-3333-4444-555555555555';

interface LivePty { claudeSessionId: string; startedAs: string; inTurn: boolean; switchedThisTurn: string | null }
type Internals = { _getOrCreateSession(key: string): LivePty; clearConversation(key: string): void };
let provider: Internals;

/** Run claude's hook command for `event` the way claude does: payload on stdin, the pty's environment. */
function runHook(event: 'SessionEnd' | 'SessionStart', payload: Record<string, unknown>, startedAs?: string): Promise<void> {
  const [{ command }] = JSON.parse(buildSettingsJson(getIpcPort())).hooks[event][0].hooks as Array<{ command: string }>;
  const env = {
    PATH: process.env.PATH ?? '',
    [IPC_TOKEN_ENV]: getIpcToken(),
    ...(startedAs ? { [IPC_STARTED_AS_ENV]: startedAs } : {}),
  };
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], { env });
    child.on('error', reject);
    child.on('close', () => resolve());
    child.stdin.end(JSON.stringify({ hook_event_name: event, ...payload }));
  });
}

/** Whose chat a hook naming `sessionId` reaches: the session key, or undefined when nobody's. */
function chatOf(sessionId: string): Promise<string | undefined> {
  const data = JSON.stringify({ session_id: sessionId });
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: getIpcPort(),
      path: '/hook/whoseChat',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        'X-TeleCoder-Token': getIpcToken(),
      },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve((JSON.parse(text) as { sessionKey?: string }).sessionKey));
    });
    req.on('error', reject);
    req.end(data);
  });
}

beforeAll(async () => {
  await startIpcServer();
  registerIpcHandler('/hook/whoseChat', (turn) => ({ sessionKey: turn.sessionKey }), {
    betweenTurns: true,
    quietWithoutTurn: true,
  });
});

let live: LivePty;

beforeEach(() => {
  fake.session = { claudeSessionId: STARTED, workingDirectory: process.cwd(), ownerProvider: 'claude' };
  provider = new PtyProvider() as unknown as Internals;
  live = provider._getOrCreateSession(KEY);
  registerSessionChat(STARTED, KEY, {});
});

// Ends the pty, and with it what the bot knew of where its claude had gone.
afterEach(() => {
  provider.clearConversation(KEY);
});

describe('following claude into another session', () => {
  it('starts the pty under the session id its hooks will name it by', () => {
    expect(live.startedAs).toBe(STARTED);
    expect(live.claudeSessionId).toBe(STARTED);
  });

  it('moves the chat and the live pty when claude clears', async () => {
    expect(await chatOf(CLEARED)).toBeUndefined();

    await runHook('SessionEnd', { session_id: STARTED, reason: 'clear' }, STARTED);
    await runHook('SessionStart', { session_id: CLEARED, source: 'clear' }, STARTED);

    expect(fake.session?.claudeSessionId).toBe(CLEARED);
    expect(live.claudeSessionId).toBe(CLEARED);
    // What it is registered under does not move: the MCP subprocess goes on sending it.
    expect(live.startedAs).toBe(STARTED);
    expect(await chatOf(CLEARED)).toBe(KEY);
    expect(await chatOf(STARTED)).toBe(KEY);
  });

  it('follows on through a second move, and back to where it started', async () => {
    await runHook('SessionEnd', { session_id: STARTED, reason: 'clear' }, STARTED);
    await runHook('SessionStart', { session_id: CLEARED, source: 'clear' }, STARTED);
    await runHook('SessionEnd', { session_id: CLEARED, reason: 'resume' }, STARTED);
    await runHook('SessionStart', { session_id: 'branch-3', source: 'fork' }, STARTED);
    expect(live.claudeSessionId).toBe('branch-3');
    expect(await chatOf('branch-3')).toBe(KEY);
    // A background agent the session before left running still finds the chat.
    expect(await chatOf(CLEARED)).toBe(KEY);

    await runHook('SessionEnd', { session_id: 'branch-3', reason: 'resume' }, STARTED);
    await runHook('SessionStart', { session_id: STARTED, source: 'resume' }, STARTED);
    expect(live.claudeSessionId).toBe(STARTED);
    expect(fake.session?.claudeSessionId).toBe(STARTED);
  });

  it('notes a move made mid-turn, for the turn to read its reply in the new log', async () => {
    const journal = memoryJournal();
    const sent = { claudeSessionId: STARTED, logSize: 5_000, promptMarker: { id: 'p1', text: 'before' } };
    live.turn = { sent, journal };
    await runHook('SessionEnd', { session_id: STARTED, reason: 'clear' }, STARTED);
    await runHook('SessionStart', { session_id: CLEARED, source: 'clear' }, STARTED);
    // In the journal, where the next bot looks for it as well.
    expect(journal.get('turn')).toEqual({ claudeSessionId: CLEARED, switched: 'clear', logSize: 0, promptMarker: undefined });
  });

  it('does not follow a claude that only started', async () => {
    await runHook('SessionStart', { session_id: CLEARED, source: 'resume' }, STARTED);
    expect(fake.session?.claudeSessionId).toBe(STARTED);
    expect(live.claudeSessionId).toBe(STARTED);
    expect(await chatOf(CLEARED)).toBeUndefined();
  });

  it('does not follow a claude the bot did not start', async () => {
    await runHook('SessionEnd', { session_id: STARTED, reason: 'clear' }, STARTED);
    await runHook('SessionStart', { session_id: CLEARED, source: 'clear' }, 'some-other-claude');
    expect(fake.session?.claudeSessionId).toBe(STARTED);
    await runHook('SessionStart', { session_id: CLEARED, source: 'clear' });
    expect(fake.session?.claudeSessionId).toBe(STARTED);
  });

  it('forgets where a claude went once it is gone', async () => {
    await runHook('SessionEnd', { session_id: STARTED, reason: 'clear' }, STARTED);
    await runHook('SessionStart', { session_id: CLEARED, source: 'clear' }, STARTED);
    expect(await chatOf(CLEARED)).toBe(KEY);

    provider.clearConversation(KEY);
    expect(await chatOf(CLEARED)).toBeUndefined();
  });
});

describe('the hooks that report a move', () => {
  it('run for the reasons and sources of one, and for no other', () => {
    const { hooks } = JSON.parse(buildSettingsJson(4000));
    expect(hooks.SessionEnd[0].matcher).toBe(SESSION_END_MATCHER);
    expect(hooks.SessionStart[0].matcher).toBe(SESSION_START_MATCHER);
    // A branch ends its session as a resume does, and starts the new one as a fork.
    expect(SESSION_END_MATCHER.split('|')).toEqual(['clear', 'resume']);
    expect(SESSION_START_MATCHER.split('|')).toEqual(['clear', 'resume', 'fork']);
  });

  it('say which claude ran them, from the environment and not the arguments', () => {
    const settings = buildSettingsJson(4000);
    for (const [{ hooks }] of Object.values(JSON.parse(settings).hooks) as Array<Array<{ hooks: Array<{ command: string }> }>>) {
      expect(hooks[0].command).toContain(`-H "X-TeleCoder-Session-Id: $${IPC_STARTED_AS_ENV}"`);
    }
    expect(settings).not.toContain(STARTED);
  });
});

describe('switchNote', () => {
  it('answers a command that changed session and printed nothing', () => {
    expect(switchNote('clear', CLEARED)).toBe('New conversation. The previous one stays in /resume.');
    expect(switchNote('resume', CLEARED)).toBe(`Resumed session ${CLEARED}.`);
    expect(switchNote('fork', CLEARED)).toBe(`Branched into session ${CLEARED}.`);
  });
});
