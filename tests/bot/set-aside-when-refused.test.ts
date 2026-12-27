/** A message set aside with /later, when Telegram refuses all the bot sends by the time it should ask about it. */
import { describe, expect, it, vi } from 'vitest';
import { answer, fx, now, onDisk, promptsAre, repliesTo, restart, send, textsSent, useWholeBot, WAIT } from '../helpers/whole-bot.js';

const LONG = { timeout: 15_000, interval: 50 };
const asks = (text: unknown) => String(text).startsWith('🔔 You set this aside');
const refuseFor = (ms: number) => { fx.refusesUntil = Date.now() + ms; };
const refusedToAsk = () => fx.refused.filter((c) => asks(c.payload.text));
const askedAbout = (id: number) => vi.waitFor(() => expect(repliesTo(id).filter((c) => asks(c.payload.text))).toHaveLength(1), LONG);

/** A turn on 'first', and 'second' set aside meanwhile. */
async function setAside(): Promise<number> {
  send('first');
  await promptsAre('first');
  const id = send('/later second');
  await vi.waitFor(() => expect(repliesTo(id)).toHaveLength(1), WAIT);
  return id;
}

describe('the question about a message set aside', () => {
  useWholeBot();

  it('comes once Telegram takes it, below the answer', async () => {
    const id = await setAside();
    now.queue.armReminders();
    refuseFor(2_500);
    await answer('first');
    await askedAbout(id);
    const said = textsSent().filter((text) => text.startsWith('answer to') || asks(text));
    expect(said).toEqual(['answer to first', expect.stringMatching(/^🔔/)]);
    // Not every second for as long as it's refused, which can be hours.
    expect(refusedToAsk().length).toBeLessThanOrEqual(1);
  });

  it('comes after a restart in the middle of that', async () => {
    const id = await setAside();
    now.queue.armReminders();
    refuseFor(3_000);
    await answer('first');
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
    await restart();
    now.queue.armReminders();
    await askedAbout(id);
    const said = textsSent().filter((text) => text.startsWith('answer to') || asks(text));
    expect(said).toEqual(['answer to first', expect.stringMatching(/^🔔/)]);
  });

  it('comes when it was itself what Telegram refused', async () => {
    const id = await setAside();
    await answer('first');
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
    refuseFor(2_500);
    await restart();
    now.queue.armReminders();
    await askedAbout(id);
    expect(refusedToAsk()).toHaveLength(1);
  });
});
