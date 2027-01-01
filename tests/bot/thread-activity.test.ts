/** When each thread last got a message, which the web app sorts its threads by. */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { CHAT, HOME, WAIT, answer, deliver, fx, now, promptsAre, restart, updateFor, useWholeBot } from '../helpers/whole-bot.js';

useWholeBot();

const FILE = path.join(HOME, '.telecoder', 'thread-activity-123456789.json');
const at = (key: string | number): number | undefined => (
  fs.existsSync(FILE) ? (JSON.parse(fs.readFileSync(FILE, 'utf-8')) as { threads: Record<string, number> }).threads[key] : undefined);

describe('when a thread last got a message', () => {
  it('is that of one from the user, and then of what the bot says', async () => {
    const sentAt = Math.floor(Date.now() / 1000) - 60;
    deliver(updateFor('hello', CHAT, { date: sentAt }));
    await promptsAre('hello');
    await vi.waitFor(() => expect(at(CHAT)).toBeGreaterThanOrEqual(sentAt * 1000), WAIT);
    await answer('hello');

    const before = Date.now();
    await now.bot.api.sendMessage(CHAT, 'in a thread', { message_thread_id: 7 });
    expect(at(`${CHAT}:7`)).toBeGreaterThanOrEqual(before);
  });

  it('is not moved by an edit, by typing, or by what Telegram refused', async () => {
    const { api } = now.bot;
    await api.sendChatAction(CHAT, 'typing', { message_thread_id: 8 });
    await api.editMessageText(CHAT, 4000, 'changed');
    fx.refusesUntil = Date.now() + 600_000;
    await api.sendMessage(CHAT, 'refused', { message_thread_id: 8 }).catch(() => {});
    expect(at(`${CHAT}:8`)).toBeUndefined();
  });

  it('is kept over a restart, and a message from before it does not put it back', async () => {
    await now.bot.api.sendMessage(CHAT, 'later');
    const last = at(CHAT)!;
    await restart();
    deliver(updateFor('/footer', CHAT, { date: Math.floor(last / 1000) - 3600 }));
    await vi.waitFor(() => expect(fx.calls.some(({ method }) => method === 'sendMessage')).toBe(true), WAIT);
    expect(at(CHAT)).toBeGreaterThanOrEqual(last);
  });
});
