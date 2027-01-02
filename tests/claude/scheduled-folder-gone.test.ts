/** A schedule in a conversation whose folder is gone says so, and starts nothing. */

import { expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ fire: undefined as ((schedule: unknown) => Promise<void>) | undefined, startTurn: vi.fn() }));
vi.mock('../../src/claude/scheduler.js', () => ({ scheduler: { loadAll: (fire: typeof fake.fire) => { fake.fire = fire; } } }));
vi.mock('../../src/bot/turns.js', () => ({ startTurn: fake.startTurn }));
vi.mock('../../src/claude/session-manager.js', () => ({
  sessionManager: { getOrRestoreSession: () => ({ session: { workingDirectory: '/nowhere/old-name' }, restored: true }) },
}));
vi.mock('../../src/claude/session-history.js', () => ({ sessionHistory: {} }));
vi.mock('../../src/telegram/message-sender.js', () => ({ messageSender: { postScheduledFire: vi.fn() } }));
vi.mock('../../src/providers/claude-provider.js', () => ({ getPtyProvider: () => ({ hasLiveSession: () => false }) }));

const { startScheduledRunner } = await import('../../src/claude/scheduled-runner.js');

it('tells the thread, and counts as a fire that failed', async () => {
  const sendMessage = vi.fn(async () => ({}));
  startScheduledRunner({ api: { sendMessage } } as never);
  await expect(fake.fire!({ sessionKey: '1:2', prompt: 'check' })).rejects.toThrow('/nowhere/old-name');
  expect(sendMessage).toHaveBeenCalledWith(1, expect.stringContaining('/nowhere/old-name'), expect.objectContaining({ message_thread_id: 2 }));
  expect(fake.startTurn).not.toHaveBeenCalled();
});
