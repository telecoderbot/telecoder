/**
 * The ❓ in front of a thread's name: only after a minute of waiting, off again
 * when the wait ends, and left alone while a dialog several screens deep moves
 * from one question to the next.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const setThreadStatus = vi.fn();
const threadsWithStatus = vi.fn((): string[] => []);
vi.mock('../../src/telegram/thread-titles.js', () => ({ setThreadStatus, threadsWithStatus }));

const isPutOff = vi.fn((_key: string) => false);
vi.mock('../../src/claude/put-off.js', () => ({ isPutOff }));

const { startWaiting, resetWaitingForTest } = await import('../../src/claude/waiting-on-user.js');
import type { Context } from 'grammy';
const mark = await import('../../src/telegram/waiting-mark.js');

const KEY = '42:7';

beforeEach(() => {
  vi.useFakeTimers();
  setThreadStatus.mockClear();
  isPutOff.mockReset().mockReturnValue(false);
  resetWaitingForTest();
  mark.resetWaitingMarkForTest();
  mark.initWaitingMark();
});

afterEach(() => {
  mark.resetWaitingMarkForTest();
  vi.useRealTimers();
});

describe('waiting mark', () => {
  it('marks a thread that has waited a minute, and unmarks it when the wait ends', async () => {
    const end = startWaiting(KEY, 'dialog');
    await vi.advanceTimersByTimeAsync(mark.MARK_DELAY_MS - 1);
    expect(setThreadStatus).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(setThreadStatus).toHaveBeenLastCalledWith(KEY, mark.WAITING_MARK);

    end();
    await vi.advanceTimersByTimeAsync(mark.END_GRACE_MS);
    expect(setThreadStatus).toHaveBeenLastCalledWith(KEY, '');
    expect(setThreadStatus).toHaveBeenCalledTimes(2);
  });

  it('never marks a question answered within the minute', async () => {
    const end = startWaiting(KEY, 'question');
    await vi.advanceTimersByTimeAsync(10_000);
    end();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(setThreadStatus).not.toHaveBeenCalled();
  });

  it('counts the screens of one dialog as one wait', async () => {
    let end = startWaiting(KEY, 'dialog');
    await vi.advanceTimersByTimeAsync(40_000);
    end();
    await vi.advanceTimersByTimeAsync(1_000);
    end = startWaiting(KEY, 'dialog');
    // Marked a minute after the first screen went up, not the second.
    await vi.advanceTimersByTimeAsync(19_000);
    expect(setThreadStatus).toHaveBeenCalledWith(KEY, mark.WAITING_MARK);

    end();
    await vi.advanceTimersByTimeAsync(1_000);
    startWaiting(KEY, 'dialog');
    await vi.advanceTimersByTimeAsync(mark.END_GRACE_MS * 2);
    expect(setThreadStatus).toHaveBeenCalledTimes(1);
  });

  it('counts how long a question waited before a restart', async () => {
    startWaiting(KEY, 'question', Date.now() - 50_000);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(setThreadStatus).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(setThreadStatus).toHaveBeenLastCalledWith(KEY, mark.WAITING_MARK);
  });

  it('after a restart, leaves the mark on a thread that still waits and takes it off the others', async () => {
    threadsWithStatus.mockReturnValueOnce([KEY, '42:8']);
    const end = startWaiting(KEY, 'question', Date.now() - 5 * 60_000);
    mark.settleWaitingMarks();
    expect(setThreadStatus.mock.calls).toEqual([['42:8', '']]);

    end();
    await vi.advanceTimersByTimeAsync(mark.END_GRACE_MS);
    expect(setThreadStatus).toHaveBeenLastCalledWith(KEY, '');
  });

  it('takes the mark off a question you put off, and puts it back when you bring that back', async () => {
    startWaiting(KEY, 'question');
    await vi.advanceTimersByTimeAsync(mark.MARK_DELAY_MS);
    isPutOff.mockReturnValue(true);
    mark.putOffChanged(KEY);
    expect(setThreadStatus).toHaveBeenLastCalledWith(KEY, '');
    isPutOff.mockReturnValue(false);
    mark.putOffChanged(KEY);
    await vi.advanceTimersByTimeAsync(0);
    expect(setThreadStatus).toHaveBeenLastCalledWith(KEY, mark.WAITING_MARK);
    expect(setThreadStatus).toHaveBeenCalledTimes(3);
  });

  it('marks a thread with a question you put off once it has asked something else for a minute', async () => {
    const end = startWaiting(KEY, 'question');
    isPutOff.mockReturnValue(true);
    mark.putOffChanged(KEY);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    end(true);
    expect(setThreadStatus).not.toHaveBeenCalled();

    isPutOff.mockReturnValue(false);
    startWaiting(KEY, 'permission');
    await vi.advanceTimersByTimeAsync(mark.MARK_DELAY_MS - 1);
    expect(setThreadStatus).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(setThreadStatus.mock.calls).toEqual([[KEY, mark.WAITING_MARK]]);
  });

  it('leaves the mark off a question you put off when the bot restarts', async () => {
    isPutOff.mockReturnValue(true);
    startWaiting(KEY, 'question', Date.now() - 5 * 60_000);
    mark.settleWaitingMarks();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(setThreadStatus).not.toHaveBeenCalled();
  });

  it('keeps the mark on a question that timed out until the user is back in the thread', async () => {
    startWaiting(KEY, 'question')(false);
    const end = startWaiting(KEY, 'question');
    await vi.advanceTimersByTimeAsync(mark.MARK_DELAY_MS);
    end(true);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(setThreadStatus).toHaveBeenLastCalledWith(KEY, mark.WAITING_MARK);

    // A tap in another thread is no visit to this one.
    const tapIn = (thread: number) => ({
      from: { id: 42, is_bot: false },
      chat: { id: 42 },
      callbackQuery: { message: { is_topic_message: true, message_thread_id: thread } },
    }) as unknown as Context;
    mark.noteActivity(tapIn(8));
    await vi.advanceTimersByTimeAsync(mark.END_GRACE_MS);
    expect(setThreadStatus).toHaveBeenCalledTimes(1);

    mark.noteActivity(tapIn(7));
    await vi.advanceTimersByTimeAsync(mark.END_GRACE_MS);
    expect(setThreadStatus).toHaveBeenLastCalledWith(KEY, '');
  });
});
