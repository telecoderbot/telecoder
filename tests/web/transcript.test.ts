import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { midTurnNote } from '../../src/claude/mid-turn-messages.js';
import { Transcript } from '../../src/web/transcript.js';
import { lines, reply, tool, toolResult, user } from './fixture.js';

const files: string[] = [];
afterEach(() => { for (const file of files.splice(0)) fs.rmSync(file, { force: true }); });

function transcriptOf(...records: object[]) {
  const file = path.join(os.tmpdir(), `telecoder-transcript-${process.pid}-${Date.now()}-${files.length}.jsonl`);
  files.push(file);
  fs.writeFileSync(file, lines(records));
  const transcript = new Transcript(file);
  const changes: number[] = [];
  transcript.onChange((from) => changes.push(from));
  return { file, transcript, changes, add: (...more: object[]) => fs.appendFileSync(file, lines(more)) };
}

const kinds = (transcript: Transcript) => transcript.items(0).map((item) => item.kind);

describe('Transcript', () => {
  it('shows prompts, replies and runs of tool calls', async () => {
    const { transcript } = transcriptOf(
      user('fix **it**'), reply('On **it**.'),
      tool('Bash', { command: 'npm test', description: 'Run the tests' }), toolResult('ok'), tool('Read', { file_path: '/a/b.ts' }), toolResult('x'),
      reply('Done.'),
    );
    await transcript.refresh();
    expect(kinds(transcript)).toEqual(['prompt', 'reply', 'tools', 'reply']);
    const [prompt, first, tools] = transcript.items(0);
    expect(prompt!.html).toBe('<p class="plain">fix **it**</p>');
    expect(first!.html).toBe('<p>On <strong>it</strong>.</p>');
    expect(tools!.tools).toEqual([{ name: 'Bash', detail: 'Run the tests' }, { name: 'Read', detail: '/a/b.ts' }]);
  });

  it('leaves out what the user never typed', async () => {
    const { transcript } = transcriptOf(
      user('hello<system-reminder>secret notes</system-reminder>'),
      user('<task-notification>x</task-notification>', { origin: { kind: 'task-notification' } }),
      user('caveat', { isMeta: true }),
      user('<command-name>/compact</command-name><command-message>compact</command-message><command-args>keep the plan</command-args>'),
      { type: 'system', subtype: 'compact_boundary', uuid: 'c' },
      user('[Request interrupted by user]'),
    );
    await transcript.refresh();
    expect(transcript.items(0).map((item) => [item.kind, item.html])).toEqual([
      ['prompt', '<p class="plain">hello</p>'],
      ['command', '<p class="plain">/compact keep the plan</p>'],
      ['note', '<p class="plain">Conversation compacted</p>'],
      ['note', '<p class="plain">Interrupted</p>'],
    ]);
  });

  it('shows what was sent while Claude worked, and a long one without the tags around it', async () => {
    const note = { type: 'attachment', uuid: 'note-1', attachment: { type: 'hook_additional_context', content: [midTurnNote(['stop', 'wrong branch'])] } };
    const other = { type: 'attachment', uuid: 'note-2', attachment: { type: 'hook_additional_context', content: ['Lint passed'] } };
    const { transcript } = transcriptOf(user('<pasted_content id="1">\na\nb\n</pasted_content id="1">'), tool('Bash', { command: 'x' }), note, other, reply('Stopped.'));
    await transcript.refresh();
    expect(transcript.items(0).map((item) => [item.kind, item.html?.replace(/<[^>]+>/g, '')])).toEqual([
      ['prompt', 'a\nb'], ['tools', undefined], ['prompt', 'stop\n\nwrong branch'], ['reply', 'Stopped.'],
    ]);
  });

  it('reads only what was added, and says from where on things changed', async () => {
    const { transcript, changes, add } = transcriptOf(user('a'), tool('Bash', { command: 'ls' }));
    await transcript.refresh();
    add(tool('Bash', { command: 'pwd' }));
    await transcript.refresh();
    expect(transcript.items(1)[0]!.tools).toHaveLength(2);
    add(reply('b'));
    await transcript.refresh();
    await transcript.refresh();
    expect(changes).toEqual([0, 1, 2]);
  });

  it('waits for the end of a line that is still being written, also inside a character', async () => {
    const { transcript, file } = transcriptOf(user('a'));
    await transcript.refresh();
    const line = Buffer.from(lines([reply('é')]));
    const cut = line.indexOf(Buffer.from('é')) + 1;
    fs.appendFileSync(file, line.subarray(0, cut));
    await transcript.refresh();
    expect(transcript.length).toBe(1);
    fs.appendFileSync(file, line.subarray(cut));
    await transcript.refresh();
    expect(transcript.items(1)[0]!.html).toBe('<p>é</p>');
  });

  it('drops what a rewind took back', async () => {
    const { transcript, changes, add } = transcriptOf(
      user('a', { parentUuid: null }), reply('b'), user('c', { parentUuid: 'b' }), reply('d'));
    await transcript.refresh();
    add(user('e', { parentUuid: 'b' }));
    await transcript.refresh();
    expect(transcript.items(0).map((item) => item.html)).toEqual(['<p class="plain">a</p>', '<p>b</p>', '<p class="plain">e</p>']);
    expect(changes.at(-1)).toBe(2);
  });

  it('starts over when the file became another one, and says when there is none', async () => {
    const { transcript, file } = transcriptOf(user('a'), reply('b'));
    await transcript.refresh();
    fs.writeFileSync(file, lines([user('z')]));
    await transcript.refresh();
    expect(transcript.items(0).map((item) => item.html)).toEqual(['<p class="plain">z</p>']);
    const none = new Transcript(`${file}.none`);
    await none.refresh();
    expect(none.missing).toBe(true);
  });

  it('shows the answers to questions, and nothing for one that got none', async () => {
    const asks = (id: string, name: string, input: object) =>
      ({ type: 'assistant', uuid: `ask-${id}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
    const result = (id: string, text: string, extra: object = {}) =>
      ({ type: 'user', uuid: `result-${id}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] }, ...extra });
    const ASK = 'mcp__telecoder-tools__telecoder_ask_user';
    const { transcript, changes, add } = transcriptOf(
      asks('1', ASK, { question: 'Pick a <fruit>', options: [] }), result('1', 'User selected: Pear'),
      asks('2', ASK, { questions: [] }), result('2', 'User answered:\n1. Color? → Teal\n2. Why? → in their own words: it is\n   calm'),
      asks('3', 'AskUserQuestion', { questions: [] }), result('3', 'The user answered: …', { toolUseResult: { answers: { 'Which?': 'Kiwi' } } }),
      asks('4', ASK, { question: 'Late?' }), result('4', 'User did not respond within 10 minutes. Proceed using your best judgment or ask again.'),
      asks('5', ASK, { question: 'More?' }),
    );
    await transcript.refresh();
    const answers = () => transcript.items(0).filter((item) => item.kind === 'answer').map((item) => item.html);
    expect(answers()).toEqual([
      '<p class="asked">Pick a &lt;fruit&gt;</p><p class="plain">Pear</p>',
      '<p class="asked">Color?</p><p class="plain">Teal</p><p class="asked">Why?</p><p class="plain">it is\ncalm</p>',
      '<p class="asked">Which?</p><p class="plain">Kiwi</p>',
    ]);
    const { length } = transcript;
    add(result('5', 'User answered in their own words: no'));
    await transcript.refresh();
    expect(answers()).toHaveLength(4);
    expect(changes.at(-1)).toBe(length);
  });

  it('keeps what the last reply ran on, and how full that made the conversation', async () => {
    const usage = (tokens: number) => ({ input_tokens: 2, cache_read_input_tokens: tokens, cache_creation_input_tokens: 8, output_tokens: 90 });
    const ran = (tokens: number, model = 'claude-opus-5-6') =>
      ({ type: 'assistant', uuid: `u${tokens}`, effort: 'high', message: { role: 'assistant', model, usage: usage(tokens), content: [{ type: 'thinking', thinking: '…' }] } });
    const { transcript, changes, add } = transcriptOf(user('hi'));
    await transcript.refresh();
    expect(transcript.usage).toBeUndefined();
    add(ran(119_900));
    await transcript.refresh();
    expect(transcript.usage).toEqual({ model: 'opus-5-6', effort: 'high', used: 120_000, window: 1_000_000, health: 'grown' });
    // Told of, though there is nothing new to draw.
    expect(changes).toEqual([0, 1]);
    add({ ...ran(1), isSidechain: true });
    await transcript.refresh();
    expect(transcript.usage!.used).toBe(120_000);
    add({ type: 'system', subtype: 'compact_boundary', uuid: 'c', compactMetadata: { trigger: 'auto', preTokens: 120_000, postTokens: 9000 } });
    await transcript.refresh();
    expect(transcript.usage).toEqual({ model: 'opus-5-6', effort: 'high', used: 9000, window: 1_000_000, health: 'fine' });
  });
});
