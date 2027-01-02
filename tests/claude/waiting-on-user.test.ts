/**
 * The registry of sessions waiting on their user: which wait, since when, and
 * the change events the ❓ mark listens to. The asks themselves register here
 * (questions, permission prompts, dialogs, secrets, polls); those are checked
 * through ask-user and poll-user at the end.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  isWaitingOnUser, noteUserActivity, onWaitingChange, resetWaitingForTest, startWaiting, waitingOn, whileWaiting,
} from '../../src/claude/waiting-on-user.js';
import { createPendingQuestion, noteAwaitingUser, resolvePendingQuestion, withdrawPendingQuestion } from '../../src/claude/ask-user.js';
import { createPendingPoll, resolvePendingPoll } from '../../src/claude/poll-user.js';

const KEY = '42:7';

beforeEach(() => resetWaitingForTest());

describe('waiting on the user', () => {
  it('tells when a wait starts and the last one ends', () => {
    const changes: Array<[string, boolean]> = [];
    onWaitingChange((key, waiting) => changes.push([key, waiting]));

    const endA = startWaiting(KEY, 'question', 1000);
    const endB = startWaiting(KEY, 'dialog', 2000);
    expect(waitingOn(KEY)).toEqual({ kind: 'question', since: 1000 });
    endA();
    expect(waitingOn(KEY)).toEqual({ kind: 'dialog', since: 2000 });
    endA();
    endB();

    expect(isWaitingOnUser(KEY)).toBe(false);
    expect(changes).toEqual([[KEY, true], [KEY, true], [KEY, false]]);
  });

  it('ends a wait however the work ends', async () => {
    await expect(whileWaiting(KEY, 'secret', async () => {
      expect(isWaitingOnUser(KEY)).toBe(true);
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(isWaitingOnUser(KEY)).toBe(false);
  });

  it('counts a listener that throws as no reason to stop telling the others', () => {
    const seen = vi.fn();
    onWaitingChange(() => { throw new Error('bad listener'); });
    onWaitingChange(seen);
    startWaiting(KEY, 'poll')();
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it('counts a button question from asking until it is answered or withdrawn', () => {
    const asked = createPendingQuestion(['Yes', 'No'], 60_000, KEY, undefined, { waitKind: 'permission' });
    expect(waitingOn(KEY)?.kind).toBe('permission');
    resolvePendingQuestion(asked.id, 0);
    expect(isWaitingOnUser(KEY)).toBe(false);

    const again = createPendingQuestion(['Yes', 'No'], 60_000, KEY);
    expect(waitingOn(KEY)?.kind).toBe('question');
    withdrawPendingQuestion(again.id);
    expect(isWaitingOnUser(KEY)).toBe(false);
  });

  it('keeps a question nobody answered in time until the user is back', async () => {
    vi.useFakeTimers();
    try {
      const changes: boolean[] = [];
      onWaitingChange((_key, waiting) => changes.push(waiting));
      void createPendingQuestion(['Yes'], 1000, KEY).promise;
      await vi.advanceTimersByTimeAsync(1000);
      expect(waitingOn(KEY)).toEqual({ kind: 'question', since: expect.any(Number), unanswered: true });
      expect(changes).toEqual([true]);

      noteUserActivity('42:8');
      expect(isWaitingOnUser(KEY)).toBe(true);
      noteUserActivity(KEY);
      expect(isWaitingOnUser(KEY)).toBe(false);
      expect(changes).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a new question take over from one that went unanswered', () => {
    const changes: boolean[] = [];
    onWaitingChange((_key, waiting) => changes.push(waiting));
    startWaiting(KEY, 'question', 1000)(true);
    const end = startWaiting(KEY, 'dialog', 2000);
    expect(waitingOn(KEY)).toEqual({ kind: 'dialog', since: 2000 });
    end();
    expect(isWaitingOnUser(KEY)).toBe(false);
    expect(changes).toEqual([true, true, false]);
  });

  it('counts a form or secret request, and a poll', () => {
    const end = noteAwaitingUser(KEY, 'secret');
    expect(waitingOn(KEY)?.kind).toBe('secret');
    end();
    expect(isWaitingOnUser(KEY)).toBe(false);

    void createPendingPoll('poll-1', ['A', 'B'], false, KEY, 60_000);
    expect(waitingOn(KEY)?.kind).toBe('poll');
    resolvePendingPoll('poll-1', [0]);
    expect(isWaitingOnUser(KEY)).toBe(false);
  });
});
