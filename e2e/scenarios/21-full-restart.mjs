// /botrestart full: the launcher itself restarts, and every claude with it. It
// asks first and names the background task it would end, exits with the code
// that asks a supervisor for a restart (this scenario plays the supervisor),
// leaves nothing of that claude running, and the conversation carries on after.

import { execFileSync } from 'node:child_process';
import path from 'node:path';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Processes with `text` on their command line. */
function running(text) {
  try { return execFileSync('pgrep', ['-f', text], { encoding: 'utf8' }).trim().split('\n'); } catch { return []; }
}

async function until(check, what, timeout = 60_000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await wait(200);
  }
}

export default {
  launcher: true,
  env: { AUTO_RESTORE_SESSION: 'true' },
  async run({ user, bot, sandbox }) {
    const never = path.join(sandbox, 'never-made');
    const sent = await user.send(
      'Run this with the Bash tool, run_in_background set to true, description "waiter". Don\'t wait for it: ' +
      'once it is started, reply with only STARTED. Remember the word PELICAN for later.\n\n' +
      `python3 -c "import os,time\nwhile not os.path.exists('${never}'): time.sleep(0.2)"`,
    );
    await user.waitForReply({ after: sent.id, timeout: 120_000 });
    if (!running(never).length) throw new Error('The background command is not running');

    const asked = await user.send('/botrestart full');
    const question = await user.waitFor((m) => /Restart TeleCoder completely\?/.test(m.text), { after: asked.id, what: 'the question' });
    if (!/• TeleCoder Test: 1 background task(\n|$)/.test(question.text)) throw new Error(`The task isn't named: ${question.text}`);
    if (!/can't tell what starts TeleCoder again/.test(question.text)) throw new Error(`No supervisor here, and no warning: ${question.text}`);
    if (bot.exited()) throw new Error('It restarted without waiting for an answer');

    await user.tap(question, /Restart everything/);
    await until(() => bot.exited(), 'the launcher to exit');
    const { code, signal } = bot.exited();
    if (code !== 75) throw new Error(`The launcher exited with ${code ?? signal}, not 75`);
    if (running(never).length) throw new Error('The background command outlived the restart');

    bot.startAgain();
    await user.waitFor((m) => /Reloaded and session restored/.test(m.text), { after: question.id, what: 'the recap', timeout: 90_000 });
    const word = await user.send('Which word did I ask you to remember? Reply with only that word.');
    const reply = await user.waitForReply({ after: word.id, timeout: 120_000 });
    if (!/PELICAN/.test(reply.text)) throw new Error(`Expected PELICAN: ${reply.text}`);
    // The tap that asked for it, delivered again, would restart it once more.
    if (bot.exited()) throw new Error('It restarted a second time');
  },
};
