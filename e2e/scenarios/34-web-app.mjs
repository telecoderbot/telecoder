// What is typed in the web app reaches Claude as if it had been typed in the thread:
// it shows up there, starts a turn whose reply comes in Telegram, and answers an open
// question. So does a button pressed in the app. What the bot says itself is there for the app. The scenario talks to the bot's socket, as
// `telecoder web` does.
import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';

const SOCKET = path.join(homedir(), '.telecoder/watch/telecoder_e2e_bot.sock');

/** The feed written last: the test bot's, which has just answered. */
const FEED = () => {
  const dir = path.join(homedir(), '.telecoder');
  return readdirSync(dir).filter((name) => /^chat-feed-\d+\.json$/.test(name)).map((name) => path.join(dir, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
};

/** Ask the bot something, and get its first answer. `later` resolves to the one after. */
function ask(request) {
  const socket = net.createConnection(SOCKET);
  const answers = [];
  const waiting = [];
  let text = '';
  socket.setEncoding('utf8');
  socket.on('error', (err) => { for (const { reject } of waiting.splice(0)) reject(err); });
  socket.on('close', () => { for (const { reject } of waiting.splice(0)) reject(new Error('The bot closed the socket')); });
  socket.on('data', (data) => {
    const lines = (text += data).split('\n');
    text = lines.pop();
    for (const line of lines) (waiting.shift()?.resolve ?? ((answer) => answers.push(answer)))(JSON.parse(line));
  });
  socket.write(`${JSON.stringify(request)}\n`);
  const next = () => (answers.length > 0 ? Promise.resolve(answers.shift())
    : new Promise((resolve, reject) => { waiting.push({ resolve, reject }); }));
  return { next, close: () => socket.destroy() };
}

export default {
  async run({ user }) {
    const first = await user.send('Reply with only READY.');
    await user.waitForReply({ after: first.id });
    const list = ask({ op: 'list' });
    const { sessions } = await list.next();
    list.close();
    if (sessions.length !== 1) throw new Error(`Expected one session, got ${sessions.length}`);
    const type = async (text) => {
      const asked = ask({ op: 'send', id: randomUUID(), key: sessions[0].key, text });
      return { ...await asked.next(), later: asked.next().finally(asked.close) };
    };

    const word = 'WEB' + randomBytes(3).toString('hex');
    const sent = await type(`Reply with only ${word}, in lower case.`);
    if (sent.type !== 'sent' || sent.as !== 'prompt') throw new Error(`The bot said ${JSON.stringify(sent)}`);
    const copy = await user.waitFor((m) => m.text.startsWith('💻') && m.text.includes(word), { after: first.id, what: 'the copy in the thread' });
    await user.waitFor((m) => m.text.includes(word.toLowerCase()), { after: copy.id, what: 'the reply to it' });
    if ((await sent.later).type !== 'handled') throw new Error('The bot never said that it was done with it');

    await type('Call the telecoder_ask_user tool with the question "Pick a fruit" and the options Apple and Pear. When it returns, reply with only FRUIT=<my answer>.');
    const question = await user.waitForButton(/Pear/, { after: copy.id, what: 'the question with its buttons' });
    const answer = await type('Mango');
    if (answer.as !== 'answer') throw new Error(`An answer was taken as ${JSON.stringify(answer)}`);
    await user.waitFor((m) => /FRUIT=\W*Mango/i.test(m.text), { after: question.id, what: 'Claude repeating the typed answer' });

    // The same question once more, answered with its button as the app shows it.
    const again = await type('Call the telecoder_ask_user tool again with the same question and options. When it returns, reply with only FRUIT=<my answer>.');
    if (again.as !== 'prompt') throw new Error(`The second request was taken as ${JSON.stringify(again)}`);
    const second = await user.waitForButton(/Pear/, { after: question.id, what: 'the second question' });
    const status = ask({ op: 'status', open: [sessions[0].key] });
    let shown;
    let details;
    while (!shown) {
      const { threads, details: more } = await status.next();
      shown = threads.find((thread) => thread.key === sessions[0].key)?.questions?.[0];
      details = more?.[sessions[0].key];
    }
    status.close();
    if (!details) throw new Error(`No details of the open thread`);
    const button = shown.rows.flat().find(({ text }) => text.endsWith('Pear'));
    const tap = ask({ op: 'tap', id: randomUUID(), key: sessions[0].key, message: shown.id, data: button.data });
    const tapped = await tap.next();
    tap.close();
    if (tapped.type !== 'tapped') throw new Error(`The bot said ${JSON.stringify(tapped)} to the button`);
    await user.waitFor((m) => /FRUIT=\W*Pear/i.test(m.text), { after: second.id, what: 'Claude repeating the answer of the button' });
    await user.waitFor((m) => m.id === second.id && m.text.includes('Answered: Pear'), { after: second.id - 1, what: 'the question closing in Telegram' });

    // What the bot says itself is in its file for the app, and a button there does what it does in Telegram.
    const { key } = sessions[0];
    const feed = () => JSON.parse(readFileSync(FEED(), 'utf8')).entries.filter((entry) => entry.sessionKey === key);
    const command = await type('/footer');
    if (command.as !== 'command') throw new Error(`A command was taken as ${JSON.stringify(command)}`);
    const menu = await user.waitForButton(/Show session: On/, { after: second.id, what: 'the menu of /footer' });
    const [typed, said] = feed().slice(-2);
    if (typed.kind !== 'command' || typed.text !== '/footer') throw new Error(`The feed has ${JSON.stringify(typed)} for the command`);
    const toggle = said.rows.flat().find(({ text }) => text.includes('Show session: On'));
    const pressed = ask({ op: 'tap', id: randomUUID(), key, message: said.id, data: toggle.data });
    const told = await pressed.next();
    pressed.close();
    if (told.type !== 'tapped') throw new Error(`The bot said ${JSON.stringify(told)} to the button of /footer`);
    await user.waitFor((m) => m.id === menu.id && m.text.includes('Show session: ON'), { after: menu.id - 1, what: 'the menu changing in Telegram' });
    if (!feed().at(-1).text.includes('Show session: ON')) throw new Error('The feed still has the menu as it was');
    // Claude's words are in its log. Here they would show twice.
    const twice = feed().filter(({ kind, text }) => kind === 'said' && !text.startsWith('📍 Footer') && (text.includes('FRUIT=') || text.includes(word.toLowerCase())));
    if (twice.length > 0) throw new Error(`The feed has what Claude said: ${JSON.stringify(twice)}`);
    console.log(`    The feed: ${feed().map(({ kind, text }) => `${kind} ${JSON.stringify(text.slice(0, 40))}`).join(', ')}`);
  },
};
