// What the bot is doing at Claude's keyboard when it crashes doesn't cost the
// chat its Claude. A /btw is asked again and answered once, next to a turn that
// goes on, and a name on its way to Claude doesn't end up in the next prompt.

import { writeFileSync } from 'node:fs';
import path from 'node:path';

const KEPT = /\[Adopt\] \S+: claude kept running \(pid (\d+)\)/g;

export default {
  launcher: true,
  crashes: true,
  async run({ user, bot, sandbox }) {
    const from = (id) => user.messages().filter((m) => !m.out && m.id > id);

    // A side question, while a turn waits for its command.
    const go = path.join(sandbox, 'go');
    const turn = await user.send(
      'Remember the word PAPAYA. Run this with the Bash tool in the foreground, and when it is done reply with only FINISHED.\n\n'
      + `python3 -c "import os,time\nwhile not os.path.exists('${go}'): time.sleep(0.2)"`);
    await user.waitFor((m) => /Running/.test(m.text), { after: turn.id, what: 'the command in the live message', timeout: 90_000 });
    const aside = await user.send('/btw Which word did I ask you to remember? Give the word, and then a story of about 150 words about it.');
    const notice = await user.waitFor((m) => /asking on the side/.test(m.text), { after: aside.id, what: 'the notice of the /btw' });
    await bot.crash();
    await bot.waitForLog(KEPT, 'claude taken over after a crash');
    const isAnswer = (m) => m.id !== notice.id && /^💬 \/btw/.test(m.text);
    const answer = await user.waitFor(isAnswer, { after: aside.id, what: 'the answer to the /btw', timeout: 90_000 });
    if (!/papaya/i.test(answer.text)) throw new Error(`Expected PAPAYA: ${answer.text.slice(0, 200)}`);
    const receipt = await user.latest(notice);
    if (!/ · \d+s$/.test(receipt.text)) throw new Error(`The notice doesn't say how long it took: ${receipt.text}`);

    writeFileSync(go, '');
    const reply = await user.waitForReply({ after: turn.id, timeout: 90_000 });
    if (!/FINISHED/.test(reply.text)) throw new Error(`Expected FINISHED: ${reply.text}`);
    await user.waitForQuiet({ after: turn.id });
    if (from(aside.id).filter(isAnswer).length !== 1) throw new Error('The /btw was answered more than once');
    if (from(aside.id).some((m) => /^⌨️/.test(m.text))) throw new Error('The /btw panel was taken for a dialog');

    // A name for the chat, which the bot types at Claude as /rename.
    const named = await user.send('/topic Fruit basket');
    await user.waitFor((m) => /Fruit basket/.test(m.text), { after: named.id, what: 'the reply to /topic' });
    await bot.crash();
    await bot.waitForLog(KEPT, 'claude taken over after a second crash', { n: 2 });
    // Left in the box, it would take this along as part of the name, and no turn would start.
    const last = await user.send('Reply with only the word STILL');
    const still = await user.waitForReply({ after: last.id, timeout: 90_000 });
    if (!/STILL/.test(still.text)) throw new Error(`Expected STILL: ${still.text}`);

    const pids = new Set([...bot.logText().matchAll(KEPT)].map((m) => m[1]));
    if (pids.size !== 1) throw new Error(`Not one claude all the way: ${[...pids].join(', ')}`);
  },
};
