import { beforeEach, describe, expect, it } from 'vitest';
import { blockedUntil, countSent, liveGap, noteRefusal, resetPace } from '../../src/telegram/live-pace.js';

const HOUR = 60 * 60_000;
const T0 = 1000 * HOUR;

describe('the pace of live edits', () => {
  beforeEach(resetPace);

  it('is the usual one in a chat that had little', () => {
    for (let i = 0; i < 200; i++) countSent(1, T0 + i * 1000);
    expect(liveGap(1, 10_000, T0 + 200_000)).toBe(10_000);
  });

  it('gets slower after each refusal, up to a limit, and recovers', () => {
    noteRefusal(1, 5, T0);
    expect(liveGap(1, 10_000, T0)).toBe(20_000);
    noteRefusal(1, 5, T0 + 1000);
    expect(liveGap(1, 10_000, T0 + 1000)).toBe(40_000);
    for (let i = 0; i < 20; i++) noteRefusal(1, 5, T0 + 2000);
    expect(liveGap(1, 10_000, T0 + 2000)).toBe(5 * 60_000);
    expect(liveGap(2, 10_000, T0)).toBe(10_000);
    expect(liveGap(1, 10_000, T0 + HOUR)).toBe(10_000);
  });

  it('knows until when nothing goes', () => {
    noteRefusal(1, 58_714, T0);
    noteRefusal(1, 10, T0);
    expect(blockedUntil(1)).toBe(T0 + 58_714_000);
  });

  it('keeps a status line and a stream that never rest far below what Telegram refused', () => {
    // Two surfaces of the same turn for a day, each editing as often as it may.
    const next = [T0, T0];
    let edits = 0;
    let first = 0;
    for (let now = T0; now < T0 + 24 * HOUR; now += 500) {
      for (const [i, usual] of [10_000, 1_500].entries()) {
        if (now < next[i]) continue;
        countSent(1, now);
        edits++;
        if (now < T0 + HOUR) first++;
        next[i] = now + liveGap(1, usual, now);
      }
    }
    expect(first).toBeLessThan(900);
    expect(edits).toBeLessThan(7_000);
  });
});
