// A thread that starts in the web app: Claude answers in it and Telegram sees nothing.
// Put in Telegram, it gets a thread there with what was said last, and from then on
// both reach the same conversation. The scenario talks to the bot's socket, as
// `telecoder web` does.
import { randomBytes } from 'node:crypto';
import { ask } from '../lib/app-socket.mjs';

export default {
  async run({ user }) {
    const first = await user.send('Reply with only READY.');
    await user.waitForReply({ after: first.id });
    await user.waitForQuiet({ after: first.id, quietMs: 4000 });
    const { sessions } = await ask({ op: 'list' });
    const last = Math.max(...user.messages().map((m) => m.id));

    const word = 'heron' + randomBytes(3).toString('hex');
    const [started, over] = await ask({ op: 'start', key: sessions[0].key, text: `Remember this word: ${word}. Reply with only OK.` }, { both: true });
    if (started.type !== 'sent' || !/:3\d{9}$/.test(started.key)) throw new Error(`The bot said ${JSON.stringify(started)}`);
    if (over.type !== 'handled') throw new Error(`The bot said ${JSON.stringify(over)} after the turn`);
    // Its name, footer and all else that follows a turn.
    await new Promise((resolve) => { setTimeout(resolve, 6000); });
    const [newest] = await user.client.getHistory(user.peer, { limit: 1 });
    const strays = newest.id > last ? [newest] : [];
    if (strays.length > 0) throw new Error(`Telegram got something of it: ${JSON.stringify(strays.map((m) => m.text.slice(0, 80)))}`);

    const placed = await ask({ op: 'telegram', key: started.key });
    if (placed.type !== 'placed') throw new Error(`The bot said ${JSON.stringify(placed)}`);
    const thread = Number(/^https:\/\/t\.me\/\w+\/(\d+)$/.exec(placed.url)?.[1]);
    const shown = await user.waitFor((m) => m.thread === thread && m.text.includes('You: ') && m.text.includes(word), { after: last, what: 'the last prompt in the new thread' });
    if ((await ask({ op: 'telegram', key: started.key })).url !== placed.url) throw new Error('A second time gave another thread');

    const asked = await user.send('What word did I ask you to remember? Reply with only that word.', { thread });
    await user.waitFor((m) => m.thread === thread && m.id > asked.id && m.text.includes(word), { after: asked.id, what: 'the word, from the same conversation' });
    await user.waitForReply({ thread, after: asked.id });

    await ask({ op: 'send', key: started.key, text: `Now reply with only the word ${word} in upper case.` }, { both: true });
    const copy = await user.waitFor((m) => m.thread === thread && m.text.startsWith('💻 Now reply'), { after: asked.id, what: 'the copy of what the app sent' });
    await user.waitFor((m) => m.thread === thread && m.text.includes(word.toUpperCase()), { after: copy.id, what: 'the reply to it' });
    const outside = user.messages().filter((m) => !m.out && !m.service && m.id > last && m.thread !== thread);
    if (outside.length > 0) throw new Error(`Outside its thread: ${JSON.stringify(outside.map((m) => m.text.slice(0, 80)))}`);
    console.log(`    ${started.key.split(':')[1]} is thread ${thread} in Telegram, from message ${shown.id}`);
  },
};
