// 🌱 Branch on a bot with threads: tapping it on a reply opens a new thread
// that carries the conversation up to that reply, and no further. The thread
// it came from carries on unchanged. /branch <prompt> opens one too, which starts
// on the prompt by itself, with the whole conversation.
import { randomBytes } from 'node:crypto';

export default {
  async run({ user }) {
    const first = 'heron' + randomBytes(3).toString('hex');
    const second = 'badger' + randomBytes(3).toString('hex');
    const ask = 'List every word I asked you to remember, separated by spaces, and nothing else. Reply NONE if there are none.';

    const a = await user.createThread('Branch source');
    const told1 = await user.send(`Remember this word: ${first}. Reply with only OK.`, { thread: a });
    const reply1 = await user.waitForReply({ thread: a, after: told1.id });
    const told2 = await user.send(`Remember this word too: ${second}. Reply with only OK.`, { thread: a });
    await user.waitForReply({ thread: a, after: told2.id });

    // Branch from the first reply: before the second word was told.
    const tappedAt = Math.max(...user.messages().map((m) => m.id));
    await user.tap(await user.latest(reply1), /Branch$/);

    // Here: a confirmation in the source thread, linking to the new one.
    const confirm = await user.waitFor((m) => m.thread === a && /Branched into a new thread/.test(m.text),
      { after: tappedAt, what: 'the "Branched into a new thread" confirmation', timeout: 60_000 });
    const link = confirm.buttons.flat().find((b) => b.url)?.url;
    const linked = Number(link?.match(/\/(\d+)$/)?.[1]);
    if (!linked) throw new Error(`The confirmation has no link to the new thread: ${JSON.stringify(confirm.buttons)}`);
    // The tapped 🌱 Branch became the way to the branch.
    const tapped = await user.latest(reply1);
    if (tapped.buttons.flat().some((b) => b.data === 'branch:pick')) {
      throw new Error(`The tapped reply still has its 🌱 Branch button: ${tapped.buttons.flat().map((b) => b.text).join(' | ')}`);
    }

    // There: the new thread, with its banner, at the id the link names.
    const banner = await user.waitFor((m) => m.thread !== null && m.thread !== a, { after: tappedAt, what: 'a message in the new thread', timeout: 60_000 });
    const b = banner.thread;
    if (b !== linked) throw new Error(`The link points to t${linked}, but the branch's messages are in t${b}`);

    const askedB = await user.send(ask, { thread: b });
    await user.waitForReply({ thread: b, after: askedB.id });
    const textB = user.messages().filter((m) => !m.out && m.id > askedB.id && m.thread === b).map((m) => m.text).join('\n');
    if (!textB.includes(first)) throw new Error(`The branch lost the word from before the branch point (${first}): ${textB.slice(-200)}`);
    if (textB.includes(second)) throw new Error(`The branch knows the word told after the branch point (${second})`);

    // The source thread still has both.
    const askedA = await user.send(ask, { thread: a });
    await user.waitForReply({ thread: a, after: askedA.id });
    const textA = user.messages().filter((m) => !m.out && m.id > askedA.id && m.thread === a).map((m) => m.text).join('\n');
    if (!textA.includes(first) || !textA.includes(second)) throw new Error(`The source thread lost a word: ${textA.slice(-200)}`);

    // The memory guard counts every claude started in the last 30 s as memory
    // already taken; on a machine short of it, the next spawn waits that out.
    await new Promise((r) => setTimeout(r, 30_000));

    // /branch <prompt>: nothing is sent in the new thread, and yet it answers.
    const sent = await user.send(`/branch ${ask}`, { thread: a });
    const went = await user.waitFor((m) => m.thread === a && /Branched into a new thread/.test(m.text),
      { after: sent.id, what: 'the confirmation of /branch <prompt>', timeout: 60_000 });
    const c = Number(went.buttons.flat().find((x) => x.url)?.url?.match(/\/(\d+)$/)?.[1]);
    if (!c || c === a || c === b) throw new Error(`/branch <prompt> has no thread of its own: ${JSON.stringify(went.buttons)}`);
    const youLine = await user.waitFor((m) => m.thread === c && /^You: /.test(m.text),
      { after: sent.id, what: `the prompt's You line in t${c}`, timeout: 60_000 });
    const answer = await user.waitForReply({ thread: c, after: youLine.id });
    const textC = user.messages().filter((m) => !m.out && m.id > youLine.id && m.id <= answer.id && m.thread === c).map((m) => m.text).join('\n');
    if (!textC.includes(first) || !textC.includes(second)) throw new Error(`The branch started on its prompt without the conversation: ${textC.slice(-200)}`);
  },
};
