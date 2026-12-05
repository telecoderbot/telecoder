// /spinoff <task>: a new thread with the conversation compacted around the
// task, which starts there at once; the thread it came from stays as it is.
// Sent as a reply to one of the bot's replies, it spins off from that point.
import { randomBytes } from 'node:crypto';

const listWords = 'List every word I asked you to remember, separated by spaces, and nothing else. Reply NONE if there are none.';

export default {
  async run({ user }) {
    const first = 'lynx' + randomBytes(3).toString('hex');
    const second = 'stoat' + randomBytes(3).toString('hex');

    const a = await user.createThread('Spinoff source');
    const told1 = await user.send(`Remember this word: ${first}. Reply with only OK.`, { thread: a });
    const reply1 = await user.waitForReply({ thread: a, after: told1.id });
    const told2 = await user.send(`Remember this word too: ${second}. Reply with only OK.`, { thread: a });
    await user.waitForReply({ thread: a, after: told2.id });

    /**
     * Send a /spinoff and follow it: the confirmation here, the new thread it
     * links to, and the task's finished reply there. Returns the new thread's
     * id and all the bot said in it.
     */
    async function spinoff(opts) {
      const sent = await user.send(`/spinoff ${listWords}`, { thread: a, ...opts });
      const confirm = await user.waitFor((m) => m.thread === a && /Spun off into/.test(m.text),
        { after: sent.id, what: 'the "Spun off into" confirmation', timeout: 60_000 });
      const s = Number(confirm.buttons.flat().find((b) => b.url)?.url?.match(/\/(\d+)$/)?.[1]);
      if (!s) throw new Error(`The confirmation has no link to the new thread: ${JSON.stringify(confirm.buttons)}`);
      // The new thread opens with the branch's banner (which has a 🌱 Branch
      // button of its own) and the task's You line; the compact runs, then the
      // task: its reply is the finished one after the You line.
      const youLine = await user.waitFor((m) => m.thread === s && /^You: /.test(m.text), { after: sent.id, what: `the task's You line in t${s}`, timeout: 60_000 });
      // The compact is a turn of its own, finished with "🗜️ Context compacted".
      const done = await user.waitFor((m) => m.thread === s && m.buttons.flat().some((b) => b.data === 'branch:pick') && !/Context compacted/.test(m.text),
        { after: youLine.id, what: `the task's reply in t${s}`, timeout: 240_000 });
      // Nothing here past the confirmation: this thread carries on unchanged.
      const stray = user.messages().filter((m) => !m.out && m.id > sent.id && m.thread === a && m.id !== confirm.id);
      if (stray.length) throw new Error(`The source thread got more than the confirmation: ${stray.map((m) => m.text.slice(0, 60)).join('; ')}`);
      const said = user.messages().filter((m) => !m.out && m.thread === s && m.id <= done.id).map((m) => m.text).join('\n');
      if (!/Context compacted/.test(said)) throw new Error(`No sign of the compact in t${s}:\n${said.slice(0, 600)}`);
      return { s, answer: done.text };
    }

    // From where the conversation is now: both words.
    const now = await spinoff();
    if (now.s === a) throw new Error('The spinoff ran in the source thread');
    if (!now.answer.includes(first) || !now.answer.includes(second)) {
      throw new Error(`The spinoff lost a word (want ${first} ${second}): ${now.answer.slice(0, 200)}`);
    }

    // The memory guard counts every claude started in the last 30 s as memory
    // already taken; on a machine short of it, the next spawn waits that out.
    await new Promise((r) => setTimeout(r, 30_000));

    // As a reply to the first OK: before the second word was told.
    const back = await spinoff({ replyTo: reply1.id });
    if (back.s === now.s) throw new Error('The second spinoff reused the first one\'s thread');
    if (!back.answer.includes(first)) throw new Error(`The spinoff from the first reply lost ${first}: ${back.answer.slice(0, 200)}`);
    if (back.answer.includes(second)) throw new Error(`The spinoff from the first reply knows ${second}, told after that point`);
  },
};
