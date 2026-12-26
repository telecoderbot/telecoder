import { describe, expect, it } from 'vitest';
import { HttpError } from 'grammy';
import { guardLogOutput } from '../../src/utils/log-output.js';

const TOKEN = `1234567890:${'A'.repeat(35)}`;

function guarded(name?: string) {
  const lines: string[] = [];
  const write = (...args: unknown[]) => { lines.push(args.join(' ')); };
  const console = { log: write, info: write, warn: write, error: write, debug: write };
  guardLogOutput(console, name);
  return { console, lines };
}

describe('the log', () => {
  it('has no token in it, however deep in an error', () => {
    const { console, lines } = guarded();
    const failed = new Error(`request to https://api.telegram.org/bot${TOKEN}/sendMessage failed`);
    console.error('[Voice] Turn failed:', new HttpError("Network request for 'sendMessage' failed!", failed));
    console.warn(`retrying ${TOKEN}`, { api: { token: TOKEN } });
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toContain(TOKEN);
    expect(lines[0]).toContain('bot<telegram-token>/sendMessage');
    expect(lines[0]).toContain('log-output.test.ts'); // the stack is still there
  });

  it('says which bot wrote it, when there are more', () => {
    const { console, lines } = guarded('Work');
    console.log('100% done', 3, ['a']);
    console.debug('');
    expect(lines).toEqual(["[Work] 100% done 3 [ 'a' ]", '[Work] ']);
  });
});
