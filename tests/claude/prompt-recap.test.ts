/**
 * The footer's recap of what the user asked lately: what goes into the side
 * call, how its answer is read, and which answer counts when prompts come
 * faster than the answers do.
 *
 * Transcripts are written under a scratch home, so nothing here touches the
 * real ~/.claude.
 */

import { describe, it, expect, vi, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const mocked = { ...actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
  return { ...mocked, default: mocked };
});

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-recap-'));
process.env.TELECODER_TEST_HOME = home;
const PROJECT = path.join(home, 'project');
fs.mkdirSync(PROJECT);

const {
  buildRecapInput, parseRecap, recapTurns, requestRecap, getRecap, recapPending, clearRecap,
} = await import('../../src/claude/prompt-recap.js');
const { sessionJsonlPath } = await import('../../src/claude/session-jsonl.js');

afterAll(() => {
  delete process.env.TELECODER_TEST_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

let uuid = 0;
/** Write a transcript of alternating prompts and replies, each record following the one before. */
function transcript(sessionId: string, turns: [role: 'user' | 'assistant', text: string][]): void {
  let parent: string | null = null;
  const lines = turns.map(([type, text]) => {
    const id = `r${uuid++}`;
    const line = JSON.stringify({ type, uuid: id, parentUuid: parent, message: { role: type, content: [{ type: 'text', text }] } });
    parent = id;
    return line;
  });
  const file = sessionJsonlPath(PROJECT, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

describe('parseRecap', () => {
  it('reads the two lines, whatever case or markdown Haiku puts on the labels', () => {
    expect(parseRecap('On: Release 9.9\nNow: you agreed to push and make a release')).toEqual({
      on: 'Release 9.9',
      now: 'You agreed to push and make a release',
    });
    expect(parseRecap('**on:** "Site notes"\n**NOW:** You asked where the block goes')).toEqual({
      on: 'Site notes',
      now: 'You asked where the block goes',
    });
  });

  it('keeps a quote the line ends on', () => {
    expect(parseRecap('On: Prompt guide\nNow: you said to use "uses today" instead of "runs"')!.now)
      .toBe('You said to use "uses today" instead of "runs"');
  });

  it('skips chat around the two lines', () => {
    expect(parseRecap('Here is the reminder:\nOn: Footer recap\nNow: you asked to build it\nHope that helps')).toEqual({
      on: 'Footer recap',
      now: 'You asked to build it',
    });
  });

  it('drops a question Haiku tacks on for the user', () => {
    expect(parseRecap('On: Project wording\nNow: You said you don\'t like "bringing" — do you want it removed or changed?')!.now)
      .toBe('You said you don\'t like "bringing"');
    expect(parseRecap('On: Footer\nNow: You asked if the title is still accurate?')!.now)
      .toBe('You asked if the title is still accurate?');
  });

  it('gives nothing for an answer missing either line', () => {
    expect(parseRecap('On: Footer recap')).toBeUndefined();
    expect(parseRecap('Now: you asked to build it')).toBeUndefined();
    expect(parseRecap('I can help with that!')).toBeUndefined();
    expect(parseRecap('')).toBeUndefined();
  });

  it('cuts a runaway line', () => {
    const recap = parseRecap(`On: ${'word '.repeat(100)}\nNow: ${'word '.repeat(200)}`);
    expect(recap!.on.length).toBeLessThanOrEqual(125);
    expect(recap!.now.length).toBeLessThanOrEqual(225);
  });
});

describe('buildRecapInput', () => {
  it('puts the message a short reply answers before it, and nothing before a long prompt', () => {
    const input = buildRecapInput({ turns: [
      { prompt: 'can you check if the caddy change is the cleanest fix for the redirect loop', before: 'Done with the build.' },
      { prompt: 'yeah', before: 'Should I dismiss the six css-what alerts as tolerable risk?' },
    ] });
    expect(input).toContain('User: can you check if the caddy change');
    expect(input).not.toContain('Done with the build.');
    expect(input).toMatch(/\[Assistant, just before \(context only\): Should I dismiss the six css-what alerts as tolerable risk\?\]\nUser: yeah/);
  });

  it('gives the question a short reply answers, even with sources listed after it', () => {
    const before = 'I looked into it.\n\nThe recap is shown in the terminal.\n\nShould I build it now?\n\nSources:\n- [Docs](https://example.com/a?b=c)';
    const input = buildRecapInput({ turns: [{ prompt: 'yeah', before }] });
    expect(input).toContain('context only): I looked into it. The recap is shown in the terminal. Should I build it now?]');
    expect(input).not.toContain('Sources');
  });

  it('gives the end of a message that asks nothing', () => {
    const input = buildRecapInput({ turns: [{ prompt: 'ok', before: `${'Early detail. '.repeat(80)}\n\nDone, all tests pass.` }] });
    expect(input).toContain('Done, all tests pass.]');
    expect(input).toContain('context only): … ');
  });

  it('gives the project and the previous subject ahead of the prompts', () => {
    const input = buildRecapInput({ turns: [{ prompt: 'ship it' }], previousOn: 'Footer recap', project: 'telecoder' });
    expect(input.split('\n').slice(0, 4)).toEqual([
      'Project: telecoder (shown next to the reminder already, so "On" must not be just this)',
      'Previous On: Footer recap',
      '',
      'Recent conversation, oldest first:',
    ]);
    expect(buildRecapInput({ turns: [{ prompt: 'ship it' }] }).startsWith('Recent conversation')).toBe(true);
  });

  it('keeps each prompt and message on one line', () => {
    const input = buildRecapInput({ turns: [{ prompt: 'ok', before: 'Line one\nand two.\n\nDone.' }] });
    expect(input).toContain('context only): Line one and two. Done.]');
  });
});

describe('recapTurns', () => {
  it('pairs each prompt with the reply before it and adds the prompt not logged yet', () => {
    transcript('s-pairs', [
      ['user', 'make the footer show a recap'],
      ['assistant', 'Should I build it into the topic call?'],
      ['user', 'yeah'],
      ['assistant', 'Built. Want me to commit?'],
    ]);
    expect(recapTurns(PROJECT, 's-pairs', 'do it')).toEqual([
      { prompt: 'make the footer show a recap', before: undefined },
      { prompt: 'yeah', before: 'Should I build it into the topic call?' },
      { prompt: 'do it', before: 'Built. Want me to commit?' },
    ]);
  });

  it("doesn't add the latest prompt twice once the log has it", () => {
    transcript('s-logged', [['assistant', 'Hi'], ['user', 'fix the login bug']]);
    expect(recapTurns(PROJECT, 's-logged', 'fix the login bug').map((t) => t.prompt)).toEqual(['fix the login bug']);
  });

  it('keeps the last ten prompts and leaves out commands', () => {
    const turns: [role: 'user' | 'assistant', text: string][] = [];
    for (let i = 1; i <= 14; i++) turns.push(['user', `prompt ${i}`], ['assistant', `reply ${i}`]);
    turns.push(['user', '/compact']);
    transcript('s-many', turns);
    const prompts = recapTurns(PROJECT, 's-many', 'prompt 15').map((t) => t.prompt);
    expect(prompts).toHaveLength(10);
    expect(prompts.at(0)).toBe('prompt 6');
    expect(prompts.at(-1)).toBe('prompt 15');
  });

  it('works from the prompt alone in a session with no log yet', () => {
    expect(recapTurns(PROJECT, undefined, 'start a new project')).toEqual([{ prompt: 'start a new project', before: undefined }]);
  });
});

describe('requestRecap', () => {
  const recap = (now: string) => ({ on: 'Footer', now });

  it('drops the recap before at once, and keeps the new one when it comes', async () => {
    await requestRecap('k-basic', [], { fetch: async () => recap('First') });
    expect(getRecap('k-basic')?.now).toBe('First');

    let resolve!: (r: ReturnType<typeof recap>) => void;
    const done = requestRecap('k-basic', [], { fetch: () => new Promise((r) => { resolve = r; }) });
    expect(getRecap('k-basic')).toBeUndefined();
    expect(recapPending('k-basic')).toBeDefined();
    resolve(recap('Second'));
    await done;
    expect(getRecap('k-basic')?.now).toBe('Second');
    expect(recapPending('k-basic')).toBeUndefined();
  });

  it('keeps the latest prompt\'s recap when an older call finishes after it', async () => {
    let resolveOld!: (r: ReturnType<typeof recap>) => void;
    const old = requestRecap('k-race', [], { fetch: () => new Promise((r) => { resolveOld = r; }) });
    await requestRecap('k-race', [], { fetch: async () => recap('Newer') });
    resolveOld(recap('Older'));
    await old;
    expect(getRecap('k-race')?.now).toBe('Newer');
  });

  it('leaves no recap when the call fails or gives nothing', async () => {
    await requestRecap('k-fail', [], { fetch: async () => { throw new Error('boom'); } });
    expect(getRecap('k-fail')).toBeUndefined();
    expect(recapPending('k-fail')).toBeUndefined();
    await requestRecap('k-fail', [], { fetch: async () => undefined });
    expect(getRecap('k-fail')).toBeUndefined();
  });

  it('hands each call the last subject, kept through a failure, and forgets it with the conversation', async () => {
    const seen: (string | undefined)[] = [];
    const fetch = (on?: string) => async (input: { previousOn?: string }) => {
      seen.push(input.previousOn);
      return on ? { on, now: 'You asked' } : undefined;
    };
    await requestRecap('k-on', [], { fetch: fetch('Footer recap') });
    await requestRecap('k-on', [], { fetch: fetch(undefined) });
    await requestRecap('k-on', [], { fetch: fetch('Footer recap, sticky') });
    clearRecap('k-on');
    await requestRecap('k-on', [], { fetch: fetch('New subject') });
    expect(seen).toEqual([undefined, 'Footer recap', 'Footer recap', undefined]);
  });

  it('passes the project on', async () => {
    let project: string | undefined;
    await requestRecap('k-project', [], { project: 'shop', fetch: async (input) => { project = input.project; return undefined; } });
    expect(project).toBe('shop');
  });

  it("doesn't bring a cleared recap back when its call finishes", async () => {
    let resolve!: (r: ReturnType<typeof recap>) => void;
    const done = requestRecap('k-clear', [], { fetch: () => new Promise((r) => { resolve = r; }) });
    clearRecap('k-clear');
    resolve(recap('Stale'));
    await done;
    expect(getRecap('k-clear')).toBeUndefined();
  });
});
