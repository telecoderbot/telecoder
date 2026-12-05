// A message typed while a telecoder_ask_user question is open answers it: the
// question closes showing the answer, the message gets a 👌, and Claude gets
// the words. After /cancel, the question closes as withdrawn, and the next
// message is a prompt again instead of an answer to a dead question.
import { randomBytes } from 'node:crypto';

const askFruit = (then) =>
  'Call the telecoder_ask_user tool with the question "Pick a fruit" and the options Apple and Pear. ' + then;

export default {
  async run({ user }) {
    // Answered in words that aren't one of the options.
    const sent = await user.send(askFruit('When it returns, reply with only FRUIT=<my answer>.'));
    const question = await user.waitForButton(/Pear/, { after: sent.id, what: 'the question with its buttons' });
    const typed = await user.send('Mango');
    await user.waitFor((m) => /FRUIT=\W*Mango/i.test(m.text), { after: typed.id, what: 'Claude repeating the typed answer' });
    await user.waitForReply({ after: typed.id });

    const closed = await user.latest(question);
    if (closed.buttons.flat().some((b) => /Pear/.test(b.text))) throw new Error('The answered question still has its option buttons');
    if (!/✏️ Mango/.test(closed.text)) throw new Error(`The question doesn't show the typed answer: ${closed.text.slice(-120)}`);
    const acked = await user.latest(typed);
    if (!acked.reactions.includes('👌')) throw new Error(`The typed answer has no 👌 (reactions: ${acked.reactions.join(' ') || 'none'})`);

    // Cancelled while open: the question is withdrawn, the next message is a prompt.
    const sent2 = await user.send(askFruit('Then reply with only FRUIT=<my answer>.'));
    const question2 = await user.waitForButton(/Pear/, { after: sent2.id, what: 'the second question' });
    const cancel = await user.send('/cancel');
    await user.waitFor((m) => m.id === question2.id && /stopped waiting/i.test(m.text) && !m.buttons.flat().some((b) => /Pear/.test(b.text)),
      { after: question2.id - 1, what: 'the question closing as withdrawn', timeout: 60_000 });

    const word = 'PING' + randomBytes(3).toString('hex');
    const next = await user.send(`Reply with only ${word}.`);
    await user.waitFor((m) => m.id > cancel.id && m.text.includes(word) && m.buttons.flat().some((b) => b.data === 'branch:pick'),
      { after: next.id, what: 'a normal reply to the message after /cancel' });
    const stillOpen = await user.latest(next);
    if (stillOpen.reactions.includes('👌')) throw new Error('The message after /cancel was taken as an answer (👌)');
  },
};
