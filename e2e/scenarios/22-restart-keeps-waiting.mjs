// Messages waiting behind a turn when the bot restarts aren't lost with it, and
// neither is the turn. That one finishes first, then what was waiting is dealt
// with in the order it was sent, a command included, and the notices over it
// come down.

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  launcher: true,
  async run({ user, bot }) {
    const first = await user.send(
      'Remember the word PELICAN. Then run this with the Bash tool in the foreground, and when it is done reply with only FINISHED: ' +
      'python3 -c "import time; time.sleep(45)"',
    );
    await wait(15_000);
    // The command waits for the end of the turn, and keeps what's behind it waiting too.
    const clear = await user.send('/clear');
    const word = await user.send('Did I ask you to remember a word? Reply with only that word, or with only NOWORD if I didn\'t.');
    const notices = [];
    for (let i = 0; i < 2; i++) {
      notices.push(await user.waitFor((m) => !m.out && /^⏳ Queued/.test(m.text) && !notices.some((n) => n.id === m.id), {
        after: clear.id, what: 'the notice that a message is waiting', timeout: 20_000,
      }));
    }

    const restart = await user.send('/botrestart one');
    await bot.waitForLog(/\[Adopt\] \S+: claude kept running/g, 'claude taken over');
    const done = await user.waitForReply({ after: first.id, timeout: 120_000 });
    if (!/FINISHED/.test(done.text)) throw new Error(`Expected the turn that ran to finish first: ${done.text}`);
    if (done.id < restart.id) throw new Error('Its reply is above what was posted since');
    const answer = await user.waitForReply({ after: done.id, timeout: 120_000 });
    if (!/NOWORD/.test(answer.text)) throw new Error(`Expected /clear to go before the message behind it: ${answer.text}`);

    const all = await user.waitForQuiet({ after: first.id });
    for (const reply of [/FINISHED/, /NOWORD/]) {
      const times = all.filter((m) => !m.out && reply.test(m.text) && m.buttons.flat().some((b) => /Branch/.test(b.text))).length;
      if (times !== 1) throw new Error(`${reply} was answered ${times} times`);
    }
    if (all.some((m) => /interrupted/i.test(m.text))) throw new Error('The chat was told a task was interrupted');
    const left = (await user.client.getMessages(user.peer, notices.map((n) => n.id))).filter(Boolean);
    if (left.length > 0) throw new Error(`A notice still says its message is waiting: ${left.map((m) => m.text).join(' / ')}`);
    if (word.id < clear.id) throw new Error('The messages were sent in the wrong order');
  },
};
