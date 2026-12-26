// A tool ends while the bot is away for longer than Claude Code waits for its
// hook, so Claude goes on without the message that was waiting. The next bot gets
// told of the tool all the same, but an answer to that reaches nobody any more. The
// message has to go with the tool after it, and not count as passed on before.

import { writeFileSync } from 'node:fs';
import path from 'node:path';

const KEPT = /\[Adopt\] \S+: claude kept running/g;

export default {
  launcher: true,
  crashes: true,
  async run({ user, bot, sandbox }) {
    const go = (n) => path.join(sandbox, `go-${n}`);
    const command = (n, word) =>
      `python3 -c "import os,time\nwhile not os.path.exists('${go(n)}'): time.sleep(0.2)\nprint('${word.slice(0, 3)}' + '${word.slice(3)}')"`;
    const sent = await user.send(
      'Run these two commands with the Bash tool in the foreground, the second only once the first is done. '
      + 'When both are done reply with only the last word the second one printed.\n\n'
      + `${command(1, 'BANANA42')}\n\n${command(2, 'CHERRY7')}`,
    );
    const runs = (n) => user.waitFor((m) => !m.out && /Running/.test(m.text) && m.text.includes(`go-${n}`),
      { after: sent.id, what: `command ${n} in the live message`, timeout: 90_000 });
    await runs(1);
    const extra = await user.send('Put the word KIWI in front of that reply.');
    const notice = await user.waitFor((m) => !m.out && /^⏳ Queued/.test(m.text), { after: extra.id, what: 'the notice that it is waiting', timeout: 20_000 });

    // After a second crash in a row the launcher waits 5 seconds, which is what the hook does too.
    await bot.crash();
    await bot.waitForLog(KEPT, 'claude taken over after a crash');
    await bot.crash();
    writeFileSync(go(1), '');
    await bot.waitForLog(KEPT, 'claude taken over after a second crash', { n: 2 });
    await runs(2);
    const before = await user.latest(notice);
    if (!/^⏳ Queued/.test(before.text)) throw new Error(`Claude can't have the message yet, but the notice says: ${before.text}`);

    writeFileSync(go(2), '');
    const reply = await user.waitForReply({ after: sent.id, timeout: 90_000 });
    if (!/KIWI[\s\S]*CHERRY7/.test(reply.text)) throw new Error(`Expected KIWI and CHERRY7: ${reply.text}`);
    const after = await user.latest(notice);
    if (!/^📨 Passed to Claude/.test(after.text)) throw new Error(`Expected the notice to say Claude has the message: ${after.text}`);
    const times = (await user.waitForQuiet({ after: sent.id })).filter((m) => !m.out && /KIWI/.test(m.text) && m.id !== notice.id).length;
    if (times !== 1) throw new Error(`KIWI came ${times} times`);
  },
};
