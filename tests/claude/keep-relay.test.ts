/**
 * The monitor relay over a restart of the bot, with the claude still running:
 * the next bot knows the tasks and the card, and reads on in the log from where
 * the last one stopped.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as realOs from 'os';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
});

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

it('keeps a pending wake-up', async () => {
  const before = await freshBot();
  before.noteSessionCrons(KEY, [{}]);
  const kept = JSON.parse(JSON.stringify(before.wakeupsToKeep(KEY)));
  const after = await freshBot();
  expect(after.hasPendingWakeup(KEY)).toBe(false);
  after.restoreWakeups(KEY, kept);
  expect(after.hasPendingWakeup(KEY)).toBe(true);
});
