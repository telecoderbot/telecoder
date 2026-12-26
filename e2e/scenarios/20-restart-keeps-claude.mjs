// A restart of the bot leaves its claudes running (the Claude host, under the
// launcher). First between turns: a background command finishes in the seconds
// no bot is there, and the new bot still brings what Claude says about it to
// the chat, once, from the same claude. Then in the middle of a turn, which goes
// on: its reply comes as usual, once, and nobody is told of an interruption.

import { writeFileSync } from 'node:fs';
import path from 'node:path';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export default {
  launcher: true,
  async run({ user, bot, sandbox }) {
    const go = path.join(sandbox, 'go');
    const sent = await user.send(
      'Run this with the Bash tool, run_in_background set to true, description "waiter". Don\'t wait for it: ' +
      'once it is started, reply with only STARTED. When you are told it has finished, read its output and reply with only the last word it printed. ' +
      'Remember the word PELICAN for later.\n\n' +
      `python3 -c "import os,time\nwhile not os.path.exists('${go}'): time.sleep(0.2)\nprint('BAN' + 'ANA42')"`,
    );
    await user.waitForReply({ after: sent.id, timeout: 120_000 });

    const asked = await user.send('/botrestart one');
    await bot.waitForLog(/\[ClaudeHost\] bot \d+ disconnected, keeping its 1 claude/g, 'claude kept over the restart');
    writeFileSync(go, '');
    const [, pid] = await bot.waitForLog(/\[Adopt\] \S+: claude kept running \(pid (\d+)\)/g, 'claude taken over');
    await user.waitFor((m) => /BANANA42/.test(m.text), { after: asked.id, what: 'the reply to the finished command', timeout: 90_000 });
    const all = await user.waitForQuiet({ after: asked.id });
    const times = all.filter((m) => /BANANA42/.test(m.text)).length;
    if (times !== 1) throw new Error(`The reply came ${times} times`);
    if (all.some((m) => /interrupted/i.test(m.text))) throw new Error('The chat was told a task was interrupted');

    // An ordinary turn, in the claude from before the restart.
    const word = await user.send('Which word did I ask you to remember? Reply with only that word.');
    const reply = await user.waitForReply({ after: word.id, timeout: 90_000 });
    if (!/PELICAN/.test(reply.text)) throw new Error(`Expected PELICAN: ${reply.text}`);
    if (!alive(Number(pid))) throw new Error('The claude was replaced after all');

    // In the middle of a turn.
    const long = await user.send('Run this with the Bash tool in the foreground, then reply with only FINISHED: python3 -c "import time; time.sleep(25)"');
    await wait(12_000);
    await user.send('/botrestart one');
    await bot.waitForLog(/\[Adopt\] \S+: claude kept running/g, 'claude taken over in the middle of a turn', { n: 2 });
    await user.waitForReply({ after: long.id, timeout: 90_000 });
    const ends = (await user.waitForQuiet({ after: long.id })).filter((m) => /FINISHED/.test(m.text)).length;
    if (ends !== 1) throw new Error(`The reply of the turn that ran came ${ends} times`);
    const again = await user.send('And once more, which word did I ask you to remember? Reply with only that word.');
    const second = await user.waitForReply({ after: again.id, timeout: 120_000 });
    if (!/PELICAN/.test(second.text)) throw new Error(`Expected PELICAN after the second restart: ${second.text}`);
    if (!alive(Number(pid))) throw new Error('The claude was replaced after all');
    if (user.messages().some((m) => /interrupted/i.test(m.text))) throw new Error('The chat was told a task was interrupted');
  },
};
