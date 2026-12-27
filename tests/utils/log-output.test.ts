import { afterEach, describe, expect, it, vi } from 'vitest';
import { fstatSync } from 'fs';
import { HttpError } from 'grammy';

/** The streams that are a terminal: 1 is stdout, 2 is stderr. */
const terminals = vi.hoisted(() => new Set<number>());
vi.mock('tty', async (importOriginal) => {
  const actual = await importOriginal<typeof import('tty')>();
  return { ...actual, default: actual, isatty: (fd: number) => terminals.has(fd) };
});

const { guardLogOutput } = await import('../../src/utils/log-output.js');

const TOKEN = `1234567890:${'A'.repeat(35)}`;

function guarded(name?: string) {
  const lines: string[] = [];
  const write = (...args: unknown[]) => { lines.push(args.join(' ')); };
  const console = { log: write, info: write, warn: write, error: write, debug: write };
  guardLogOutput(console, name);
  return { console, lines };
}

afterEach(() => { terminals.clear(); });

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
    terminals.add(1);
    const { console, lines } = guarded('Work');
    console.log('100% done', 3, ['a']);
    console.debug('');
    expect(lines).toEqual(["[Work] 100% done 3 [ 'a' ]", '[Work] ']);
  });
});

describe('the time in the log', () => {
  const NOW = '2026-12-27T15:04:05.178Z';
  /** What `log` and `error` make of an entry. */
  function written(entry: string, name?: string): string[] {
    vi.useFakeTimers({ now: new Date(NOW) });
    const { console, lines } = guarded(name);
    console.log(entry);
    console.error(entry);
    return lines;
  }
  /** As systemd names the stream that goes to its journal. */
  const streamOf = (fd: number) => { const { dev, ino } = fstatSync(fd); return `${dev}:${ino}`; };

  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('is in front of every entry', () => {
    expect(written('Bot started', 'Work')).toEqual([`${NOW} [Work] Bot started`, `${NOW} [Work] Bot started`]);
    expect(written('Bot started')).toEqual([`${NOW} Bot started`, `${NOW} Bot started`]);
  });

  it('stands on the line that says something, once for an entry of more lines', () => {
    expect(written('\n\nStopping\n  Work')[0]).toBe(`${NOW} Stopping\n  Work`);
  });

  it('is left out in a terminal, also when only one of the two streams goes there', () => {
    terminals.add(1);
    expect(written('\nStopping')).toEqual(['\nStopping', `${NOW} Stopping`]);
    terminals.add(2);
    expect(written('\nStopping')).toEqual(['\nStopping', '\nStopping']);
  });

  it("is left to systemd's journal, and to no other log of a process that systemd started", () => {
    vi.stubEnv('JOURNAL_STREAM', streamOf(2));
    expect(written('Bot started')[1]).toBe('Bot started');
    vi.stubEnv('JOURNAL_STREAM', '9:12345');
    expect(written('Bot started')[1]).toBe(`${NOW} Bot started`);
  });
});
