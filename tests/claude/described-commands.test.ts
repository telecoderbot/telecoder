import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describeCommands, readDescribedCommands } from '../../src/claude/described-commands.js';

let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-commands-')); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A claude that answers with this, and notes each time it starts. */
function claude(name: string, answer: string): { bin: string; starts: () => number } {
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, `#!${process.execPath}
require('fs').appendFileSync(${JSON.stringify(`${bin}.log`)}, 'x');
process.stdin.once('data', (data) => {
  const { request_id, request } = JSON.parse(data);
  if (request.subtype === 'initialize') { ${answer} }
});
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  return { bin, starts: () => fs.readFileSync(`${bin}.log`, 'utf8').length };
}

describe('the commands Claude Code describes', () => {
  it('have the short description, and leave out what nobody types', () => {
    expect(readDescribedCommands([
      { name: 'clear', description: 'Start  a new\nsession', argumentHint: '[name]', aliases: ['reset', 'new'] },
      { name: 'dataviz', description: 'Use this skill whenever', menuDescription: 'Chart guidance', argumentHint: '' },
      { name: 'ctx:stats', description: 'x'.repeat(500) },
      { name: 'agents', description: '(removed) Ask Claude' }, { name: 'extra-usage', description: 'Renamed to /usage-credits' },
      { name: '__remote-workflow', description: 'Run' }, { name: 'bad name' }, null, { description: 'none' },
    ])).toEqual([
      { name: 'clear', description: 'Start a new session', hint: '[name]', aliases: ['reset', 'new'] },
      { name: 'dataviz', description: 'Chart guidance' },
      { name: 'ctx:stats', description: `${'x'.repeat(159)}…` },
    ]);
    expect(readDescribedCommands(undefined)).toEqual([]);
  });

  it('are asked for once, by however many want them', async () => {
    const { bin, starts } = claude('good', `
      console.log('not JSON');
      console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id, response: { commands: [{ name: 'init', description: 'Start' }] } } }));`);
    const both = await Promise.all([describeCommands(dir, bin), describeCommands(dir, bin)]);
    expect([...both, await describeCommands(dir, bin)]).toEqual(Array(3).fill([{ name: 'init', description: 'Start' }]));
    expect(starts()).toBe(1);
  });

  it('are unknown when it stops, or is not there', async () => {
    expect(await describeCommands(dir, claude('bad', 'process.exit(1);').bin)).toBeUndefined();
    expect(await describeCommands(dir, path.join(dir, 'missing'))).toBeUndefined();
  });
});
