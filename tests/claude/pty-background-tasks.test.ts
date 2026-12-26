/**
 * How the pty provider keeps the background-task count — the footer's
 * "🔄 N tasks running in background", /tasks and the background card — in
 * step with what claude is actually running.
 *
 * Two ways it used to drift:
 *  - A Bash call that runs into claude's 10-minute foreground cap is moved to
 *    the background rather than killed. PreToolUse saw a plain call, so it was
 *    never counted while it ran on.
 *  - A task claude stopped with TaskStop gets no task-notification, so the
 *    completion path never ran and the entry stayed "running" until the next
 *    bot restart, under every reply's footer. Seen 2026-11-15 on a call moved
 *    to the background at the cap and stopped fourteen seconds later.
 *  - A Monitor that runs out its timeout gets one last notice, which names it
 *    only by claude's task id. Unmatched, the Monitor counted as running for
 *    good, and /botrebuild idle waited on it (2026-12-14, three of them).
 *  - A claude that went down on its own (a crash, an OOM kill) never passed
 *    through _cleanupSession, so its tasks counted as running for good: the
 *    respawn reports them stopped by task id, and the relay knows them only by
 *    tool-use id.
 *  - A command a subagent runs in the background was counted like one of the
 *    chat's own, but its notice goes to the subagent, so nothing here ever
 *    retired it (2026-12-25).
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as realOs from 'os';

const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const fake = vi.hoisted(() => {
  // Resolved at import; the fake terminal below never runs it.
  process.env.CLAUDE_BIN = '/bin/true';

  type ExitHandler = (e: { exitCode: number; signal?: number }) => void;
  class FakeTerm {
    pid = 4242;
    private exitHandlers: ExitHandler[] = [];
    onData() { return { dispose() {} }; }
    onExit(cb: ExitHandler) { this.exitHandlers.push(cb); return { dispose() {} }; }
    write() {}
    resize() {}
    /** The signals the provider sent, a hangup for a bare kill() as node-pty does. */
    signals: string[] = [];
    kill(signal = 'SIGHUP') { this.signals.push(signal); }
    /** What node-pty does once the process is gone. */
    exit(exitCode = 137) { for (const cb of this.exitHandlers) cb({ exitCode }); }
  }
  return {
    FakeTerm,
    terms: [] as InstanceType<typeof FakeTerm>[],
    /** The environment each terminal was spawned with. */
    envs: [] as Record<string, string>[],
    /** The IPC hook handlers the provider registers, by path. */
    hooks: new Map<string, (turn: unknown, body: Record<string, unknown>) => unknown>(),
  };
});

vi.mock('node-pty', () => ({
  spawn: (_bin: string, _args: string[], opts: { env: Record<string, string> }) => {
    const term = new fake.FakeTerm();
    fake.terms.push(term);
    fake.envs.push(opts.env);
    return term;
  },
}));

vi.mock('../../src/claude/session-manager.js', () => ({
  sessionManager: {
    getSession: () => ({ workingDirectory: process.cwd(), claudeSessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }),
    setClaudeSessionId: () => {},
  },
}));

vi.mock('../../src/claude/ipc-server.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/claude/ipc-server.js')>();
  return {
    ...actual,
    getIpcPort: () => 45678,
    registerIpcHandler: (route: string, fn: (turn: unknown, body: Record<string, unknown>) => unknown) => {
      fake.hooks.set(route, fn);
    },
  };
});

// The relay watches the session log under os.homedir(); keep it in a scratch dir.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
});

const { PtyProvider } = await import('../../src/claude/pty-provider.js');
const { onAsyncToolArmed, markTurnEnd, teardown } = await import('../../src/claude/monitor-relay.js');
const { taskTracker } = await import('../../src/telegram/task-tracker.js');
const { _inspectCard } = await import('../../src/telegram/background-activity-card.js');
const { sessionJsonlPath } = await import('../../src/claude/session-jsonl.js');

const KEY = '777';
let home: string;

type Provider = InstanceType<typeof PtyProvider>;

function logPath(): string {
  return sessionJsonlPath(process.cwd(), SESSION_ID);
}

/** Create the session log so the relay's watcher has something to attach to. */
function seedLog(): void {
  fs.mkdirSync(path.dirname(logPath()), { recursive: true });
  fs.writeFileSync(logPath(), '');
}

/** Spawn the session's pty the way a turn would, and return its terminal. */
function spawnSession(provider: Provider) {
  (provider as unknown as { _getOrCreateSession(key: string): unknown })._getOrCreateSession(KEY);
  return fake.terms[fake.terms.length - 1];
}

/** Arm a backgrounded command on the live session, as its PreToolUse hook would. */
function armBackgroundTask(toolUseId: string): void {
  seedLog();
  onAsyncToolArmed('bash_background', KEY, process.cwd(), SESSION_ID, 'npm test', toolUseId);
}

/** Deliver a PostToolUse hook for `toolUseId` within a turn on this session. */
function postToolUse(
  toolUseId: string,
  toolInput: Record<string, unknown>,
  toolResponse: unknown,
  toolName = 'Bash',
  turn: Record<string, unknown> = { sessionKey: KEY, options: {} },
): void {
  const handler = fake.hooks.get('/hook/postToolUse');
  if (!handler) throw new Error('the provider registered no /hook/postToolUse handler');
  handler(
    turn,
    {
      session_id: SESSION_ID,
      hook_event_name: 'PostToolUse',
      tool_name: toolName,
      tool_input: toolInput,
      tool_response: toolResponse,
      tool_use_id: toolUseId,
    },
  );
}

const SMOKE_TEST = {
  command: 'npm run llm:smoke',
  description: 'Run the full smoke test before the release',
  timeout: 600000,
};

/**
 * The response claude gives a call it moved to the background at the cap, as
 * claude 2.1.291 sent it to the PostToolUse hook in a live run.
 */
const MOVED_TO_BACKGROUND = {
  stdout: '',
  stderr: '',
  interrupted: false,
  isImage: false,
  noOutputExpected: false,
  backgroundTaskId: 'bqf7xbwkd',
  timedOutAfterMs: 600000,
};

beforeAll(() => {
  home = fs.mkdtempSync(path.join(realOs.tmpdir(), 'telecoder-pty-tasks-'));
  process.env.TELECODER_TEST_HOME = home;
});

afterAll(() => {
  delete process.env.TELECODER_TEST_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

afterEach(() => {
  teardown(KEY);
  fake.terms.length = 0;
  fake.envs.length = 0;
});

describe('a Bash call claude moves to the background', () => {
  it('counts from the moment the call returns, dated from when it started', () => {
    seedLog();
    postToolUse('toolu_10', SMOKE_TEST, MOVED_TO_BACKGROUND);

    const [task] = taskTracker.getTasks(KEY);
    expect(task).toMatchObject({
      id: 'toolu_10',
      description: 'Run the full smoke test before the release',
      taskType: 'local_bash',
    });
    // Ten minutes in the foreground already, not a task that just began.
    expect(Date.now() - task.startedAt).toBeGreaterThanOrEqual(600000);
    expect(_inspectCard(KEY)?.text).toContain('running 10m 0s');
  });

  it('stops counting when its completion lands, with the whole run in the duration', async () => {
    seedLog();
    postToolUse('toolu_11', SMOKE_TEST, MOVED_TO_BACKGROUND);

    fs.appendFileSync(logPath(), JSON.stringify({
      type: 'user',
      origin: { kind: 'task-notification' },
      message: {
        role: 'user',
        content: '<task-notification>\n<task-id>bqf7xbwkd</task-id>\n<tool-use-id>toolu_11</tool-use-id>\n'
          + '<status>completed</status>\n<summary>Background command "Run the full smoke test before the release" completed (exit code 0)</summary>\n'
          + '</task-notification>',
      },
    }) + '\n');

    // Picked up off the log by the relay's watcher. (markTurnEnd would drain it
    // too, but it seals the card, and the card is where the duration shows.)
    await vi.waitFor(() => expect(taskTracker.getBackgroundedCount(KEY)).toBe(0), { timeout: 3000 });
    expect(_inspectCard(KEY)?.text).toContain('Backgrounded done: Run the full smoke test before the release (10m 0s)');
  });

  it('leaves a call that finished in the foreground uncounted', () => {
    seedLog();
    postToolUse('toolu_12', SMOKE_TEST, {
      stdout: 'all 42 cases passed', stderr: '', interrupted: false, isImage: false, noOutputExpected: false,
    });
    expect(taskTracker.getBackgroundedCount(KEY)).toBe(0);
  });
});

describe('a Bash call the user moves to the background with /ctrlb', () => {
  // As claude 2.1.326 answered the call after Ctrl+B in a live run: no word on
  // how long it had run.
  const MOVED_BY_USER = {
    stdout: '',
    stderr: '',
    interrupted: false,
    isImage: false,
    noOutputExpected: false,
    backgroundTaskId: 'b469wcvf3',
    backgroundedByUser: true,
  };

  it('is dated from when the call started, which its PreToolUse hook noted', async () => {
    seedLog();
    const started: string[] = [];
    const turn = {
      sessionKey: KEY,
      options: {},
      onToolStart: (id: string) => { started.push(id); return true; },
      // A minute and a half in the foreground before the key was pressed.
      onToolEnd: () => Date.now() - 90_000,
    };
    const pre = fake.hooks.get('/hook/preToolUse');
    if (!pre) throw new Error('the provider registered no /hook/preToolUse handler');
    await pre(turn, { session_id: SESSION_ID, tool_name: 'Bash', tool_input: SMOKE_TEST, tool_use_id: 'toolu_13' });
    expect(started).toEqual(['toolu_13']);

    postToolUse('toolu_13', SMOKE_TEST, MOVED_BY_USER, 'Bash', turn);

    const [task] = taskTracker.getTasks(KEY);
    expect(task).toMatchObject({ id: 'toolu_13', taskType: 'local_bash' });
    expect(Date.now() - task.startedAt).toBeGreaterThanOrEqual(90_000);
  });

  it("isn't noted twice when the call comes in again after a restart", async () => {
    seedLog();
    const shown = vi.fn();
    const pre = fake.hooks.get('/hook/preToolUse')!;
    await pre(
      { sessionKey: KEY, options: { onToolStart: shown }, onToolStart: () => false },
      { session_id: SESSION_ID, tool_name: 'Bash', tool_input: { ...SMOKE_TEST, run_in_background: true }, tool_use_id: 'toolu_15' },
    );
    await Promise.resolve();

    expect(shown).not.toHaveBeenCalled();
    expect(taskTracker.getTasks(KEY)).toEqual([]);
  });

  it('counts from now when nothing noted the start', () => {
    seedLog();
    postToolUse('toolu_14', SMOKE_TEST, MOVED_BY_USER);

    const [task] = taskTracker.getTasks(KEY);
    expect(task).toMatchObject({ id: 'toolu_14', taskType: 'local_bash' });
    expect(Date.now() - task.startedAt).toBeLessThan(5_000);
  });
});

describe("the turn log's result for a Bash call that went to the background", () => {
  /** Deliver the hook with a turn that records what the live log is told. */
  async function resultShown(toolUseId: string, toolInput: Record<string, unknown>, toolResponse: unknown): Promise<string | undefined> {
    const results: { content: string }[] = [];
    postToolUse(toolUseId, toolInput, toolResponse, 'Bash', {
      sessionKey: KEY,
      options: { onToolResult: (event: { content: string }) => { results.push(event); } },
    });
    // The hook hands the event over on a microtask.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return results[0]?.content;
  }

  it('says the call runs in the background, not that it finished with no output', async () => {
    armBackgroundTask('toolu_30');
    const shown = await resultShown('toolu_30', { command: 'npm test', run_in_background: true }, {
      stdout: '', stderr: '', interrupted: false, isImage: false, backgroundTaskId: 'b7zz2',
    });
    expect(shown).toBe('Running in the background (/tasks to manage)');
  });

  it('says the same for a call moved to the background at the cap, in place of its output so far', async () => {
    const shown = await resultShown('toolu_31', SMOKE_TEST, { ...MOVED_TO_BACKGROUND, stdout: '> smoke\nstarting...' });
    expect(shown).toBe('Running in the background (/tasks to manage)');
  });

  it('shows a foreground call its output as before', async () => {
    const shown = await resultShown('toolu_32', SMOKE_TEST, {
      stdout: 'all green', stderr: '', interrupted: false, isImage: false,
    });
    expect(shown).toBe('all green');
  });
});

describe('a background task claude stops', () => {
  it('stops counting a call moved to the background once TaskStop names its id', () => {
    seedLog();
    postToolUse('toolu_13', SMOKE_TEST, MOVED_TO_BACKGROUND);
    expect(taskTracker.getBackgroundedCount(KEY)).toBe(1);

    postToolUse('toolu_14', { task_id: 'bqf7xbwkd' }, { message: 'Successfully stopped task: bqf7xbwkd' }, 'TaskStop');

    expect(taskTracker.getBackgroundedCount(KEY)).toBe(0);
    expect(_inspectCard(KEY)?.text).toContain('Backgrounded stopped: Run the full smoke test before the release (10m 0s)');
  });

  it('stops counting a run_in_background call, whose id arrives when the call returns', () => {
    armBackgroundTask('toolu_15');
    postToolUse('toolu_15', { command: 'npm test', run_in_background: true }, {
      stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: 'b7zz1',
    });
    expect(taskTracker.getBackgroundedCount(KEY)).toBe(1);

    postToolUse('toolu_16', { task_id: 'b7zz1' }, { message: 'Successfully stopped task: b7zz1' }, 'TaskStop');
    expect(taskTracker.getBackgroundedCount(KEY)).toBe(0);
  });

  it('retires a task stopped in a turn claude started itself, where the hook has no turn UI', () => {
    seedLog();
    postToolUse('toolu_17', SMOKE_TEST, MOVED_TO_BACKGROUND);

    postToolUse('toolu_18', { task_id: 'bqf7xbwkd' }, {}, 'TaskStop', { sessionKey: KEY, options: {}, selfStarted: true });
    expect(taskTracker.getBackgroundedCount(KEY)).toBe(0);
  });

  it('leaves the count alone for a TaskStop on a task it never armed', () => {
    seedLog();
    postToolUse('toolu_19', SMOKE_TEST, MOVED_TO_BACKGROUND);

    postToolUse('toolu_20', { task_id: 'someone-elses' }, {}, 'TaskStop');
    expect(taskTracker.getBackgroundedCount(KEY)).toBe(1);
  });
});

describe("a subagent's own background command", () => {
  const AGENT = 'a27f558c2825003d4';
  const COMMAND = { command: 'npm run build', description: 'Build it', run_in_background: true };

  /** The PreToolUse hook of a call in our turn; with `agentId`, of one the subagent makes. */
  async function preToolUse(toolUseId: string, toolName: string, toolInput: Record<string, unknown>, agentId?: string): Promise<void> {
    await fake.hooks.get('/hook/preToolUse')!(
      { sessionKey: KEY, options: {} },
      { session_id: SESSION_ID, tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId, ...(agentId ? { agent_id: agentId } : {}) },
    );
  }

  const notice = (taskId: string, toolUseId: string, status: string) =>
    `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>${status}</status>\n<summary>over</summary>\n</task-notification>`;

  /** The queue's record of a notice, all a session's log has of one that goes to a subagent. */
  function appendQueued(content: string, operation = 'enqueue'): void {
    fs.appendFileSync(logPath(), JSON.stringify({ type: 'queue-operation', operation, sessionId: SESSION_ID, content }) + '\n');
  }

  const running = () => taskTracker.getTasks(KEY).map((task) => task.id);

  it('stops counting when its notice is queued for the subagent', async () => {
    seedLog();
    await preToolUse('toolu_agent', 'Agent', { description: 'Split the pages' });
    await preToolUse('toolu_cmd', 'Bash', COMMAND, AGENT);
    expect(running()).toEqual(['toolu_agent', 'toolu_cmd']);

    appendQueued(notice('b3nwytass', 'toolu_cmd', 'completed'));
    appendQueued(notice('b3nwytass', 'toolu_cmd', 'completed'), 'remove');
    markTurnEnd(KEY);
    expect(running()).toEqual(['toolu_agent']);
  });

  it('stops counting one moved to the background at the cap', () => {
    seedLog();
    fake.hooks.get('/hook/postToolUse')!({ sessionKey: KEY, options: {} }, {
      session_id: SESSION_ID, tool_name: 'Bash', tool_input: SMOKE_TEST, tool_use_id: 'toolu_cap',
      tool_response: MOVED_TO_BACKGROUND, agent_id: AGENT,
    });
    expect(running()).toEqual(['toolu_cap']);

    appendQueued(notice('bqf7xbwkd', 'toolu_cap', 'completed'));
    markTurnEnd(KEY);
    expect(running()).toEqual([]);
  });

  it("leaves a task of the chat's own claude to the notice its turn gets", async () => {
    seedLog();
    await preToolUse('toolu_own', 'Bash', COMMAND);
    appendQueued(notice('b1', 'toolu_own', 'completed'));
    markTurnEnd(KEY);
    expect(running()).toEqual(['toolu_own']);
  });

  it('goes with a subagent that is stopped, and outlives one that reports', async () => {
    seedLog();
    await preToolUse('toolu_agent', 'Agent', { description: 'Split the pages' });
    await preToolUse('toolu_cmd', 'Bash', COMMAND, AGENT);
    await preToolUse('toolu_other', 'Bash', COMMAND, 'a42c2f89b3a72d037');
    await preToolUse('toolu_agent2', 'Agent', { description: 'Split the rest' });

    const append = (prompt: string) => fs.appendFileSync(logPath(), JSON.stringify({
      type: 'attachment', attachment: { type: 'queued_command', prompt, origin: { kind: 'task-notification' } },
    }) + '\n');
    append(notice('a42c2f89b3a72d037', 'toolu_agent2', 'completed'));
    append(notice(AGENT, 'toolu_agent', 'killed'));
    markTurnEnd(KEY);
    expect(running()).toEqual(['toolu_other']);
  });

  it('goes with a subagent claude waited on, once the call returns', async () => {
    seedLog();
    await preToolUse('toolu_agent', 'Agent', { description: 'Split the pages' });
    await preToolUse('toolu_cmd', 'Bash', COMMAND, AGENT);
    postToolUse('toolu_agent', { description: 'Split the pages' }, { status: 'completed', agentId: AGENT }, 'Agent');
    expect(running()).toEqual([]);
  });
});

describe('a Monitor', () => {
  /** Arm a Monitor and return from its call, the way claude does. */
  function startMonitor(toolUseId: string, taskId: string): void {
    seedLog();
    onAsyncToolArmed('monitor', KEY, process.cwd(), SESSION_ID, 'Wait for the gate run', toolUseId);
    postToolUse(toolUseId, { description: 'Wait for the gate run', timeout_ms: 540000 }, {
      taskId, timeoutMs: 540000, persistent: false,
    }, 'Monitor');
    expect(taskTracker.hasActiveMonitor(KEY)).toBe(true);
  }

  it('stops counting once it expires', () => {
    startMonitor('toolu_40', 'bguhtq3vf');

    fs.appendFileSync(logPath(), JSON.stringify({
      type: 'user',
      origin: { kind: 'task-notification', producer: 'session-task' },
      message: {
        role: 'user',
        content: '<task-notification>\n<task-id>bguhtq3vf</task-id>\n' +
          '<summary>Monitor event: "Wait for the gate run"</summary>\n' +
          '<event>[Monitor expired after 9m with no events delivered. Re-arm it if you still need the watch.]</event>\n' +
          '</task-notification>',
      },
    }) + '\n');
    markTurnEnd(KEY);

    expect(taskTracker.hasActiveMonitor(KEY)).toBe(false);
    expect(taskTracker.getBackgroundedCount(KEY)).toBe(0);
    expect(_inspectCard(KEY)?.running).toBe(0);
  });

  it('stops counting once TaskStop names it', () => {
    startMonitor('toolu_41', 'b5chgjau3');

    postToolUse('toolu_42', { task_id: 'b5chgjau3' }, { message: 'Successfully stopped task: b5chgjau3' }, 'TaskStop');

    expect(taskTracker.hasActiveMonitor(KEY)).toBe(false);
  });
});

describe('a claude that exits', () => {
  it('stops counting the background tasks of a claude that exits on its own', () => {
    const provider = new PtyProvider();
    const term = spawnSession(provider);
    armBackgroundTask('toolu_01');
    expect(taskTracker.getBackgroundedCount(KEY)).toBe(1);

    term.exit();

    expect(taskTracker.getBackgroundedCount(KEY)).toBe(0);
    expect(provider.getSessionPid(KEY)).toBeUndefined();
  });

  it('leaves the replacement session alone when a killed claude exits late', () => {
    const provider = new PtyProvider();
    const first = spawnSession(provider);
    provider.clearConversation(KEY);
    spawnSession(provider);
    armBackgroundTask('toolu_02');

    // /clear killed the first claude; its exit only lands now, after the
    // replacement is up and has a task running.
    first.exit();

    expect(taskTracker.getBackgroundedCount(KEY)).toBe(1);
    expect(provider.getSessionPid(KEY)).toBe(4242);
  });
});

describe('an MCP call that runs long', () => {
  it("isn't moved to the background before it would time out, so a question keeps its turn", async () => {
    const { questionTimeoutMs } = await import('../../src/claude/ask-user.js');
    spawnSession(new PtyProvider());
    const env = fake.envs.at(-1)!;

    // Claude moves a call aside after 120s unless told otherwise, and a
    // question waits for up to its own timeout.
    expect(Number(env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS)).toBeGreaterThan(questionTimeoutMs());
    expect(env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS).toBe(env.MCP_TOOL_TIMEOUT);
  });
});

describe('a shutdown', () => {
  it('hangs up every claude and waits for it to go', async () => {
    const provider = new PtyProvider();
    const term = spawnSession(provider);
    let closed = false;
    const closing = provider.closeAll(1000).then(() => { closed = true; });

    expect(term.signals).toEqual(['SIGHUP']);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);

    term.exit(129);
    await closing;
    expect(term.signals).toEqual(['SIGHUP']);
    expect(provider.getSessionPid(KEY)).toBeUndefined();
  });

  it('kills a claude still running once the wait is up', async () => {
    const provider = new PtyProvider();
    const term = spawnSession(provider);
    await provider.closeAll(20);
    expect(term.signals).toEqual(['SIGHUP', 'SIGKILL']);
  });

  it("doesn't fail the turn it cuts short, and starts no claude after", async () => {
    const provider = new PtyProvider();
    const term = spawnSession(provider);
    const failTurn = vi.fn();
    const sessions = (provider as unknown as { sessions: Map<string, { endOfTurnRejector: unknown }> }).sessions;
    sessions.get(KEY)!.endOfTurnRejector = failTurn;

    const closing = provider.closeAll(1000);
    term.exit(129);
    await closing;

    // A turn cut short by the shutdown ends with the bot, not as an error in the chat.
    expect(failTurn).not.toHaveBeenCalled();
    expect(() => spawnSession(provider)).toThrow(/shutting down/);
  });
});
