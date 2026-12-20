// Threads: each thread in the bot's chat is its own Claude session, and the
// bot answers in the thread it was asked in. Two threads, a word told to one,
// asked back from both.
import { randomBytes } from 'node:crypto';

export default {
  async run({ user }) {
    const word = 'otter' + randomBytes(3).toString('hex');
    const ask = 'What word did I ask you to remember? Reply with only that word, or NONE if I asked you none.';

    /** Every bot message after `after` is in `thread`: nothing leaks to the top level or elsewhere. */
    const onlyIn = (thread, after) => {
      const stray = user.messages().filter((m) => !m.out && m.id > after && m.thread !== thread && !m.service);
      if (stray.length) throw new Error(`Bot messages outside t${thread}: ${stray.map((m) => `#${m.id} [t${m.thread ?? '-'}] ${m.text.slice(0, 60)}`).join('; ')}`);
    };

    const a = await user.createThread('Thread A');
    const toldA = await user.send(`Remember this word: ${word}. Reply with only OK.`, { thread: a });
    await user.waitForReply({ thread: a, after: toldA.id });
    onlyIn(a, toldA.id);

    const b = await user.createThread('Thread B');
    if (b === a) throw new Error(`The second thread got the first one's id (t${a})`);
    const askedB = await user.send(ask, { thread: b });
    const replyB = await user.waitForReply({ thread: b, after: askedB.id });
    // The footer is a message of its own, sent as a reply to the prompt, and
    // can land after the reply's 🌱 Branch: wait for it, or it arrives after
    // the next question to A and reads as a message outside A.
    await user.waitFor((m) => m.thread === b && m.text.includes('📁 '), { after: askedB.id, what: `the footer in t${b}` });
    onlyIn(b, askedB.id);
    const textB = user.messages().filter((m) => !m.out && m.id > askedB.id && m.thread === b).map((m) => m.text).join('\n');
    if (textB.includes(word)) throw new Error(`Thread B knew thread A's word: ${replyB.text.slice(0, 120)}`);

    const askedA = await user.send(ask, { thread: a });
    await user.waitFor((m) => m.thread === a && m.text.includes(word), { after: askedA.id, what: `the word back in t${a}` });
    await user.waitForReply({ thread: a, after: askedA.id });
    onlyIn(a, askedA.id);
  },
};
