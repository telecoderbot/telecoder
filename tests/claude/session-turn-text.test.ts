import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as realOs from 'os';
import { vi } from 'vitest';

// sessionJsonlPath resolves under os.homedir(); point it at a scratch dir so the
// test never reads or writes the developer's real ~/.claude.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
});

const { commandReplyIn, describeLogTail, readCommandReplySince, readLastAssistantTurnText, readRecentExchanges, readTurnInLog, readUserPrompts } = await import('../../src/claude/session-jsonl.js');

const CWD = '/home/someone/dev/telecoder';
const SESSION = 'aaaaaaaa-bbbb-cccc-dddd-ffffffffffff';
let home: string;

function writeLog(records: unknown[]): void {
  const file = path.join(home, '.claude', 'projects', CWD.replace(/\//g, '-'), `${SESSION}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

const userPrompt = (uuid: string, text: string) => ({
  type: 'user', uuid, timestamp: '2026-08-24T10:00:00.000Z',
  promptSource: 'typed', origin: { kind: 'human' },
  message: { role: 'user', content: [{ type: 'text', text }] },
});
const assistant = (uuid: string, text: string) => ({
  type: 'assistant', uuid, timestamp: '2026-08-24T10:00:02.000Z',
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});
/**
 * A user record with no provenance fields: how Claude Code writes a note in the
 * user's place, and its record of a slash command and of what one printed.
 */
const unflagged = (uuid: string, content: string) => ({
  type: 'user', uuid, timestamp: '2026-08-24T10:00:01.000Z',
  message: { role: 'user', content },
});
const toolResult = (uuid: string) => ({
  type: 'user', uuid, timestamp: '2026-08-24T10:00:01.000Z',
  message: { role: 'user', content: [{ type: 'tool_result', text: 'ignored' }] },
});
/** What Claude Code writes when a background task reports in mid-turn. */
const taskNotification = (uuid: string, summary: string) => ({
  type: 'user', uuid, timestamp: '2026-08-24T10:00:03.000Z',
  promptSource: 'system', origin: { kind: 'task-notification' },
  message: {
    role: 'user',
    content: `<task-notification>\n<task-id>${uuid}</task-id>\n<status>completed</status>\n<summary>${summary}</summary>\n</task-notification>`,
  },
});

beforeAll(() => {
  home = fs.mkdtempSync(path.join(realOs.tmpdir(), 'telecoder-turntext-'));
  process.env.TELECODER_TEST_HOME = home;
});

afterAll(() => {
  delete process.env.TELECODER_TEST_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('readLastAssistantTurnText', () => {
  it('returns undefined when the session log is not on disk', () => {
    expect(readLastAssistantTurnText(CWD, 'no-such-session')).toBeUndefined();
  });

  it('joins every assistant block of the turn, not just the last one', () => {
    writeLog([
      userPrompt('u1', 'do the thing'),
      assistant('a1', 'starting'),
      toolResult('tr1'),
      assistant('a2', 'done'),
    ]);
    expect(readLastAssistantTurnText(CWD, SESSION)).toBe('starting\n\ndone');
  });

  it('slices at the last real prompt, dropping the previous turn', () => {
    writeLog([
      userPrompt('u1', 'first'),
      assistant('a1', 'first answer'),
      userPrompt('u2', 'second'),
      assistant('a2', 'second answer'),
    ]);
    expect(readLastAssistantTurnText(CWD, SESSION)).toBe('second answer');
  });

  it('keeps prose written before a mid-turn background task notification', () => {
    // The truncation bug: a task-notification is a *user*-role record carrying
    // real text, so boundary logic that only checks for prose slices the turn
    // there and hands back the tail alone.
    writeLog([
      userPrompt('u1', 'run the audit in the background and summarise'),
      assistant('a1', 'the long answer the user actually asked for'),
      taskNotification('n1', 'Agent "Audit" completed'),
      assistant('a2', 'and a note about the finished background task'),
    ]);
    expect(readLastAssistantTurnText(CWD, SESSION)).toBe(
      'the long answer the user actually asked for\n\nand a note about the finished background task',
    );
  });

  it('ignores a task notification recorded without origin metadata', () => {
    writeLog([
      userPrompt('u1', 'go'),
      assistant('a1', 'answer'),
      { ...taskNotification('n1', 'done'), origin: undefined },
      assistant('a2', 'tail'),
    ]);
    expect(readLastAssistantTurnText(CWD, SESSION)).toBe('answer\n\ntail');
  });

  it('ignores the local-command caveat a slash command writes', () => {
    writeLog([
      userPrompt('u0', 'earlier question'),
      assistant('a0', 'earlier answer'),
      {
        type: 'user', uuid: 'm1', timestamp: '2026-08-24T10:05:00.000Z', isMeta: true,
        message: { role: 'user', content: '<local-command-caveat>Caveat: …</local-command-caveat>' },
      },
      { ...userPrompt('u1', '/code-review'), promptSource: undefined },
      assistant('a1', 'review output'),
    ]);
    expect(readLastAssistantTurnText(CWD, SESSION)).toBe('review output');
  });

  it('still treats a plain prompt with no provenance fields as a boundary', () => {
    // Logs written by older Claude Code versions carry no origin/promptSource;
    // the denylist must leave them working exactly as before.
    writeLog([
      { type: 'user', uuid: 'u1', timestamp: '2026-08-24T10:00:00.000Z', message: { role: 'user', content: 'old-style prompt' } },
      assistant('a1', 'old-style answer'),
    ]);
    expect(readLastAssistantTurnText(CWD, SESSION)).toBe('old-style answer');
  });

  it('keeps what a turn wrote before it was stopped', () => {
    // A plan turned down, a permission refused or Esc: the note Claude Code
    // writes in the user's place closes the turn. It doesn't open another.
    writeLog([
      userPrompt('u1', 'earlier'), assistant('a1', 'Earlier answer.'),
      userPrompt('u2', 'plan it'), assistant('a2', 'Here is my plan.'),
      toolResult('tr1'),
      unflagged('n1', '[Request interrupted by user for tool use]'),
    ]);
    expect(readLastAssistantTurnText(CWD, SESSION)).toBe('Here is my plan.');

    writeLog([
      userPrompt('u1', 'go'), assistant('a1', 'Halfway there.'),
      { ...unflagged('n1', ''), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
    ]);
    expect(readLastAssistantTurnText(CWD, SESSION)).toBe('Halfway there.');
  });

  it('has nothing for a stopped turn that wrote nothing, not the reply before it', () => {
    writeLog([
      userPrompt('u1', 'earlier'), assistant('a1', 'Earlier answer.'),
      userPrompt('u2', 'plan it'),
      toolResult('tr1'),
      unflagged('n1', '[Request interrupted by user for tool use]'),
    ]);
    expect(readLastAssistantTurnText(CWD, SESSION)).toBeUndefined();
  });

  it('returns undefined when the turn produced no prose', () => {
    writeLog([userPrompt('u1', 'just run a tool'), toolResult('tr1')]);
    expect(readLastAssistantTurnText(CWD, SESSION)).toBeUndefined();
  });
});

describe('readRecentExchanges', () => {
  it('keeps one reply as one exchange when a background task reports in', () => {
    writeLog([
      userPrompt('u1', 'run the audit and summarise'),
      assistant('a1', 'first half'),
      taskNotification('n1', 'Agent "Audit" completed'),
      assistant('a2', 'second half'),
    ]);
    expect(readRecentExchanges(CWD, SESSION, 3)).toEqual([
      { user: 'run the audit and summarise', assistant: 'first half\n\nsecond half' },
    ]);
  });

  it('leaves a /compact out of the exchange after it', () => {
    writeLog([
      userPrompt('u1', 'one'), assistant('a1', 'r1'),
      unflagged('c1', '/compact'),
      unflagged('c2', '<command-name>/compact</command-name>\n<command-message>compact</command-message>'),
      unflagged('c3', '<local-command-stdout>Compacted</local-command-stdout>'),
      userPrompt('u2', 'two'), assistant('a2', 'r2'),
    ]);
    expect(readRecentExchanges(CWD, SESSION, 3)).toEqual([
      { user: 'one', assistant: 'r1' },
      { user: 'two', assistant: 'r2' },
    ]);
  });

  it('leaves out an interrupt note, keeping the interrupted prompt with the next', () => {
    writeLog([
      userPrompt('u1', 'do it this way'),
      toolResult('tr1'),
      unflagged('n1', '[Request interrupted by user for tool use]'),
      userPrompt('u2', 'no, the other way'), assistant('a1', 'Done.'),
    ]);
    expect(readRecentExchanges(CWD, SESSION, 3)).toEqual([
      { user: 'do it this way\n\nno, the other way', assistant: 'Done.' },
    ]);
  });

  it('keeps a command that was answered, so its reply stays its own exchange', () => {
    const review = '<command-name>/review</command-name>\n<command-args>high</command-args>';
    writeLog([
      userPrompt('u1', 'one'), assistant('a1', 'r1'),
      unflagged('c1', review),
      assistant('a2', 'Reviewed.'),
    ]);
    expect(readRecentExchanges(CWD, SESSION, 3)).toEqual([
      { user: 'one', assistant: 'r1' },
      { user: review, assistant: 'Reviewed.' },
    ]);
  });
});

describe('readUserPrompts', () => {
  it('keeps the trailing prompt that has no reply yet and flags it pending', () => {
    writeLog([
      userPrompt('u1', 'first question'),
      assistant('a1', 'first answer'),
      userPrompt('u2', 'still running'),
    ]);
    expect(readUserPrompts(CWD, SESSION)).toEqual([
      { text: 'first question', timestamp: '2026-08-24T10:00:00.000Z', pending: false, uuid: 'u1', line: 1, endLine: 2 },
      { text: 'still running', timestamp: '2026-08-24T10:00:00.000Z', pending: true, uuid: 'u2', line: 3, endLine: 3 },
    ]);
  });

  it('ignores tool results and records Claude Code injected itself', () => {
    writeLog([
      userPrompt('u1', 'run the audit and summarise'),
      assistant('a1', 'first half'),
      toolResult('tr1'),
      taskNotification('n1', 'Agent "Audit" completed'),
      assistant('a2', 'second half'),
    ]);
    expect(readUserPrompts(CWD, SESSION)).toEqual([
      { text: 'run the audit and summarise', timestamp: '2026-08-24T10:00:00.000Z', pending: false, uuid: 'u1', line: 1, endLine: 5 },
    ]);
  });

  it('keeps a prompt apart from the records before it that got no reply', () => {
    // What a /compact leaves: nothing answers these before the next prompt.
    writeLog([
      userPrompt('u1', 'one'), assistant('a1', 'r1'),
      unflagged('c1', '/compact'),
      unflagged('c2', '<command-name>/compact</command-name>'),
      unflagged('c3', '<local-command-stdout>Compacted</local-command-stdout>'),
      userPrompt('u2', 'two'), assistant('a2', 'r2'),
    ]);
    // What the command printed is gone already; the commands are the caller's to drop.
    expect(readUserPrompts(CWD, SESSION).map((p) => [p.text, p.pending])).toEqual([
      ['one', false],
      ['/compact', true],
      ['<command-name>/compact</command-name>', true],
      ['two', false],
    ]);
  });

  it('flags a prompt that was interrupted before any reply', () => {
    writeLog([
      userPrompt('u1', 'do it this way'),
      toolResult('tr1'),
      unflagged('n1', '[Request interrupted by user]'),
      userPrompt('u2', 'no, the other way'), assistant('a1', 'Done.'),
    ]);
    expect(readUserPrompts(CWD, SESSION).map((p) => [p.text, p.pending])).toEqual([
      ['do it this way', true],
      ['no, the other way', false],
    ]);
  });

  it("ends a prompt's exchange just before the next thing the user sent", () => {
    writeLog([
      userPrompt('u1', 'one'), assistant('a1', 'r1'),
      { type: 'system', subtype: 'turn_duration', uuid: 's1' },
      // Bookkeeping Claude Code writes ahead of the next prompt, with no id.
      { type: 'file-history-snapshot', messageId: 'u2' },
      userPrompt('u2', 'two'),
      toolResult('tr1'),
      unflagged('n1', '[Request interrupted by user]'),
      unflagged('c1', '/compact'),
      userPrompt('u3', 'three'), assistant('a3', 'r3'),
      { type: 'last-prompt' },
    ]);
    expect(readUserPrompts(CWD, SESSION).map((p) => [p.text, p.line, p.endLine])).toEqual([
      // Through the turn's last record, not the next prompt's snapshot.
      ['one', 1, 3],
      // The note it was interrupted with is part of its exchange; the /compact after isn't.
      ['two', 5, 7],
      ['/compact', 8, 8],
      // The file's last record, not the bookkeeping after it.
      ['three', 9, 10],
    ]);
  });

  it('returns nothing when the session log is not on disk', () => {
    expect(readUserPrompts(CWD, 'no-such-session')).toEqual([]);
  });
});

/**
 * A conversation after `/rewind`, in the shape measured on claude 2.1.326: the
 * log is append-only, so the turns taken back stay in the file, and the prompt
 * sent next follows the record the rewound prompt followed.
 */
describe('a rewound conversation', () => {
  const follows = <T extends object>(parentUuid: string, record: T): T & { parentUuid: string } => ({ ...record, parentUuid });
  const rewound = [
    follows('root', userPrompt('u1', 'first')),
    follows('u1', assistant('a1', 'one')),
    follows('a1', userPrompt('u2', 'second')), // gone back to before this
    follows('u2', assistant('a2', 'two')),
    follows('a2', userPrompt('u3', 'third')),
    follows('u3', assistant('a3', 'three')),
    follows('a1', userPrompt('u4', 'second, done differently')),
    follows('u4', assistant('a4', 'two again')),
  ];

  it('leaves the turns that were taken back out of /history', () => {
    writeLog(rewound);
    expect(readRecentExchanges(CWD, SESSION, 5)).toEqual([
      { user: 'first', assistant: 'one' },
      { user: 'second, done differently', assistant: 'two again' },
    ]);
  });

  it('leaves them out of /prompts, and ends the exchange before them where they began', () => {
    writeLog(rewound);
    // "first" ends at its reply on line 2. Ending it on line 6, the record
    // above the new prompt, would cut a branch that carries on from "three".
    expect(readUserPrompts(CWD, SESSION).map((p) => [p.text, p.line, p.endLine])).toEqual([
      ['first', 1, 2],
      ['second, done differently', 7, 8],
    ]);
  });

  it('follows a rewind made after a rewind', () => {
    writeLog([
      ...rewound,
      follows('root', userPrompt('u5', 'start over')),
    ]);
    expect(readUserPrompts(CWD, SESSION).map((p) => [p.text, p.pending])).toEqual([['start over', true]]);
  });

  it('drops a prompt stopped before any reply once another takes its place', () => {
    writeLog([
      follows('root', userPrompt('u1', 'first')),
      follows('u1', assistant('a1', 'one')),
      follows('a1', userPrompt('u2', 'stopped at once')),
      follows('a1', userPrompt('u3', 'sent instead')),
    ]);
    expect(readUserPrompts(CWD, SESSION).map((p) => p.text)).toEqual(['first', 'sent instead']);
  });

  it('follows a rewind to before the first prompt, which follows nothing', () => {
    writeLog([
      { ...userPrompt('u1', 'first'), parentUuid: null },
      follows('u1', assistant('a1', 'one')),
      follows('a1', userPrompt('u2', 'second')),
      { ...userPrompt('u3', 'first, again'), parentUuid: null },
    ]);
    expect(readUserPrompts(CWD, SESSION).map((p) => p.text)).toEqual(['first, again']);
  });

  it('keeps every prompt of a log that records no parents', () => {
    writeLog([userPrompt('u1', 'first'), assistant('a1', 'one'), userPrompt('u2', 'second')]);
    expect(readUserPrompts(CWD, SESSION).map((p) => p.text)).toEqual(['first', 'second']);
  });
});

describe('the reply to a command', () => {
  /** As the provider reads it: out of the records written since the command went in. */
  const replySince = (offset: number, session = SESSION) => {
    const log = readTurnInLog(CWD, session, offset);
    return log && commandReplyIn(log.records);
  };

  /** Write `before` as the log, then append `after`; returns the byte offset `after` starts at. */
  function logAround(before: unknown[], after: unknown[]): number {
    writeLog(before);
    const file = path.join(home, '.claude', 'projects', CWD.replace(/\//g, '-'), `${SESSION}.jsonl`);
    const offset = fs.statSync(file).size;
    fs.appendFileSync(file, after.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return offset;
  }

  const earlier = [userPrompt('u1', 'build edit_profile'), assistant('a1', 'I built `edit_profile`.')];
  /** How claude 2.1.310 logs a command whose output is display-only: `/mcp` closed with Esc. */
  const localCommand = (content: string) => ({ type: 'system', subtype: 'local_command', content, isMeta: false });
  const mcpCommand = '<command-name>/mcp</command-name>\n            <command-message>mcp</command-message>';

  it('answers a closed menu with what it printed, not with the reply before it', () => {
    const offset = logAround(earlier, [
      localCommand(mcpCommand),
      localCommand('<local-command-stdout>MCP dialog dismissed</local-command-stdout>'),
    ]);
    // The reader for prompts finds the reply before the command: the chat got
    // "I built `edit_profile`." again as /mcp's answer.
    expect(readLastAssistantTurnText(CWD, SESSION)).toBe('I built `edit_profile`.');
    expect(replySince(offset)).toBe('MCP dialog dismissed');
  });

  it('reads the output a command logs on user records instead', () => {
    // `/mcp`'s Reconnect, as logged by the same build.
    const offset = logAround(earlier, [
      { type: 'user', isMeta: true, message: { role: 'user', content: '<local-command-caveat>The command below…</local-command-caveat>' } },
      unflagged('u2', mcpCommand),
      unflagged('u3', '<local-command-stdout>Reconnected to sjs-dev.</local-command-stdout>'),
    ]);
    expect(replySince(offset)).toBe('Reconnected to sjs-dev.');
  });

  it("answers /context with Claude Code's markdown copy, its tables as lists", () => {
    // The three records claude 2.1.325 logged for /context in a live pty: the
    // command, the drawn report (⛁ grid and legend, ANSI-coloured), and the
    // same report as markdown on a meta user record.
    const fixture = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'context-command-2.1.325.jsonl'), 'utf-8')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const offset = logAround(earlier, fixture);
    const reply = replySince(offset)!;
    expect(reply).toMatch(/^## Context Usage\n/);
    expect(reply).toContain('**Tokens:** 35.9k / 1m (4%)');
    expect(reply).toContain('_Tokens · Percentage_\n- **System prompt:** 3.8k · 0.4%');
    expect(reply).toContain('- **Free space:** 931.1k · 93.1%');
    expect(reply).toContain('- **easel:** 1 · 1.2k');
    expect(reply).not.toMatch(/[⛁⛀⛶⛝]|\|/);
  });

  it('keeps a meta record that opens with a heading out of a command that printed nothing', () => {
    // A custom command's expanded prompt: meta, markdown, and no output of its own.
    const offset = logAround(earlier, [
      unflagged('u2', '<command-name>/plan-day</command-name>'),
      { type: 'user', isMeta: true, message: { role: 'user', content: '# Plan the day\n\nList what is due.' } },
    ]);
    expect(replySince(offset)).toBeUndefined();
  });

  it('answers a command that prompts the model with what the model said', () => {
    const offset = logAround(earlier, [
      unflagged('u2', '<command-name>/review</command-name>'),
      userPrompt('u3', 'Review the pending changes.'),
      assistant('a2', 'Looks good.'),
    ]);
    expect(replySince(offset)).toBe('Looks good.');
  });

  it('drops the colour codes a command\'s output can carry', () => {
    const offset = logAround(earlier, [
      localCommand('<local-command-stdout>\x1b[1mSet model\x1b[22m to opus</local-command-stdout>'),
    ]);
    expect(replySince(offset)).toBe('Set model to opus');
  });

  it('is undefined when the command wrote nothing worth showing', () => {
    const offset = logAround(earlier, [{ type: 'mode' }, { type: 'permission-mode' }]);
    expect(replySince(offset)).toBeUndefined();
  });

  it('reads nothing from a log that is shorter than it was at submit', () => {
    writeLog(earlier);
    expect(replySince(1_000_000)).toBeUndefined();
  });

  it('is undefined when the session log is not on disk', () => {
    expect(replySince(0, 'no-such-session')).toBeUndefined();
  });
});

// A command that moves claude to another session writes its records in that
// session's log: Claude Code's /clear, /resume and /branch (session-switch.ts).
describe('readCommandReplySince', () => {
  const at = (iso: string, rec: Record<string, unknown>) => ({ ...rec, timestamp: iso });
  const SUBMITTED = Date.parse('2026-12-04T11:56:10.000Z');
  const command = (name: string) =>
    ({ type: 'system', subtype: 'local_command', content: `<command-name>/${name}</command-name>` });
  const printed = (text: string) =>
    ({ type: 'system', subtype: 'local_command', content: `<local-command-stdout>${text}</local-command-stdout>` });

  it('answers a /branch with what it printed, past the conversation the new log was copied from', () => {
    // How 2.1.332 writes a branch: the copy keeps its records' own times.
    writeLog([
      at('2026-12-04T11:55:00.000Z', command('mcp')),
      at('2026-12-04T11:55:01.000Z', printed('MCP dialog dismissed')),
      at('2026-12-04T11:56:06.000Z', assistant('a1', 'Two')),
      { type: 'mode' },
      at('2026-12-04T11:56:15.727Z', command('branch')),
      at('2026-12-04T11:56:15.727Z', printed("Branched session. You're now in the new one.")),
    ]);
    expect(readCommandReplySince(CWD, SESSION, SUBMITTED)).toBe("Branched session. You're now in the new one.");
  });

  it('finds nothing to say for a /clear, which prints nothing', () => {
    writeLog([
      { type: 'mode' },
      at('2026-12-04T11:56:15.000Z', command('clear')),
      at('2026-12-04T11:56:15.000Z', printed('')),
    ]);
    expect(readCommandReplySince(CWD, SESSION, SUBMITTED)).toBeUndefined();
  });

  it('finds nothing in a resumed log, where every record is older than the command', () => {
    writeLog([
      at('2026-12-04T11:55:00.000Z', command('mcp')),
      at('2026-12-04T11:55:01.000Z', printed('MCP dialog dismissed')),
      at('2026-12-04T11:55:30.000Z', assistant('a1', 'one')),
    ]);
    expect(readCommandReplySince(CWD, SESSION, SUBMITTED)).toBeUndefined();
  });

  it('is undefined when the session log is not on disk', () => {
    expect(readCommandReplySince(CWD, 'no-such-session', 0)).toBeUndefined();
  });
});

describe('describeLogTail', () => {
  it('describes the last records without any of their text', () => {
    writeLog([
      userPrompt('u1', 'my secret question'),
      assistant('a1', 'my secret answer'),
      toolResult('tr1'),
    ]);
    const tail = describeLogTail(CWD, SESSION, 2);
    expect(tail).toHaveLength(2);
    expect(tail[0]).toContain('assistant text');
    expect(tail[1]).toContain('user tool_result');
    expect(tail.join('\n')).not.toContain('secret');
  });

  it('is empty when the session log is not on disk', () => {
    expect(describeLogTail(CWD, 'no-such-session', 8)).toEqual([]);
  });
});
