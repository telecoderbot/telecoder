// A secret Claude asks for goes into the command it named and nowhere else, however
// it's sent: forwarded, or so long that Telegram's apps split it. One that could be a
// command is asked for once more. And a /cancel while the command runs leaves the chat
// free at once.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const secret = (bytes) => 'tk' + randomBytes(bytes).toString('hex');

/** Files the bot or Claude Code keeps with this in them. */
function filesWith(text, sandbox) {
  const transcripts = path.join(homedir(), '.claude/projects', sandbox.replace(/[^A-Za-z0-9]/g, '-'));
  try {
    return execFileSync('grep', ['-rlF', '--', text, path.join(homedir(), '.telecoder'), transcripts], { encoding: 'utf8' }).trim();
  } catch (err) {
    if (err.status === 1) return '';
    throw err;
  }
}

export default {
  async run({ user, bot, sandbox }) {
    const out = path.join(sandbox, 'kept.txt');
    const kept = () => (existsSync(out) ? readFileSync(out, 'utf8') : undefined);

    /** Have Claude ask for a secret, to run `command` with. */
    async function askFor(command) {
      const sent = await user.send('Call the telecoder_request_secret tool once, with the name TEST_KEY, the purpose "For a test." and exactly this command: '
        + `${command}\nWhen it returns, whatever it says, reply with only ASKED.`);
      return user.waitForButton('Cancel', { after: sent.id, what: 'the request with its Cancel button' });
    }

    /** The command has it, it's gone from the chat, and it's in no file but the one the command wrote. */
    async function checkKept(value, messages, request) {
      for (let i = 0; i < 60 && kept() !== value; i++) await new Promise((r) => setTimeout(r, 500));
      if (kept() !== value) throw new Error(`The command got ${kept()?.length ?? 'no'} characters, not ${value.length}`);
      const reply = await user.waitForReply({ after: request.id });
      if (!/ASKED/.test(reply.text)) throw new Error(`Claude didn't go on with its turn: ${reply.text.slice(0, 200)}`);
      const left = (await user.client.getMessages(user.peer, messages)).filter((m) => m !== null);
      if (left.length > 0) throw new Error('The secret is still in the chat');
      const part = value.slice(0, 40);
      if (bot.logText().includes(part)) throw new Error('The secret is in the log of the bot');
      const files = filesWith(part, sandbox);
      if (files) throw new Error(`The secret is on disk: ${files}`);
    }

    const forwarded = secret(20);
    const first = await askFor('printf %s "$SECRET" > kept.txt');
    const messages = await user.forward([forwarded]);
    await checkKept(forwarded, messages.map((m) => m.id), first);

    // As the apps send it: cut at 4096 characters, one right behind the other.
    const long = secret(2_500);
    const second = await askFor('printf %s "$SECRET" > kept.txt');
    const parts = [];
    for (const part of [long.slice(0, 4096), long.slice(4096)]) parts.push((await user.client.sendText(user.peer, part)).id);
    await checkKept(long, parts, second);

    const slashed = `/${secret(10)}`;
    const third = await askFor('printf %s "$SECRET" > kept.txt');
    const tries = [(await user.client.sendText(user.peer, slashed)).id];
    await user.waitFor((m) => m.id === third.id && /looks like a command/.test(m.text), { after: third.id - 1, what: 'the request to ask for it once more' });
    if (kept() === slashed) throw new Error('It was used before it was sent once more');
    tries.push((await user.client.sendText(user.peer, slashed)).id);
    await checkKept(slashed, tries, third);

    const fourth = await askFor('sleep 45');
    await user.client.sendText(user.peer, secret(20));
    await user.waitFor((m) => m.id === fourth.id && /Running the command/.test(m.text), { after: fourth.id - 1, what: 'the command to start' });
    await user.client.sendText(user.peer, '/cancel');
    const next = await user.client.sendText(user.peer, 'Reply with only this word: PLOVER');
    const reply = await user.waitForReply({ after: next.id, timeout: 40_000 });
    if (!/PLOVER/.test(reply.text)) throw new Error(`Expected PLOVER here: ${reply.text.slice(0, 200)}`);
    const [still] = await user.client.getMessages(user.peer, [next.id]);
    if (!still) throw new Error('The message after /cancel was taken out of the chat');
  },
};
