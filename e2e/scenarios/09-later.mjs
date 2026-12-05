// /later sets a message aside; its notice sends it sooner: ⚡ Interrupt & send
// while a turn runs (the turn stops, the message goes in its place), 📤 Send
// now while nothing runs.
import { randomBytes } from 'node:crypto';

export default {
  async run({ user }) {
    const finished = (m) => m.buttons.flat().some((b) => b.data === 'branch:pick');

    // Mid-turn: a long sleep, interrupted.
    const long = await user.send('Run exactly this command with the Bash tool: sleep 90. Then reply with only SLEPT.');
    await user.waitFor(() => true, { after: long.id, what: 'the turn starting' });
    const late = 'LATER' + randomBytes(3).toString('hex');
    const parked = await user.send(`/later Reply with only ${late}.`);
    const notice = await user.waitForButton(/Interrupt & send/, { after: parked.id, what: 'the set-aside notice with ⚡ Interrupt & send', timeout: 30_000 });
    if (!/Set aside/.test(notice.text)) throw new Error(`Unexpected notice: ${notice.text}`);
    const tappedAt = Date.now();
    await user.tap(notice, /Interrupt & send/);
    await user.waitFor((m) => m.text.includes(late) && finished(m), { after: parked.id, what: `the reply to the set-aside message (${late})`, timeout: 75_000 });
    const took = (Date.now() - tappedAt) / 1000;
    if (user.messages().some((m) => !m.out && m.id > long.id && /\bSLEPT\b/.test(m.text))) throw new Error('The interrupted turn still finished (SLEPT)');
    if (took > 70) throw new Error(`The set-aside message took ${took}s after the tap: it waited for the sleep rather than interrupting`);

    // Idle: sent at once.
    const now = 'NOW' + randomBytes(3).toString('hex');
    const parked2 = await user.send(`/later Reply with only ${now}.`);
    const notice2 = await user.waitForButton(/Send now/, { after: parked2.id, what: 'the set-aside notice with 📤 Send now', timeout: 30_000 });
    // Nothing happens until the tap.
    await new Promise((r) => setTimeout(r, 5000));
    if ((await user.waitForQuiet({ after: parked2.id, quietMs: 1 })).some((m) => m.text.includes(now))) throw new Error('The set-aside message was sent without a tap');
    await user.tap(notice2, /Send now/);
    await user.waitFor((m) => m.text.includes(now) && finished(m), { after: notice2.id, what: `the reply to the message sent now (${now})` });
  },
};
