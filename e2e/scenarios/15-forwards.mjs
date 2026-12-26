// Forwarded messages reach Claude as one prompt: the comment typed in the
// forward box and the forwards behind it make one turn, and /collect gathers
// forwards sent apart from each other until ✅ Send is tapped. What's collected is
// what was sent between the two, however fast, as it reads after an edit.
import { randomBytes } from 'node:crypto';

const word = (w) => w + randomBytes(3).toString('hex');

export default {
  async run({ user }) {
    /** Wait for the turn after `after`, and check it's the only one. Returns its text. */
    async function oneTurn(after) {
      await user.waitForReply({ after });
      const settled = await user.waitForQuiet({ after, quietMs: 10_000 });
      const turns = settled.filter((m) => m.buttons.flat().some((b) => b.data === 'branch:pick'));
      if (turns.length !== 1) throw new Error(`${turns.length} turns, not 1: ${turns.map((m) => m.text.slice(0, 60)).join(' / ')}`);
      return turns[0].text;
    }
    const mustHave = (reply, words, what) => {
      for (const w of words) if (!reply.includes(w)) throw new Error(`The reply to ${what} lacks ${w}: ${reply.slice(0, 200)}`);
    };

    // Two messages forwarded in one go, with a comment that needs both.
    const pair = [word('koala'), word('gecko')];
    const forwarded = await user.forward(pair.map((w) => `The secret word is ${w}.`), {
      comment: 'Each forwarded message holds a secret word. Reply with only both words, separated by a space.',
    });
    mustHave(await oneTurn(Math.max(...forwarded.map((m) => m.id))), pair, 'the forwards');

    // /collect: forwards sent apart, and the question typed after them.
    const start = await user.send('/collect');
    await user.waitForButton(/^✅ Send/, { after: start.id });
    const apart = [word('otter'), word('lemur')];
    await user.forward([`The secret word is ${apart[0]}.`]);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await user.forward([`The secret word is ${apart[1]}.`]);
    const question = await user.send('Reply with only the secret words in the forwarded messages, separated by a space.');

    // Nothing goes until Send, and the status counts what's in.
    const status = await user.waitForButton(/^✅ Send \(3\)$/, { after: question.id, timeout: 30_000 });
    const early = user.messages().filter((m) => m.id > start.id && m.buttons.flat().some((b) => b.data === 'branch:pick'));
    if (early.length) throw new Error(`A turn ran before Send was tapped: ${early[0].text.slice(0, 100)}`);

    await user.tap(status, /^✅ Send/);
    await user.waitFor((m) => m.id === status.id && /^📤 Sent 3 messages/.test(m.text), { after: status.id - 1, what: 'the status saying it was sent', timeout: 30_000 });
    mustHave(await oneTurn(status.id), apart, 'the collection');

    // Without waiting for the bot: a message right behind /collect, an edit, and a prompt right behind Send.
    const quick = (text) => user.client.sendText(user.peer, text);
    const collected = word('heron');
    const command = await quick('/collect Reply with teh word MAGPIE and nothing else.');
    const inIt = await quick(`The secret word is ${collected}.`);
    const both = await user.waitForButton(/^✅ Send \(2\)$/, { after: inIt.id, timeout: 30_000 });
    await user.client.editMessage({ chatId: user.peer, message: command.id, text: '/collect Reply with only the secret word in the next message.' });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const tapped = user.tap(both, /^✅ Send/);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const behind = await quick('Reply with only this word: CURLEW');
    await tapped;
    const isReply = (m) => m.buttons.flat().some((b) => b.data === 'branch:pick');
    const first = await user.waitFor(isReply, { after: both.id, what: 'the reply to the second collection' });
    mustHave(first.text, [collected], 'the second collection');
    const second = await user.waitFor(isReply, { after: Math.max(first.id, behind.id), what: 'the reply to the message behind it' });
    mustHave(second.text, ['CURLEW'], 'the message behind Send');
  },
};
