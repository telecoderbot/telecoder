import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchForBuild } from '../../src/web/restart.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function watch(first: string | undefined) {
  const at = { build: first, works: true, tried: [] as Array<string | undefined>, ready: 0 };
  const stop = watchForBuild({
    current: () => at.build,
    works: async () => { at.tried.push(at.build); return at.works; },
    everyMs: 10,
  }, () => { at.ready++; });
  return { at, stop, wait: () => vi.advanceTimersByTimeAsync(50) };
}

describe('watching for a new build', () => {
  it('waits until a build is done, and tells of it once', async () => {
    const { at, wait } = watch('a');
    await wait();
    at.build = undefined; // building
    await wait();
    expect(at).toMatchObject({ tried: [], ready: 0 });
    at.build = 'b';
    await wait();
    at.build = 'c';
    await wait();
    expect(at).toMatchObject({ tried: ['b'], ready: 1 });
  });

  it('stays on what runs when the new build doesn\'t start, and takes the one after', async () => {
    const { at, wait } = watch('a');
    Object.assign(at, { build: 'broken', works: false });
    await wait();
    expect(at).toMatchObject({ tried: ['broken'], ready: 0 });
    Object.assign(at, { build: 'fixed', works: true });
    await wait();
    expect(at).toMatchObject({ tried: ['broken', 'fixed'], ready: 1 });
  });

  it('counts the first whole build when it was started during one', async () => {
    const { at, wait } = watch(undefined);
    at.build = 'a';
    await wait();
    expect(at.ready).toBe(1);
  });

  it('stops when told to', async () => {
    const { at, stop, wait } = watch('a');
    stop();
    at.build = 'b';
    await wait();
    expect(at.ready).toBe(0);
  });
});
