/**
 * A vote in Claude's poll, as Telegram reports it: no chat, and no sender where
 * the gates look for one. It goes through the bot's whole chain.
 */

import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Bot } from 'grammy';

vi.mock('../../src/claude/ipc-server.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/claude/ipc-server.js')>();
  return { ...actual, startIpcServer: async () => ({ port: 45678 }) };
});
const roles = vi.hoisted(() => new Map<number, string>());
vi.mock('../../src/bot/access/group-access.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/bot/access/group-access.js')>();
  return { ...actual, resolveRole: (_chatId: number, userId: number) => roles.get(userId) ?? 'spectator' };
});

const { createBot } = await import('../../src/bot/bot.js');
const { createPendingPoll } = await import('../../src/claude/poll-user.js');

const USER = 1; // In the suite's ALLOWED_USER_IDS.
const STRANGER = 987654;
const GROUP = -1009990001;
let bot: Bot;
let updateId = 1;

beforeAll(async () => {
  bot = await createBot({ id: 123456789, is_bot: true, first_name: 'probe', username: 'probe_bot' } as never);
  bot.api.config.use(async () => ({ ok: true, result: true }) as never);
});

function vote(pollId: string, userId: number, option: number): Promise<void> {
  const user = { id: userId, is_bot: false, first_name: 'u' };
  return bot.handleUpdate({ update_id: updateId++, poll_answer: { poll_id: pollId, user, option_ids: [option] } } as never);
}

describe("a vote in Claude's poll", () => {
  it('counts in a private chat', async () => {
    const answer = createPendingPoll('p1', ['Soup', 'Bread'], false, String(USER));
    await vote('p1', USER, 1);
    expect(await answer).toEqual({ labels: ['Bread'], indices: [1] });
  });

  it("doesn't count from someone the poll was forwarded to", async () => {
    const answer = createPendingPoll('p2', ['Soup', 'Bread'], false, String(USER));
    await vote('p2', STRANGER, 0);
    await vote('p2', USER, 1);
    expect(await answer).toEqual({ labels: ['Bread'], indices: [1] });
  });

  it('counts in a group from whoever may talk to the bot there', async () => {
    roles.set(7, 'member');
    const answer = createPendingPoll('p3', ['Soup', 'Bread'], false, `${GROUP}:5`);
    await vote('p3', 8, 0); // reads along
    await vote('p3', 7, 1);
    expect(await answer).toEqual({ labels: ['Bread'], indices: [1] });
  });
});
