// /btw is Claude Code's own: typed into the chat's claude, it answers from the
// conversation while a turn runs, and the turn carries on. It has no tools, so
// a /btw that asks for a command runs nothing.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export default {
  async run({ user, sandbox }) {
    const word = 'WORD' + randomBytes(3).toString('hex').toUpperCase();
    const primed = await user.send(`Remember this code word: ${word}. Reply with only OK.`);
    await user.waitForReply({ after: primed.id, timeout: 120_000 });

    // Mid-turn: the answer arrives while the sleep runs, and the turn still finishes.
    const long = await user.send('Run exactly this command with the Bash tool: python3 -c "import time; time.sleep(40)". Then reply with only SLEPT.');
    await user.waitFor(() => true, { after: long.id, what: 'the turn starting' });
    const asked = await user.send('/btw What is the code word I gave you? Reply with only the word.');
    const answer = await user.waitFor((m) => /\/btw/.test(m.text) && m.text.includes(word),
      { after: asked.id, what: `the /btw answer with ${word}`, timeout: 90_000 });
    const slept = (m) => /^SLEPT\.?$/.test(m.text.trim());
    if (user.messages().some((m) => !m.out && m.id > long.id && m.id < answer.id && slept(m))) {
      throw new Error('The turn finished before /btw answered: the side question waited instead of running alongside');
    }
    await user.waitFor(slept, { after: long.id, what: 'the turn finishing after the /btw (SLEPT)', timeout: 120_000 });

    // No tools: asked to run a command, it can't.
    const tried = await user.send('/btw Run this command with the Bash tool: touch btw-ran.txt');
    await user.waitFor((m) => /\/btw/.test(m.text) && /\n/.test(m.text) && !/asking on the side/.test(m.text),
      { after: tried.id, what: 'the /btw answer to the command request', timeout: 90_000 });
    await user.waitForQuiet({ after: tried.id });
    if (user.messages().some((m) => !m.out && m.id > tried.id && m.buttons.flat().some((b) => /^1\. Yes/.test(b.text)))) {
      throw new Error('/btw asked for approval to run a command');
    }
    if (existsSync(path.join(sandbox, 'btw-ran.txt'))) throw new Error('/btw ran a command: btw-ran.txt exists');
  },
};
