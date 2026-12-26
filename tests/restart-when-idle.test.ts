import { afterEach, describe, it, expect, vi } from 'vitest';
import type { Context } from 'grammy';

const host = vi.hoisted(() => ({ running: false }));
vi.mock('../src/claude/pty-backend.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/claude/pty-backend.js')>(),
  claudesOutliveRestart: () => host.running,
}));

const { describeWork, noteUpdatesInFlight, workCutOff } = await import('../src/restart-when-idle.js');
const { queueRequest } = await import('../src/claude/request-queue.js');
const { keep, settle } = await import('../src/bot/inbox.js');

const IDLE = { updates: 0, turns: 0, selfStartedTurn: false, backgroundTasks: 0, backgroundShells: 0, pendingWakeups: 0, topicCalls: 0, threadRenames: 0 };

describe('describeWork', () => {
  it('is null when nothing is left to finish', () => {
    expect(describeWork(IDLE)).toBeNull();
  });

  it('counts turns, and not the updates that started them', () => {
    expect(describeWork({ ...IDLE, turns: 1, updates: 1 })).toBe('1 turn running');
    expect(describeWork({ ...IDLE, turns: 2, updates: 3 })).toBe('2 turns running');
  });

  it('counts an update no turn accounts for', () => {
    expect(describeWork({ ...IDLE, updates: 1 })).toBe('1 message being handled');
  });

  it('names a turn claude started itself, and background tasks', () => {
    expect(describeWork({ ...IDLE, selfStartedTurn: true, backgroundTasks: 2 }))
      .toBe('answering a background task, 2 background tasks');
    expect(describeWork({ ...IDLE, turns: 1, backgroundTasks: 1 }))
      .toBe('1 turn running, 1 background task');
  });

  it('names a /loop waiting to run again, which a restart would end', () => {
    expect(describeWork({ ...IDLE, pendingWakeups: 1 })).toBe('1 /loop waiting to run again');
    expect(describeWork({ ...IDLE, pendingWakeups: 2 })).toBe('2 /loops waiting to run again');
  });

  it('names a background shell command, a topic being named and a thread rename still to make', () => {
    expect(describeWork({ ...IDLE, backgroundShells: 1 })).toBe('1 background shell command');
    expect(describeWork({ ...IDLE, topicCalls: 1, threadRenames: 1 })).toBe('naming the topic, renaming a thread');
    expect(describeWork({ ...IDLE, backgroundShells: 2, topicCalls: 2, threadRenames: 3 }))
      .toBe('2 background shell commands, naming 2 topics, renaming 3 threads');
  });
});

describe('what a restart would cut off', () => {
  afterEach(() => { host.running = false; });

  /** A bot with a message in its inbox that Claude is working on, and a command under way that isn't in there. */
  async function atWork() {
    let done!: () => void;
    const over = new Promise<void>((resolve) => { done = resolve; });
    const updateOf = (text: string, id: number) => ({
      update_id: id, message: { message_id: id, date: 0, chat: { id: 1, type: 'private', first_name: 'u' }, text },
    }) as Context['update'];
    const message = updateOf('do it', 1);
    const item = keep('1', message);
    const handled = [
      noteUpdatesInFlight({ update: message } as Context, () => queueRequest('1', () => over)),
      noteUpdatesInFlight({ update: updateOf('/start', 2) } as Context, () => over),
    ];
    await Promise.resolve();
    return async () => {
      done();
      await Promise.all(handled);
      settle(item);
    };
  }

  it('is all of it when every claude ends with the bot', async () => {
    const finish = await atWork();
    expect(workCutOff()).toMatchObject({ turns: 1, updates: 2 });
    await finish();
    expect(describeWork(workCutOff())).toBeNull();
  });

  it('is only what the next bot has no way to go on with when they keep running', async () => {
    host.running = true;
    const finish = await atWork();
    expect(describeWork(workCutOff())).toBe('1 message being handled');
    await finish();
    expect(describeWork(workCutOff())).toBeNull();
  });
});
