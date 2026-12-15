/**
 * The ❓ in front of a thread's name: only after a minute of waiting, off again
 * when the wait ends, and left alone while a dialog several screens deep moves
 * from one question to the next.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const setThreadStatus = vi.fn();
vi.mock('../../src/telegram/thread-titles.js', () => ({ setThreadStatus }));

const { startWaiting, resetWaitingForTest } = await import('../../src/claude/waiting-on-user.js');
import type { Context } from 'grammy';
const mark = await import('../../src/telegram/waiting-mark.js');

const KEY = '42:7';

beforeEach(() => {
  vi.useFakeTimers();
  setThreadStatus.mockClear();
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
