/**
 * How far one turn goes in a session's log.
 *
 * Claude goes straight on with turns of its own when a background task reports
 * back or a wake-up fires, so by the time a turn of the chat's is read there can
 * be another one behind it, above all when the bot was restarting when it ended.
 * The read of the reply and the live message find the same end.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
});

const { lastApiErrorIn, lastAssistantTurnText, readTurnInLog, readUserPrompts, sessionJsonlPath } =
  await import('../../src/claude/session-jsonl.js');
const { TurnProseReader } = await import('../../src/claude/pty-stream.js');

const CWD = '/home/someone/dev/telecoder';
const SESSION = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
let home: string;

const prompt = (text: string) => ({
  type: 'user', uuid: `u-${text}`, promptSource: 'typed', origin: { kind: 'human' }, message: { role: 'user', content: text },
});
const reply = (text: string) => ({
  type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'text', text }] },
});
const toolResult = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } };
const taskReport = {
  type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>done</task-notification>' },
};
const over = { type: 'system', subtype: 'turn_duration', durationMs: 1200 };
const interrupted = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } };
/** What Claude Code writes as the reply to a prompt that got none. */
const noReply = {
  type: 'assistant',
  message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'No response requested.' }] },
};
const apiError = {
  type: 'assistant', isApiErrorMessage: true,
  message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error: socket hang up' }] },
};

const lines = (records: unknown[]) => records.map((r) => `${JSON.stringify(r)}\n`).join('');

/** The log as it was when the turn's prompt went in, then with `after`. The turn, as both readers see it. */
function turnAfter(before: unknown[], after: unknown[], tail = '') {
  const file = sessionJsonlPath(CWD, SESSION);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines(before));
  const from = fs.statSync(file).size;
  fs.appendFileSync(file, lines(after) + tail);
  const reader = new TurnProseReader(file, from);
  reader.poll();
  const log = readTurnInLog(CWD, SESSION, from)!;
  return { log, reader, text: lastAssistantTurnText(log.upToEnd) };
}

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-turn-in-log-'));
  process.env.TELECODER_TEST_HOME = home;
});
afterAll(() => {
  delete process.env.TELECODER_TEST_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

const EARLIER = [prompt('before'), reply('An older answer.'), over];

describe('a turn in the log', () => {
  it.each([
    ['the record that closes it', over],
    ['the note that it was interrupted', interrupted],
  ])('goes up to %s, and what claude does next is not its', (_what, end) => {
    const { log, reader, text } = turnAfter(EARLIER, [
      prompt('do it'), reply('On it.'), toolResult, reply('Done.'), end,
      taskReport, reply('The build finished too.'), over,
    ]);

    expect(log.ended).toBe(true);
    expect(text).toBe('On it.\n\nDone.');
    expect(log.records).not.toContain('The build finished too.');
    expect(reader.ended).toBe(true);
    expect(reader.records).toEqual(['On it.', 'Done.']);
  });

  it("doesn't end with the turn before it, whose end was still to be written", () => {
    const { log, reader, text } = turnAfter(EARLIER.slice(0, 2), [over, prompt('do it'), reply('On it.')]);

    expect(log.ended).toBe(false);
    expect(reader.ended).toBe(false);
    expect(text).toBe('On it.');
  });

  it('goes on through a background task reporting back in the middle of it', () => {
    const { log, reader, text } = turnAfter(EARLIER, [prompt('do it'), reply('On it.'), taskReport, reply('Done.'), over]);

    expect(log.ended).toBe(true);
    expect(text).toBe('On it.\n\nDone.');
    expect(reader.records).toEqual(['On it.', 'Done.']);
  });

  it('has not ended while the line that ends it is half written', () => {
    const { log, reader } = turnAfter(EARLIER, [prompt('do it'), reply('Done.')], JSON.stringify(over).slice(0, -5));

    expect(log.ended).toBe(false);
    expect(reader.ended).toBe(false);
  });

  it('has nothing in a log that is shorter than it was at submit', () => {
    turnAfter(EARLIER, []);
    expect(readTurnInLog(CWD, SESSION, 1_000_000)).toMatchObject({ records: '', ended: false });
  });

  it('is undefined without a log', () => {
    expect(readTurnInLog(CWD, 'no-such-session', 0)).toBeUndefined();
  });
});

describe('the reply Claude Code files for a prompt that got none', () => {
  it("isn't something claude said", () => {
    const { reader, text } = turnAfter(EARLIER, [prompt('do it'), noReply]);

    expect(text).toBeUndefined();
    expect(reader.records).toEqual([]);
    // Nor an answer, in the list of prompts.
    expect(readUserPrompts(CWD, SESSION).at(-1)).toMatchObject({ text: 'do it', pending: true });
  });

  it("doesn't hide that the turn failed", () => {
    const { log } = turnAfter(EARLIER, [prompt('do it'), apiError, noReply]);

    expect(lastApiErrorIn(log.upToEnd)).toBe('API Error: socket hang up');
  });
});
