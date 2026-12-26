// Messages waiting behind a turn when the bot restarts aren't lost with it. The
// next bot sends them to Claude in the order they were sent, once each, takes
// the notices over them down, and only then deals with anything new.

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  launcher: true,
  async run({ user }) {
    const first = await user.send(
      'Remember the word PELICAN. Then run this with the Bash tool in the foreground, and when it is done reply with only DONE: ' +
      'python3 -c "import time; time.sleep(90)"',
    );
    // Into the command: with no step left before the restart, nothing is handed over mid-turn.
    await wait(15_000);
    const word = await user.send('Which word did I ask you to remember? Reply with only that word.');
    const second = await user.send('Reply with only the word SECOND');
    const notices = [];
    for (let i = 0; i < 2; i++) {
      notices.push(await user.waitFor((m) => !m.out && /^⏳ Queued/.test(m.text) && !notices.some((n) => n.id === m.id), {
        after: word.id, what: 'the notice that a message is waiting', timeout: 20_000,
      }));
    }

    const restart = await user.send('/botrestart one');
    const interrupted = await user.waitFor((m) => /I was interrupted/.test(m.text), { after: restart.id, what: 'the interrupted notice', timeout: 60_000 });
    const answer = await user.waitForReply({ after: restart.id, timeout: 120_000 });
    if (!/PELICAN/.test(answer.text)) throw new Error(`Expected the first waiting message's answer first: ${answer.text}`);
    if (answer.id < interrupted.id) throw new Error('The chat was told about the interrupted turn after the next one had answered');
    const next = await user.waitForReply({ after: answer.id, timeout: 120_000 });
    if (!/SECOND/.test(next.text)) throw new Error(`Expected the second waiting message's answer: ${next.text}`);

    const all = await user.waitForQuiet({ after: first.id });
    const answered = (pattern) => all.filter((m) => !m.out && m.id > interrupted.id && pattern.test(m.text) && m.buttons.flat().some((b) => /Branch/.test(b.text))).length;
    if (answered(/PELICAN/) !== 1 || answered(/SECOND/) !== 1) throw new Error('A waiting message was answered more than once');
    const left = (await user.client.getMessages(user.peer, notices.map((n) => n.id))).filter(Boolean);
    if (left.length > 0) throw new Error(`A notice still says its message is waiting: ${left.map((m) => m.text).join(' / ')}`);
  },
};
