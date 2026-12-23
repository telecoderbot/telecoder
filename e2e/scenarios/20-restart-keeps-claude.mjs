// A restart of the bot leaves its claudes running (the Claude host, under the
// launcher). First between turns: a background command finishes in the seconds
// no bot is there, and the new bot still brings what Claude says about it to
// the chat, once, from the same claude. Then in the middle of a turn, which
// ends with the bot: the chat is told, and the next message carries on in the
// same conversation.

import { writeFileSync } from 'node:fs';
import path from 'node:path';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Wait for the `n`th match of `pattern` in the launcher's output. */
async function waitForLog(bot, pattern, what, n = 1, timeout = 60_000) {
  const end = Date.now() + timeout;
  for (;;) {
    const found = [...bot.logText().matchAll(pattern)][n - 1];
    if (found) return found;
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
      'once it is started, reply with only STARTED. When you are told it has finished, read its output and reply with only the last word it printed. ' +
      'Remember the word PELICAN for later.\n\n' +
      `python3 -c "import os,time\nwhile not os.path.exists('${go}'): time.sleep(0.2)\nprint('BAN' + 'ANA42')"`,
    );
    await user.waitForReply({ after: sent.id, timeout: 120_000 });

    const asked = await user.send('/botrestart one');
    await waitForLog(bot, /\[ClaudeHost\] bot \d+ disconnected, keeping its 1 claude/g, 'claude kept over the restart');
    writeFileSync(go, '');
    const [, pid] = await waitForLog(bot, /\[Adopt\] \S+: claude kept running \(pid (\d+)\)/g, 'claude taken over');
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

    // In the middle of a turn: that one ends with the bot.
    const long = await user.send('Run this with the Bash tool in the foreground, then reply with only DONE: python3 -c "import time; time.sleep(60)"');
    await wait(12_000);
    await user.send('/botrestart one');
    await user.waitFor((m) => /I was interrupted/.test(m.text), { after: long.id, what: 'the interrupted notice', timeout: 60_000 });
    if (alive(Number(pid))) throw new Error('A claude in the middle of a turn was left running');
    const again = await user.send('And once more, which word did I ask you to remember? Reply with only that word.');
    const second = await user.waitForReply({ after: again.id, timeout: 120_000 });
    if (!/PELICAN/.test(second.text)) throw new Error(`Expected PELICAN after the second restart: ${second.text}`);
  },
};
