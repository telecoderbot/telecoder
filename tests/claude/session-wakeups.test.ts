import { describe, it, expect, beforeEach } from 'vitest';
import { noteSessionCrons, hasPendingWakeup, forgetWakeups } from '../../src/claude/session-wakeups.js';

/** One entry of the Stop hook's `session_crons`, as 2.1.332 sends it for a ScheduleWakeup. */
const WAKEUP = { id: 'f45aeabf', schedule: '4 12 * * *', recurring: false, prompt: '/loop check the deploy' };

describe('session wake-ups', () => {
  beforeEach(() => forgetWakeups('1'));

  it('holds a claude whose last turn ended with a wake-up pending', () => {
    noteSessionCrons('1', [WAKEUP]);
    expect(hasPendingWakeup('1')).toBe(true);
    expect(hasPendingWakeup('2')).toBe(false);
  });

  it('lets it go once a turn ends with none, as when the loop stops', () => {
    noteSessionCrons('1', [WAKEUP]);
    noteSessionCrons('1', []);
    expect(hasPendingWakeup('1')).toBe(false);
  });

  it('reads a missing or malformed list as none', () => {
    noteSessionCrons('1', [WAKEUP]);
    noteSessionCrons('1', undefined);
    expect(hasPendingWakeup('1')).toBe(false);
    noteSessionCrons('1', 'nonsense');
    expect(hasPendingWakeup('1')).toBe(false);
  });

  it('stops trusting a list no turn has renewed past the longest wake-up', () => {
    const t0 = 1_000_000;
    noteSessionCrons('1', [WAKEUP], t0);
    expect(hasPendingWakeup('1', t0 + 60 * 60_000)).toBe(true);
    expect(hasPendingWakeup('1', t0 + 3 * 60 * 60_000)).toBe(false);
  });

  it('forgets them with the claude', () => {
    noteSessionCrons('1', [WAKEUP]);
    forgetWakeups('1');
    expect(hasPendingWakeup('1')).toBe(false);
  });
});
