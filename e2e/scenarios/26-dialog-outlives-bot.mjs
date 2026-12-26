// A dialog of Claude Code's that is in the chat when the bot crashes or restarts
// stays the question it was: a tap from while there was no bot counts, and so do
// a message in answer to it and a /cancel after the restart. It is never asked
// twice, and Claude's process is the same one all the way.
// The sandbox's settings make every `touch` ask (lib/bot.mjs resetSandbox).

import { existsSync } from 'node:fs';
import path from 'node:path';

const KEPT = /\[Adopt\] \S+: claude kept running \(pid (\d+)\)/g;

export default {
  launcher: true,
  crashes: true,
  async run({ user, bot, sandbox }) {
    const made = (file) => existsSync(path.join(sandbox, file));
    const questionsSince = (id) => user.messages().filter((m) => !m.out && m.id > id && /^⌨️/.test(m.text)).length;
    const askFor = async (file) => {
      const sent = await user.send(`Run exactly this command with the Bash tool, nothing else, and then reply with only DONE: touch ${file}`);
      const question = await user.waitForButton(/^1\. Yes/, { after: sent.id, what: `the permission question for ${file}`, timeout: 90_000 });
      return { sent, question };
    };

    // Tapped while there is no bot.
    const first = await askFor('first.txt');
    await bot.crash();
    if (made('first.txt')) throw new Error('first.txt exists before the tap');
    await user.tap(first.question, /^1\. Yes/);
    await bot.waitForLog(KEPT, 'claude taken over after a crash');
    const done = await user.waitForReply({ after: first.question.id, timeout: 90_000 });
    if (!/DONE/.test(done.text)) throw new Error(`Expected DONE: ${done.text}`);
    if (!made('first.txt')) throw new Error('first.txt was not created after Yes');
    if (questionsSince(first.sent.id) !== 1) throw new Error('The permission question came more than once');
    const answered = await user.latest(first.question);
    if (!/✅ Answered: 1\. Yes/.test(answered.text) || answered.buttons.length > 0) throw new Error(`The question was left open: ${answered.text}`);

    // Answered with a message, after a restart.
    const asked = await user.send(
      'Use the AskUserQuestion tool to ask me which fruit I want, with the options Apple and Banana. Then reply with only the fruit I gave you, in capitals.');
    const fruit = await user.waitForButton(/Banana/, { after: asked.id, what: "Claude's question about fruit", timeout: 90_000 });
    await user.send('/botrestart one');
    await bot.waitForLog(KEPT, 'claude taken over after a restart', { n: 2 });
    const kiwi = await user.send('Kiwi');
    const reply = await user.waitFor((m) => !m.out && m.id > fruit.id && /KIWI/.test(m.text), { after: asked.id, what: 'the reply with KIWI', timeout: 90_000 });
    await user.waitForQuiet({ after: kiwi.id });
    if (questionsSince(asked.id) !== 1) throw new Error('The question about fruit came more than once');
    if (user.messages().filter((m) => !m.out && m.id > asked.id && /KIWI/.test(m.text)).length !== 1) throw new Error(`KIWI came more than once: ${reply.text}`);

    // Cancelled after a crash.
    const last = await askFor('never.txt');
    await bot.crash();
    await bot.waitForLog(KEPT, 'claude taken over after a second crash', { n: 3 });
    await user.send('/cancel');
    await user.waitFor((m) => m.id === last.question.id && m.buttons.length === 0, { after: last.sent.id, what: 'the question to be closed', timeout: 30_000 });
    const next = await user.send('Reply with only the word STILL');
    const still = await user.waitForReply({ after: next.id, timeout: 90_000 });
    if (!/STILL/.test(still.text)) throw new Error(`Expected STILL: ${still.text}`);
    if (made('never.txt')) throw new Error('never.txt was created after /cancel');

    const pids = new Set([...bot.logText().matchAll(KEPT)].map((m) => m[1]));
    if (pids.size !== 1) throw new Error(`Not one claude all the way: ${[...pids].join(', ')}`);
    if (user.messages().some((m) => !m.out && /interrupted/i.test(m.text))) throw new Error('The chat was told a task was interrupted');
  },
};
