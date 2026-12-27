// A turn outlives its bot. Claude goes on working while the bot crashes or
// restarts, and the next bot goes on with the turn: in the same live message,
// with one reply. A message that was waiting still reaches Claude at its next
// step, and /cancel still stops the turn.

import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const KEPT = /\[Adopt\] \S+: claude kept running \(pid (\d+)\)/g;

/** Whether a process with `text` on its command line runs. */
function running(text) {
  try { execFileSync('pgrep', ['-f', text]); return true; } catch { return false; }
}

export default {
  launcher: true,
  crashes: true,
  async run({ user, bot, sandbox }) {
    /** Have Claude run a command that ends once `go` is there, and prints `word`. Resolves once it runs. */
    const command = async (go, word) => {
      const file = path.join(sandbox, go);
      const sent = await user.send(
        'Run this with the Bash tool in the foreground, and when it is done reply with only the last word it printed.\n\n' +
        `python3 -c "import os,time\nwhile not os.path.exists('${file}'): time.sleep(0.2)\nprint('${word.slice(0, 3)}' + '${word.slice(3)}')"`,
      );
      const live = await user.waitFor((m) => !m.out && /Running/.test(m.text), { after: sent.id, what: 'the command in the live message', timeout: 90_000 });
      return { sent, live, file, end: () => writeFileSync(file, '') };
    };
    const once = async (after, word) => {
      const times = (await user.waitForQuiet({ after })).filter((m) => !m.out && m.text.includes(word)).length;
      if (times !== 1) throw new Error(`${word} came ${times} times`);
    };

    // The bot crashes, and the command ends while there is none.
    const first = await command('go-1', 'BANANA42');
    await bot.crash();
    first.end();
    const [, pid] = await bot.waitForLog(KEPT, 'claude taken over after a crash');
    const reply = await user.waitForReply({ after: first.sent.id, timeout: 90_000 });
    if (!/BANANA42/.test(reply.text)) throw new Error(`Expected BANANA42: ${reply.text}`);
    if (reply.id !== first.live.id) throw new Error('The reply is not in the live message the turn had before the crash');
    await once(first.sent.id, 'BANANA42');

    // A restart, with a message waiting that Claude gets as soon as the command ends.
    const second = await command('go-2', 'CHERRY7');
    const extra = await user.send('Put the word KIWI in front of that reply.');
    await user.waitFor((m) => !m.out && /^⏳ Queued/.test(m.text), { after: extra.id, what: 'the notice that it is waiting', timeout: 20_000 });
    await user.send('/botrestart one');
    await bot.waitForLog(KEPT, 'claude taken over after a restart', { n: 2 });
    second.end();
    const both = await user.waitForReply({ after: second.sent.id, timeout: 90_000 });
    if (!/KIWI[\s\S]*CHERRY7/.test(both.text)) throw new Error(`Expected KIWI and CHERRY7: ${both.text}`);
    await once(second.sent.id, 'KIWI');

    // Stopped by the bot after the one it started with.
    const third = await command('go-3', 'NEVER99');
    await bot.crash();
    await bot.waitForLog(KEPT, 'claude taken over after a second crash', { n: 3 });
    if (!running(third.file)) throw new Error('The command ended with the bot');
    const cancel = await user.send('/cancel');
    await user.waitForQuiet({ after: third.sent.id, quietMs: 4000 });
    if (running(third.file)) throw new Error('/cancel left the command running');
    const last = await user.send('Reply with only the word STILL');
    const still = await user.waitForReply({ after: last.id, timeout: 90_000 });
    if (!/STILL/.test(still.text)) throw new Error(`Expected STILL: ${still.text}`);

    const pids = new Set([...bot.logText().matchAll(KEPT)].map((m) => m[1]));
    if (pids.size !== 1 || !pids.has(pid)) throw new Error(`Not one claude all the way: ${[...pids].join(', ')}`);
    // What the log says of those turns: how each ended, over the bots it had, and nothing that was said.
    const ends = [...bot.logText().matchAll(/^\S+Z \[TeleCoder Test\] \[Turns\] \S+: message \d+ (\w+) after [\dms ]+, began [\dms ]+ after it was sent, went on over a restart, conversation \w{8}$/gm)].map((m) => m[1]);
    if (ends.join() !== 'done,done,stopped') throw new Error(`The log has those turns as: ${ends.join(', ')}`);
    if (/\[Turns\].*(BANANA|KIWI|python)/.test(bot.logText())) throw new Error('The log has something that was said in a turn');
    const all = user.messages().filter((m) => !m.out);
    if (all.some((m) => /interrupted/i.test(m.text))) throw new Error('The chat was told a task was interrupted');
    if (all.some((m) => m.id > cancel.id && /NEVER99/.test(m.text))) throw new Error('The cancelled turn went on');
  },
};
