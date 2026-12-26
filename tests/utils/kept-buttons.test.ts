import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';

let stateDir = os.tmpdir();
vi.mock('../../src/utils/json-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/json-store.js')>();
  return { ...actual, getStateDir: () => stateDir };
});
const { keptButtons } = await import('../../src/utils/kept-buttons.js');

/** The store as a bot that just started has it. */
const started = () => keptButtons('things', z.object({ text: z.string() }), { ttlMs: 60_000, max: 3 });

beforeEach(() => { stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-buttons-')); });
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('kept buttons', () => {
  it('still know what they stand for after a restart', () => {
    const id = started().keep({ text: 'run the tests' });
    expect(Buffer.byteLength(`xxx:${id}`)).toBeLessThanOrEqual(64);
    expect(started().get(id)).toEqual({ text: 'run the tests' });
  });

  it('stay dropped after a restart', () => {
    const before = started();
    const id = before.keep({ text: 'once' });
    before.drop(id);
    expect(before.get(id)).toBeUndefined();
    expect(started().get(id)).toBeUndefined();
  });

  it('run out', () => {
    vi.useFakeTimers();
    const id = started().keep({ text: 'old' });
    vi.advanceTimersByTime(60_001);
    expect(started().get(id)).toBeUndefined();
  });

  it('push out the oldest', () => {
    const store = started();
    const ids = ['a', 'b', 'c', 'd'].map((text) => store.keep({ text }));
    expect(ids.map((id) => started().get(id)?.text)).toEqual([undefined, 'b', 'c', 'd']);
  });

  it('are readable by their owner only', () => {
    started().keep({ text: 'x' });
    const [file] = fs.readdirSync(stateDir);
    expect(fs.statSync(path.join(stateDir, file)).mode & 0o777).toBe(0o600);
  });
});
