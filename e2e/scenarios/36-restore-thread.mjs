// A thread deleted in Telegram is restored in the web app: Claude still knows what was
// said, Telegram sees nothing of it, and it can get a new thread there. The scenario
// talks to the bot's socket, as `telecoder web` does.
import { randomBytes } from 'node:crypto';
import { ask } from '../lib/app-socket.mjs';

export default {
  async run({ user }) {
    const word = 'otter' + randomBytes(3).toString('hex');
    const thread = await user.createThread('To restore');
    const first = await user.send(`Remember this word: ${word}. Reply with only OK.`, { thread });
    await user.waitForReply({ thread, after: first.id });
    await user.waitForQuiet({ after: first.id, quietMs: 4000 });
    const { sessions } = await ask({ op: 'list' });
    const key = sessions.find((session) => session.key.endsWith(`:${thread}`))?.key;
    if (!key) throw new Error(`No session for thread ${thread}: ${JSON.stringify(sessions.map((session) => session.key))}`);

    const deleted = await user.send('/threaddelete -y', { thread });
    const until = Date.now() + 20_000;
    let refused;
    do {
      await new Promise((resolve) => { setTimeout(resolve, 500); });
      refused = await ask({ op: 'telegram', key });
    } while (!/deleted/.test(refused.message ?? '') && Date.now() < until);
    if (!/deleted/.test(refused.message ?? '')) throw new Error(`The thread wasn't deleted: ${JSON.stringify(refused)}`);

    // Right away, while its Claude Code may still be stopping.
    const restored = await ask({ op: 'restore', key });
    if (restored.type !== 'restored') throw new Error(`The bot said ${JSON.stringify(restored)}`);
    const [sent, over] = await ask({ op: 'send', key, text: 'Reply with only READY.' }, { both: true });
    if (sent.type !== 'sent' || over.type !== 'handled') throw new Error(`The bot said ${JSON.stringify([sent, over])}`);
    // Longer than the bot takes to look for threads that are gone.
    await new Promise((resolve) => { setTimeout(resolve, 65_000); });
    const [newest] = await user.client.getHistory(user.peer, { limit: 1 });
    if (newest.id > deleted.id) throw new Error(`Telegram got something of it: ${newest.text.slice(0, 80)}`);

    const placed = await ask({ op: 'telegram', key });
    if (placed.type !== 'placed') throw new Error(`The bot said ${JSON.stringify(placed)}`);
    const there = Number(/^https:\/\/t\.me\/\w+\/(\d+)$/.exec(placed.url)?.[1]);
    if (!there || there === thread) throw new Error(`It is at ${placed.url}`);
    await user.waitFor((m) => m.thread === there && m.text.includes('was restored in the web app'), { after: deleted.id, what: 'where it comes from, in the new thread' });
    const asked = await user.send('What word did I ask you to remember? Reply with only that word.', { thread: there });
    await user.waitFor((m) => m.thread === there && m.id > asked.id && m.text.includes(word), { after: asked.id, what: 'the word, from before it was deleted' });
    console.log(`    thread ${thread} is back as ${there}`);
  },
};
