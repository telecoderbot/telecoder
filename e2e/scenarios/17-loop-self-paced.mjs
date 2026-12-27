// /loop without an interval is Claude Code's own self-paced /loop: the first
// run is a turn, Claude schedules its own wake-up, and the wake-up's run comes
// to the chat by itself, headed ⏰. Once Claude stops the loop, nothing more.
import { isStatusLine } from '../lib/user.mjs';

export default {
  async run({ user, bot }) {
    const sent = await user.send(
      '/loop Reply with only TICK followed by the number of this run (TICK1, then TICK2). ' +
      'Wake up again after 60 seconds. After TICK2, stop the loop.',
    );
    const first = await user.waitFor((m) => /\bTICK1\b/.test(m.text), { after: sent.id, what: 'the first run (TICK1)', timeout: 120_000 });
    // The first run's reply can say that TICK2 is next, and so can the line under it.
    const woke = await user.waitFor((m) => /\bTICK2\b/.test(m.text) && !isStatusLine(m),
      { after: first.id, what: 'the wake-up run (TICK2)', timeout: 240_000 });
    if (!/⏰/.test(woke.text) || !/resuming \/loop wakeup/i.test(woke.text)) {
      throw new Error(`The wake-up's reply isn't headed ⏰: ${woke.text}`);
    }
    await bot.waitForLog(/\[Turns\] \S+: a turn of Claude's own done after [\dms ]+, conversation \w{8}$/gm, "line for the wake-up's run", { timeout: 20_000 });
    // The /loop text names <task-notification>, which once read as a monitor firing.
    if (user.messages().some((m) => !m.out && m.id > sent.id && /Background activity/.test(m.text))) {
      throw new Error('The wake-up put a background-activity card in the chat');
    }
    // Stopped: no third run within the shortest wake-up Claude Code allows, and then some.
    await new Promise((r) => setTimeout(r, 100_000));
    if (user.said(woke.id).some((m) => /\bTICK3\b/.test(m.text))) {
      throw new Error('The loop ran a third time after it was told to stop');
    }
  },
};
