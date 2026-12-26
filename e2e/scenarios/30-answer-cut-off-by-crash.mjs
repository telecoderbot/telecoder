// The bot crashes while it types an answer into one of Claude Code's dialogs. The
// next one finds the note half open or the row half typed, and types it again: Claude
// gets the answer whole and once, and the chat isn't asked again.
// The sandbox's settings make every `touch` ask (lib/bot.mjs resetSandbox).

import { existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const KEPT = /\[Adopt\] \S+: claude kept running \(pid (\d+)\)/g;
/** The bot got a message or a tap. */
const ARRIVED = /\[auth\] \S+ ALLOWED/g;
/** An answer that takes more than a row of claude's screen. */
const LONG = 'the ripest mango of the whole market, picked this very morning, and please let it be a big one, since it has to do for all four of us at the table tonight';

export default {
  launcher: true,
  crashes: true,
  async run({ user, bot, sandbox }) {
    const questionsSince = (id) => user.messages().filter((m) => !m.out && m.id > id && /^⌨️/.test(m.text));
    let crashes = 0;
    /**
     * Answer with a message, and crash the bot so long after that came in. It begins to
     * type within 0.2 s, and takes about 1.5: to the row, the note open, the line cleared,
     * the text, and Enter.
     */
    const answerAndCrash = async (text, afterMs) => {
      const before = [...bot.logText().matchAll(ARRIVED)].length;
      const answer = await user.send(text);
      await bot.waitForLog(ARRIVED, 'the answer to come in', { n: before + 1 });
      await sleep(afterMs);
      await bot.crash();
      await bot.waitForLog(KEPT, 'claude taken over after a crash', { n: ++crashes });
      return answer;
    };

    // A note to a No.
    for (const [file, word, afterMs] of [['one.txt', 'PELICAN', 700], ['two.txt', 'OSPREY', 1500]]) {
      const sent = await user.send(`Run exactly this command with the Bash tool, nothing else, and then reply with only DONE: touch ${file}`);
      await user.waitForButton(/^1\. Yes/, { after: sent.id, what: `the permission question for ${file}`, timeout: 90_000 });
      const note = await answerAndCrash(`Make no file at all, and reply with only the word ${word}`, afterMs);
      const reply = await user.waitForReply({ after: note.id, timeout: 90_000 });
      if (!reply.text.includes(word)) throw new Error(`Expected ${word}: ${reply.text}`);
      if (existsSync(path.join(sandbox, file))) throw new Error(`${file} was made after a No`);
      if (questionsSince(sent.id).length !== 1) throw new Error(`The permission question for ${file} came more than once`);
    }

    // An answer of one's own among several, which stays in the dialog until Submit.
    const asked = await user.send(
      'Use the AskUserQuestion tool once, with one question, multiSelect on: which fruits do I want, with the options Apple and Banana. ' +
      'Then reply with only a copy of every answer I gave, and nothing left out.');
    const fruits = await user.waitForButton(/Banana/, { after: asked.id, what: "Claude's question about fruits", timeout: 90_000 });
    await answerAndCrash(LONG, 1200);
    const again = await user.waitForButton(/^Submit$/, { after: fruits.id, what: 'the question again, with the answer in it', timeout: 60_000 });
    if (again.text.split('the ripest mango').length !== 2 || !again.text.includes('at the table tonight')) {
      throw new Error(`The answer isn't in the question whole and once: ${again.text}`);
    }
    await user.tap(again, /^Submit$/);
    const reply = await user.waitForReply({ after: again.id, timeout: 90_000 });
    if (!/at the table tonight/.test(reply.text)) throw new Error(`Claude didn't get the whole answer: ${reply.text}`);
    if (questionsSince(asked.id).length !== 2) throw new Error(`The question about fruits came ${questionsSince(asked.id).length} times, not twice`);

    if (user.messages().some((m) => !m.out && /interrupted|didn't reach|wasn't delivered/i.test(m.text))) throw new Error('The chat was told something got lost');
  },
};
