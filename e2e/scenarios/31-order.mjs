// What is sent goes to Claude in the order it was sent, whatever the bot is doing
// just then: away, stopping a turn for a /steer, or compacting for a /refocus. And a
// /cancel reaches a message from the moment it's sent.

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (word) => `Reply with only this word: ${word}`;

export default {
  async run({ user, bot }) {
    /** One right behind the other, without waiting to see what the bot makes of it. */
    const send = (text) => user.client.sendText(user.peer, text);
    /** The replies after `sent` have to be these, in this order. */
    async function expectReplies(sent, ...words) {
      let after = sent.id;
      for (const word of words) {
        const reply = await user.waitFor(
          // How a compact and a stopped turn close has that button too.
          (m) => m.buttons.flat().some((b) => /Branch$/.test(b.text)) && !/Context compacted|^🛑 Cancelled/.test(m.text),
          { after, what: `the reply ${word}`, timeout: 180_000 },
        );
        if (!reply.text.includes(word)) throw new Error(`Expected ${word} here: ${reply.text.slice(0, 200)}`);
        after = reply.id;
      }
    }

    // While there's no bot, and longer than a message used to be waited for.
    await bot.goAway();
    const away = await send(say('HERON'));
    await wait(35_000);
    await send(say('OTTER'));
    bot.startAgain();
    await expectReplies(away, 'HERON', 'OTTER');

    const long = await send('Run this with the Bash tool in the foreground, with a timeout of 120000, and then reply with only FINISHED: ' +
      'python3 -c "import time; time.sleep(90)"');
    await user.waitFor((m) => /Running/.test(m.text), { after: long.id, what: 'the command to start', timeout: 60_000 });
    const steer = await send(`/steer ${say('BADGER')}`);
    await send(say('PLOVER'));
    await expectReplies(steer, 'BADGER', 'PLOVER');

    const refocus = await send(`/refocus ${say('MARTEN')}`);
    await user.waitFor((m) => /^🎯/.test(m.text), { after: refocus.id, what: 'the notice that it compacts' });
    await send(say('CURLEW'));
    await expectReplies(refocus, 'MARTEN', 'CURLEW');

    // Each caught a little further on its way.
    for (const ms of [0, 400, 800]) {
      await send(say('MAGPIE'));
      await wait(ms);
      await send('/cancel');
      await expectReplies(await send(say('DUNLIN')), 'DUNLIN');
    }

    const said = (await user.waitForQuiet({ after: away.id })).map((m) => m.text);
    if (said.some((text) => /^MAGPIE/.test(text))) throw new Error('A message went to Claude after its /cancel');
    if (!said.some((text) => /Context compacted/.test(text))) throw new Error('No sign of the compact');
    // At the start: the status line under a reply can repeat the prompt.
    if (said.some((text) => /^FINISHED/.test(text))) throw new Error('The /steer let the turn go on');
  },
};
