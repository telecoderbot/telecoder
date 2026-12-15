import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as realOs from 'os';

// The relay watches sessionJsonlPath(), which resolves under os.homedir();
// point it at a scratch dir so the test never touches the real ~/.claude.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
});

const {
  onAsyncToolArmed,
  markTurnEnd,
  teardown,
  classifyAsyncTool,
  movedToBackground,
  onSessionSwitched,
  noteClaudeTaskId,
  onAsyncToolReturned,
  subagentOutcome,
} = await import('../../src/claude/monitor-relay.js');
const { taskTracker } = await import('../../src/telegram/task-tracker.js');
const { _inspectCard } = await import('../../src/telegram/background-activity-card.js');

const CWD = '/home/someone/dev/telecoder';
const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SESSION_KEY = '12345';
let home: string;

function logPath(): string {
  return path.join(home, '.claude', 'projects', CWD.replace(/\//g, '-'), `${SESSION_ID}.jsonl`);
}

/** Create the session log so the relay's watcher has something to attach to. */
function seedLog(): void {
  const file = logPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
}

function appendNotification(toolUseId: string, status: string): void {
  const text =
    '<task-notification>' +
    '<task-id>task_1</task-id>' +
    `<tool-use-id>${toolUseId}</tool-use-id>` +
    `<status>${status}</status>` +
    '<summary>all done</summary>' +
    '</task-notification>';
  const rec = {
    type: 'user',
    origin: { kind: 'task-notification' },
    message: { role: 'user', content: [{ type: 'text', text }] },
  };
  fs.appendFileSync(logPath(), JSON.stringify(rec) + '\n');
}

/**
 * Something claude folded into a turn already running, as the session log
 * records it: no user record, only a `queued_command` attachment on that turn.
 * A task notification arrives this way, and so does a message from a peer
 * session.
 */
function appendAbsorbed(prompt: string, from: 'task' | 'peer' = 'task'): void {
  const rec = {
    type: 'attachment',
    attachment: {
      type: 'queued_command',
      prompt,
      ...(from === 'task'
        ? { commandMode: 'task-notification', origin: { kind: 'task-notification', producer: 'session-task' } }
        : { commandMode: 'prompt', origin: { kind: 'peer', name: 'sjs-ops-3e' } }),
    },
  };
  fs.appendFileSync(logPath(), JSON.stringify(rec) + '\n');
}

function appendAbsorbedCompletion(toolUseId: string, status: string): void {
  appendAbsorbed(
    '<task-notification>\n' +
    '<task-id>bqzciinde</task-id>\n' +
    `<tool-use-id>${toolUseId}</tool-use-id>\n` +
    '<output-file>/tmp/tasks/bqzciinde.output</output-file>\n' +
    `<status>${status}</status>\n` +
    '<summary>Background command "Watch CI" completed (exit code 0)</summary>\n' +
    '</task-notification>',
  );
}

function arm(kind: Parameters<typeof onAsyncToolArmed>[0], description: string, toolUseId?: string): void {
  onAsyncToolArmed(kind, SESSION_KEY, CWD, SESSION_ID, description, toolUseId);
}

beforeAll(() => {
  home = fs.mkdtempSync(path.join(realOs.tmpdir(), 'telecoder-relay-'));
  process.env.TELECODER_TEST_HOME = home;
});

afterAll(() => {
  delete process.env.TELECODER_TEST_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

afterEach(() => {
  // Closes the fs watcher and clears both the relay state and the tracker.
  teardown(SESSION_KEY);
});

describe('classifyAsyncTool', () => {
  it('classifies each backgrounded tool family', () => {
    expect(classifyAsyncTool('Monitor', {})).toBe('monitor');
    expect(classifyAsyncTool('Workflow', { name: 'audit' })).toBe('workflow');
    expect(classifyAsyncTool('Task', {})).toBe('subagent');
    expect(classifyAsyncTool('Agent', {})).toBe('subagent');
  });

  it('treats Bash as async only when explicitly backgrounded', () => {
    expect(classifyAsyncTool('Bash', { run_in_background: true })).toBe('bash_background');
    expect(classifyAsyncTool('Bash', { run_in_background: false })).toBeNull();
    expect(classifyAsyncTool('Bash', {})).toBeNull();
    // Guard against a truthy-but-not-true value being read as opt-in.
    expect(classifyAsyncTool('Bash', { run_in_background: 'yes' })).toBeNull();
  });

  it('returns null for synchronous tools', () => {
    for (const name of ['Read', 'Edit', 'Write', 'Grep', 'TaskOutput', 'monitor']) {
      expect(classifyAsyncTool(name, {})).toBeNull();
    }
  });
});

describe('movedToBackground', () => {
  // What claude answers a Bash call with when it ran into the foreground cap.
  const moved = {
    stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false,
    backgroundTaskId: 'bqf7xbwkd', timedOutAfterMs: 600000,
  };

  it('spots a plain Bash call that claude moved to the background', () => {
    expect(movedToBackground('Bash', { command: 'npm run smoke', timeout: 600000 }, moved)).toBe(true);
  });

  it('leaves a run_in_background call to PreToolUse, which already armed it', () => {
    expect(movedToBackground('Bash', { command: 'npm test', run_in_background: true }, moved)).toBe(false);
  });

  it('ignores a call that finished in the foreground', () => {
    expect(movedToBackground('Bash', { command: 'ls' }, { stdout: 'a\nb', stderr: '', interrupted: false })).toBe(false);
  });

  it('ignores other tools and responses that are not objects', () => {
    expect(movedToBackground('Read', { file_path: '/x' }, moved)).toBe(false);
    expect(movedToBackground('Bash', { command: 'ls' }, 'bqf7xbwkd')).toBe(false);
    expect(movedToBackground('Bash', { command: 'ls' }, null)).toBe(false);
  });
});

describe('task tracking', () => {
  it('registers an armed task with the tracker', () => {
    seedLog();
    arm('subagent', 'review the diff', 'toolu_01');

    const tasks = taskTracker.getTasks(SESSION_KEY);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: 'toolu_01',
      toolUseId: 'toolu_01',
      description: 'review the diff',
      taskType: 'local_agent',
    });
  });

  it('registers even though no bot is configured to receive the armed message', () => {
    seedLog();
    arm('monitor', 'watch the deploy', 'toolu_02');

    // setMonitorRelayBot was never called, so the card never reaches
    // Telegram. The task must still be tracked — that is the whole point of
    // registering before the Telegram round-trip.
    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(1);
  });

  it('puts the armed task on the background card', () => {
    seedLog();
    arm('subagent', 'review the diff', 'toolu_0a');

    const card = _inspectCard(SESSION_KEY);
    expect(card?.running).toBe(1);
    expect(card?.text).toContain('review the diff');
  });

  it('takes the task off the card when its completion lands', () => {
    seedLog();
    arm('bash_background', 'npm run build', 'toolu_0b');
    expect(_inspectCard(SESSION_KEY)?.running).toBe(1);

    appendNotification('toolu_0b', 'completed');
    markTurnEnd(SESSION_KEY);

    // markTurnEnd also seals the card, so the running list is what carries
    // over — and this task is done, so nothing should.
    expect(_inspectCard(SESSION_KEY)?.running).toBe(0);
  });

  it('takes a subagent claude waited on off the card when its call returns', () => {
    seedLog();
    arm('subagent', 'read the docs', 'toolu_0c');
    arm('subagent', 'run in the background', 'toolu_0d');

    // A foreground call returns once the agent is done; no task-notification follows.
    expect(subagentOutcome({ status: 'completed', agentId: 'a1' })).toBe('completed');
    expect(onAsyncToolReturned(SESSION_KEY, 'toolu_0c', 'completed')).toBe(true);

    expect(taskTracker.getTasks(SESSION_KEY).map((t) => t.toolUseId)).toEqual(['toolu_0d']);
    expect(_inspectCard(SESSION_KEY)?.running).toBe(1);
    expect(onAsyncToolReturned(SESSION_KEY, 'toolu_0c', 'completed')).toBe(false);
  });

  it('keeps a subagent running when its call only launched it', () => {
    expect(subagentOutcome({ status: 'async_launched', agentId: 'a1' })).toBe('running');
    expect(subagentOutcome({ status: 'remote_launched' })).toBe('running');
    expect(subagentOutcome({ status: 'teammate_spawned' })).toBe('running');
    expect(subagentOutcome('plain text')).toBe('running');
    expect(subagentOutcome(undefined)).toBe('running');
  });

  it('maps each kind onto the bucket /tasks groups by', () => {
    seedLog();
    arm('monitor', 'm', 'toolu_m');
    arm('bash_background', 'b', 'toolu_b');
    arm('subagent', 's', 'toolu_s');
    arm('workflow', 'w', 'toolu_w');

    const byId = new Map(taskTracker.getTasks(SESSION_KEY).map((t) => [t.id, t.taskType]));
    expect(byId.get('toolu_m')).toBe('monitor_mcp');
    expect(byId.get('toolu_b')).toBe('local_bash');
    expect(byId.get('toolu_s')).toBe('local_agent');
    expect(byId.get('toolu_w')).toBe('local_workflow');
  });

  it('counts armed tasks as backgrounded so the footer picks them up', () => {
    seedLog();
    arm('bash_background', 'npm run build', 'toolu_03');
    expect(taskTracker.getBackgroundedCount(SESSION_KEY)).toBe(1);
  });

  it('reports an active monitor to hasActiveMonitor', () => {
    seedLog();
    arm('monitor', 'tail the log', 'toolu_04');
    expect(taskTracker.hasActiveMonitor(SESSION_KEY)).toBe(true);
  });

  it('skips tasks with no tool_use_id rather than leaking a ghost entry', () => {
    seedLog();
    arm('subagent', 'untrackable', undefined);

    // Without a tool_use_id the terminal notification could never be matched,
    // so the entry would sit in /tasks as "running" forever.
    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(0);
  });

  it('drops the task when its completion notification lands', () => {
    seedLog();
    arm('bash_background', 'npm test', 'toolu_05');
    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(1);

    appendNotification('toolu_05', 'completed');
    markTurnEnd(SESSION_KEY); // drains the JSONL synchronously

    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(0);
  });

  it('drops the task on a failed completion too', () => {
    seedLog();
    arm('subagent', 'flaky agent', 'toolu_06');

    appendNotification('toolu_06', 'failed');
    markTurnEnd(SESSION_KEY);

    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(0);
  });

  it('leaves unrelated tasks alone when one completes', () => {
    seedLog();
    arm('subagent', 'first', 'toolu_07');
    arm('monitor', 'second', 'toolu_08');

    appendNotification('toolu_07', 'completed');
    markTurnEnd(SESSION_KEY);

    const remaining = taskTracker.getTasks(SESSION_KEY);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe('toolu_08');
  });

  it('drops the task when its completion is absorbed into a running turn', () => {
    seedLog();
    arm('bash_background', 'Watch CI', 'toolu_0c');

    appendAbsorbedCompletion('toolu_0c', 'completed');
    markTurnEnd(SESSION_KEY);

    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(0);
    expect(taskTracker.getBackgroundedCount(SESSION_KEY)).toBe(0);
    expect(_inspectCard(SESSION_KEY)?.running).toBe(0);
  });

  it('keeps a monitor running when one of its events is absorbed mid-turn', () => {
    seedLog();
    arm('monitor', 'CI gates', 'toolu_0d');

    // An event carries no status and no tool-use id: the monitor is still live.
    appendAbsorbed(
      '<task-notification>\n' +
      '<task-id>biflh7fuu</task-id>\n' +
      '<summary>Monitor event: "CI gates"</summary>\n' +
      '<event>gate 3 passed</event>\n' +
      '</task-notification>',
    );
    markTurnEnd(SESSION_KEY);

    expect(taskTracker.hasActiveMonitor(SESSION_KEY)).toBe(true);
  });

  // A Monitor whose timeout runs out gets one last notice, with neither a
  // status nor a tool-use id (2.1.332). Left unread, the Monitor stayed
  // "running" for good, and /botrebuild idle waited on it for hours.
  const expiry = (taskId: string) =>
    '<task-notification>\n' +
    `<task-id>${taskId}</task-id>\n` +
    '<summary>Monitor event: "Wait for the gate run to finish and show its result"</summary>\n' +
    '<event>[Monitor expired after 9m with no events delivered. Re-arm it if you still need the watch \u2014 and widen the filter if silence was unexpected.]</event>\n' +
    '</task-notification>';

  function appendUserNotification(text: string): void {
    const rec = {
      type: 'user',
      origin: { kind: 'task-notification', producer: 'session-task' },
      message: { role: 'user', content: text },
    };
    fs.appendFileSync(logPath(), JSON.stringify(rec) + '\n');
  }

  it('drops a monitor when it expires, matched by its claude task id', () => {
    seedLog();
    arm('monitor', 'Wait for the gate run', 'toolu_0f');
    noteClaudeTaskId(SESSION_KEY, 'toolu_0f', 'bguhtq3vf');

    appendUserNotification(expiry('bguhtq3vf'));
    markTurnEnd(SESSION_KEY);

    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(0);
    expect(taskTracker.hasActiveMonitor(SESSION_KEY)).toBe(false);
    expect(taskTracker.getBackgroundedCount(SESSION_KEY)).toBe(0);
    expect(_inspectCard(SESSION_KEY)?.running).toBe(0);
  });

  it('drops a monitor whose expiry is absorbed into a running turn', () => {
    seedLog();
    arm('monitor', 'Wait for the gate run', 'toolu_10');
    noteClaudeTaskId(SESSION_KEY, 'toolu_10', 'b5chgjau3');

    appendAbsorbed(expiry('b5chgjau3'));
    markTurnEnd(SESSION_KEY);

    expect(taskTracker.hasActiveMonitor(SESSION_KEY)).toBe(false);
  });

  it('drops a monitor that expires after delivering events too', () => {
    seedLog();
    arm('monitor', 'CI gates', 'toolu_13');
    noteClaudeTaskId(SESSION_KEY, 'toolu_13', 'bl0uryz1g');

    appendUserNotification(
      '<task-notification>\n<task-id>bl0uryz1g</task-id>\n' +
      '<summary>Monitor event: "CI gates"</summary>\n' +
      '<event>[Monitor expired after 10m with 3 events delivered. Re-arm it if you still need the watch.]</event>\n' +
      '</task-notification>',
    );
    markTurnEnd(SESSION_KEY);

    expect(taskTracker.hasActiveMonitor(SESSION_KEY)).toBe(false);
  });

  it('keeps a monitor running when another one expires', () => {
    seedLog();
    arm('monitor', 'first', 'toolu_11');
    noteClaudeTaskId(SESSION_KEY, 'toolu_11', 'bfirst111');
    arm('monitor', 'second', 'toolu_12');
    noteClaudeTaskId(SESSION_KEY, 'toolu_12', 'bsecond22');

    appendUserNotification(expiry('bfirst111'));
    markTurnEnd(SESSION_KEY);

    const remaining = taskTracker.getTasks(SESSION_KEY);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe('toolu_12');
  });

  it('ignores a peer message absorbed the same way', () => {
    seedLog();
    arm('bash_background', 'npm test', 'toolu_0e');

    appendAbsorbed(
      '<cross-session-message from-name="sjs-ops-3e">\n' +
      'Your toolu_0e run is still going, I will wait for it.\n' +
      '</cross-session-message>',
      'peer',
    );
    markTurnEnd(SESSION_KEY);

    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(1);
  });

  it('clears tracked tasks on teardown so a respawned session starts clean', () => {
    seedLog();
    arm('monitor', 'watch', 'toolu_09');
    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(1);

    teardown(SESSION_KEY);

    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(0);
  });
});

// Claude Code's own /clear, /resume and /branch move the running claude to
// another session. A background task outlives that, and reports in the log of
// the session its claude is in by then (measured on 2.1.332 with a /clear).
describe('a claude that changes session', () => {
  const NEXT_ID = '11111111-2222-3333-4444-555555555555';
  const nextLog = () => path.join(path.dirname(logPath()), `${NEXT_ID}.jsonl`);

  function completionRecord(toolUseId: string): string {
    const text = `<task-notification><task-id>task_1</task-id><tool-use-id>${toolUseId}</tool-use-id>`
      + '<status>completed</status><summary>all done</summary></task-notification>';
    return JSON.stringify({
      type: 'user',
      origin: { kind: 'task-notification' },
      message: { role: 'user', content: [{ type: 'text', text }] },
    }) + '\n';
  }

  afterEach(() => {
    fs.rmSync(nextLog(), { force: true });
  });

  it('keeps a task armed, and hears it finish in a log that was not there yet', async () => {
    seedLog();
    arm('bash_background', 'npm run build', 'toolu_s1');

    onSessionSwitched(SESSION_KEY, NEXT_ID);
    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(1);

    // A /clear's session has no log until its first record.
    fs.writeFileSync(nextLog(), completionRecord('toolu_s1'));
    await vi.waitFor(() => expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(0), { timeout: 3000 });
  });

  it('reads on from the end of a log that was already there, as a resumed one is', () => {
    seedLog();
    // An older run's notification, in the transcript being resumed.
    fs.writeFileSync(nextLog(), completionRecord('toolu_s2'));
    arm('bash_background', 'npm test', 'toolu_s2');

    onSessionSwitched(SESSION_KEY, NEXT_ID);
    markTurnEnd(SESSION_KEY);
    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(1);

    fs.appendFileSync(nextLog(), completionRecord('toolu_s2'));
    markTurnEnd(SESSION_KEY);
    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(0);
  });

  it('first reads what the session it leaves wrote last', () => {
    seedLog();
    arm('bash_background', 'npm run lint', 'toolu_s3');
    appendNotification('toolu_s3', 'completed');

    onSessionSwitched(SESSION_KEY, NEXT_ID);
    expect(taskTracker.getTasks(SESSION_KEY)).toHaveLength(0);
  });
});
