// A restart is told of in one message, where it was asked for: that message ends
// up saying the bot is back. For one bot the next bot does that, and for all of
// them the launcher keeps it up to date. Another thread in use hears nothing.

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  launcher: true,
  env: { AUTO_RESTORE_SESSION: 'true' },
  async run({ user }) {
    const other = await user.createThread('Other work');
    const told = await user.send('Reply with only OK.', { thread: other });
    await user.waitForReply({ thread: other, after: told.id });
    const here = await user.createThread('Restarts');

    for (const [command, ends] of [
      ['/botrestart one', /^✅ .+ restarted and is ready\.\nVersion: /],
      ['/botrestart all', /^✅ The bot is back\.\nVersion: /],
    ]) {
      const asked = await user.send(command, { thread: here });
      const status = await user.waitFor((m) => m.thread === here && /^🔁 Restarting/.test(m.text), { after: asked.id, what: `the answer to ${command}` });
      const end = Date.now() + 60_000;
      let now = await user.latest(status);
      while (!ends.test(now.text)) {
        if (Date.now() > end) throw new Error(`${command} left its message at: ${now.text}`);
        await pause(1000);
        now = await user.latest(status);
      }
      await pause(5000);
      const more = user.messages().filter((m) => !m.out && m.id > asked.id && m.id !== status.id);
      if (more.length) throw new Error(`${command} said more than that: ${more.map((m) => `t${m.thread} ${m.text.slice(0, 60)}`).join(' / ')}`);
    }
  },
};
