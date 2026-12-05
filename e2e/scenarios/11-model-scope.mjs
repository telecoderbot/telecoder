// /model levels: a bare `/model x` pins the thread it's typed in; the
// confirmation's buttons widen it to new threads (leaving threads that chose
// their own alone), then to every thread in the chat (bringing those in line).
// The status line under each reply names the model the turn actually ran on.
// "Everywhere" is left out: it reaches every chat this bot has.

export default {
  async run({ user }) {
    /** Run a turn in thread `t` and return the model its status line names. */
    async function modelOf(t) {
      const sent = await user.send('Reply with only OK.', { thread: t });
      await user.waitForReply({ thread: t, after: sent.id });
      const status = await user.waitFor((m) => m.thread === t && /📁 .*🤖 \S+/.test(m.text),
        { after: sent.id, what: `the status line in t${t}`, timeout: 30_000 });
      return status.text.match(/🤖 (\S+)/)[1];
    }
    const expect = async (t, name, want) => {
      const got = await modelOf(t);
      if (!got.startsWith(want)) throw new Error(`${name} ran on ${got}, want ${want}`);
    };
    async function command(text, t, what) {
      const sent = await user.send(text, { thread: t });
      return user.waitFor((m) => m.thread === t && /Model set to/.test(m.text), { after: sent.id, what, timeout: 30_000 });
    }

    const a = await user.createThread('Model A');
    const b = await user.createThread('Model B');
    await expect(a, 'A before any /model', 'haiku');

    // Bare: this thread only, and its running claude restarts on the next message.
    const confirm = await command('/model sonnet', a, 'the /model sonnet confirmation');
    if (!/Model set to sonnet in this thread/.test(confirm.text)) throw new Error(`Unexpected confirmation: ${confirm.text}`);
    const offered = confirm.buttons.flat().map((x) => x.text);
    for (const want of ['🆕 New threads too', '🧵 All threads here']) {
      if (!offered.includes(want)) throw new Error(`No "${want}" button: ${offered.join(' | ')}`);
    }
    await expect(a, 'A after /model sonnet', 'sonnet');

    // B chooses its own.
    await command('/model haiku', b, 'the /model haiku confirmation in B');

    // New threads too: C starts on it, B keeps its own choice.
    await user.tap(confirm, '🆕 New threads too');
    const widened = await user.waitFor((m) => m.id === confirm.id && /new threads in this chat/.test(m.text),
      { after: confirm.id - 1, what: 'the confirmation widened to new threads', timeout: 30_000 });
    if (!/chose their own and keep it: Model B/.test(widened.text)) throw new Error(`B isn't named as keeping its own: ${widened.text}`);
    const c = await user.createThread('Model C');
    await expect(c, 'C, a new thread', 'sonnet');
    await expect(b, 'B, which chose haiku', 'haiku');

    // All threads here: B's own choice goes.
    await user.tap(widened, '🧵 All threads here');
    const chat = await user.waitFor((m) => m.id === confirm.id && /every thread in this chat/.test(m.text),
      { after: confirm.id - 1, what: 'the confirmation widened to every thread', timeout: 30_000 });
    if (!/following it instead of their own choice: Model B/.test(chat.text)) throw new Error(`B isn't named as following now: ${chat.text}`);
    await expect(b, 'B after "All threads here"', 'sonnet');
  },
};
