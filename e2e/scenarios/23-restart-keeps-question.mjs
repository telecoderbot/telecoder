// A question of Claude's that is open when the bot restarts stays the same
// question: asked once, its buttons still work, and an answer typed while no
// bot is there counts. Claude asks these in a turn it starts itself, when a
// background command ends.

import { writeFileSync } from 'node:fs';
import path from 'node:path';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait for the `n`th match of `pattern` in the launcher's output. */
async function waitForLog(bot, pattern, what, n, timeout = 60_000) {
  const end = Date.now() + timeout;
  while ([...bot.logText().matchAll(pattern)].length < n) {
    if (bot.exited() || Date.now() > end) throw new Error(`No ${what} in the bot's log`);
    await wait(50);
  }
}

export default {
  launcher: true,
  async run({ user, bot, sandbox }) {
    const go = path.join(sandbox, 'go');
    const sent = await user.send(
      'Run this with the Bash tool, run_in_background set to true, description "waiter". Don\'t wait for it: ' +
      'once it is started, reply with only STARTED. When you are told it has finished, call the telecoder_ask_user tool with the question ' +
      '"Pick a fruit" and the options Apple and Pear. When that returns, call it once more, with the question "Pick a tree" and the options Oak and Elm. ' +
      'Then reply with only FRUIT=<my first answer> TREE=<my second answer>.\n\n' +
      `python3 -c "import os,time\nwhile not os.path.exists('${go}'): time.sleep(0.2)\nprint('done')"`,
    );
    await user.waitForReply({ after: sent.id, timeout: 120_000 });
    writeFileSync(go, '');
    const fruit = await user.waitForButton(/Pear/, { after: sent.id, what: 'the first question', timeout: 90_000 });

    // Tapped once the new bot is there.
    await user.send('/botrestart one');
    await waitForLog(bot, /\[Adopt\] \S+: claude kept running/g, 'claude taken over', 1);
    await user.tap(fruit, /Pear/);
    const tree = await user.waitForButton(/Elm/, { after: fruit.id, what: 'the second question', timeout: 60_000 });

    // Answered in words while no bot is there.
    await user.send('/botrestart one');
    await waitForLog(bot, /\[ClaudeHost\] bot \d+ disconnected, keeping its 1 claude/g, 'claude kept over the second restart', 2);
    const typed = await user.send('Birch');
    await user.waitFor((m) => !m.out && /FRUIT=\W*Pear/i.test(m.text) && /TREE=\W*Birch/i.test(m.text), { after: typed.id, what: 'Claude repeating both answers', timeout: 90_000 });

    const all = await user.waitForQuiet({ after: sent.id });
    for (const [question, answer] of [['Pick a fruit', /✅.*Pear/], ['Pick a tree', /✏️ Birch/]]) {
      const asked = all.filter((m) => !m.out && m.text.startsWith(`❓ ${question}`));
      if (asked.length !== 1) throw new Error(`"${question}" was asked ${asked.length} times`);
      if (!answer.test(asked[0].text)) throw new Error(`"${question}" doesn't show its answer: ${asked[0].text}`);
      if (asked[0].buttons.length > 0) throw new Error(`"${question}" still has its buttons`);
    }
    if (all.some((m) => /interrupted/i.test(m.text))) throw new Error('The chat was told a task was interrupted');
  },
};
