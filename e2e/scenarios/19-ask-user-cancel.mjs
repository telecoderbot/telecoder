// 🛑 Cancel under a telecoder_ask_user question, as Esc at Claude Code's own
// question dialog: the question closes as cancelled, Claude's turn stops
// without carrying on, and the next message is a prompt instead of an answer.
// The same button under a form of several questions.
import { randomBytes } from 'node:crypto';

/** Send a prompt, and check it gets a normal reply rather than being taken as an answer. */
async function promptAfter(user, after) {
  const word = 'PING' + randomBytes(3).toString('hex');
  const next = await user.send(`Reply with only ${word}.`);
  await user.waitFor((m) => m.id > after && m.text.includes(word) && m.buttons.flat().some((b) => b.data === 'branch:pick'),
    { after: next.id, what: 'a normal reply to the message after Cancel' });
  const latest = await user.latest(next);
  if (latest.reactions.includes('👌')) throw new Error('The message after Cancel was taken as an answer (👌)');
}

export default {
  async run({ user }) {
    const sent = await user.send(
      'Call the telecoder_ask_user tool with the question "Pick a fruit" and the options Apple and Pear. '
      + 'When it returns, whatever it says, reply with only FRUIT=<what it returned>.');
    const question = await user.waitForButton(/Cancel/, { after: sent.id, what: 'the question with its Cancel button' });
    await user.tap(question, /Cancel/);
    await user.waitFor((m) => m.id === question.id && /🛑 Cancelled/.test(m.text) && m.buttons.flat().length === 0,
      { after: question.id - 1, what: 'the question closing as cancelled', timeout: 60_000 });
    await promptAfter(user, question.id);
    // At the start of a line: the footer's recap can quote the prompt.
    const carriedOn = (await user.waitForQuiet({ after: question.id, quietMs: 3000 })).find((m) => /^FRUIT=/m.test(m.text));
    if (carriedOn) throw new Error(`Claude carried on after Cancel: ${carriedOn.text.slice(0, 120)}`);

    const sent2 = await user.send(
      'Call the telecoder_ask_user tool once, with `questions` holding two questions: '
      + '"Pick a color" with the options Red and Teal, and "Pick a size" with the options Small and Large. '
      + 'When it returns, reply with only DONE.');
    const form = await user.waitFor((m) => m.buttons.flat().some((b) => /^qf:[^:]+:x$/.test(b.data ?? '')),
      { after: sent2.id, what: 'the form with its Cancel button' });
    await user.tap(form, /Cancel/);
    await user.waitFor((m) => m.id === form.id && /🛑 Cancelled/.test(m.text) && m.buttons.flat().length === 0,
      { after: form.id - 1, what: 'the form closing as cancelled', timeout: 60_000 });
    await promptAfter(user, form.id);
  },
};
