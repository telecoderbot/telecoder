/** What Claude's log says about a tool call that messages from the chat went with. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { midTurnNote, stepState } from '../../src/claude/mid-turn-messages.js';
import { claudeLog } from '../helpers/claude-log.js';

const NOTE = midTurnNote(['use main']);

describe('a tool call in the log', () => {
  let log: ReturnType<typeof claudeLog>;
  const state = (toolUseId = 't1') => stepState({ log: log.file, toolUseId });

  beforeEach(() => { log = claudeLog(); });
  afterEach(() => log.remove());

  it('is open until its result is in, and then says whether the message came with it', () => {
    log.calls('t1');
    expect(state()).toBe('open');
    log.ends('t1');
    expect(state()).toBe('over');
    log.says('done');
    expect(state()).toBe('missed');

    log.calls('t2');
    log.ends('t2', NOTE);
    expect(state('t2')).toBe('carried');
    log.says('on main now');
    expect(state('t2')).toBe('carried');
  });

  it("isn't taken for missed when a call alongside it is done", () => {
    log.calls('t1', 'msg_1');
    log.calls('t2', 'msg_1');
    log.ends('t1');
    log.calls('t3', 'msg_1');
    log.ends('t2');
    expect(state()).toBe('over');
    expect(state('t3')).toBe('open');
  });

  it('was missed when the turn was stopped right after it', () => {
    log.calls('t1');
    log.ends('t1');
    log.add({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
    expect(state()).toBe('missed');
  });

  it("doesn't take another hook's words, or a call that quotes the note, for the message", () => {
    log.add({ type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: `grep "${NOTE}"` } }] } });
    log.ends('t1', 'Remember to run the linter.');
    log.says('done');
    expect(state()).toBe('missed');
  });

  it('is found a long way back, as after a while without a bot', () => {
    log.calls('t1');
    log.ends('t1', NOTE);
    for (let i = 0; i < 40; i++) log.says(`${i} ${'x'.repeat(20_000)}`);
    expect(state()).toBe('carried');
  });

  it("can't be told anything about when it isn't in there", () => {
    log.says('hello');
    expect(state('t9')).toBeUndefined();
    expect(stepState({ log: `${log.file}.gone`, toolUseId: 't1' })).toBeUndefined();
    expect(stepState({ log: '', toolUseId: '' })).toBeUndefined();
  });
});
