// Talks to the test bot's socket, as `telecoder web` does.
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';

const SOCKET = path.join(homedir(), '.telecoder/watch/telecoder_e2e_bot.sock');

/** Ask the bot something. Resolves with its first answer, and one more when `both`. */
export function ask(request, { both = false } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(SOCKET);
    const answers = [];
    let text = '';
    socket.setEncoding('utf8');
    socket.on('error', reject);
    socket.on('close', () => reject(new Error(`The bot closed the socket after ${JSON.stringify(answers)}`)));
    socket.on('data', (data) => {
      const lines = (text += data).split('\n');
      text = lines.pop();
      answers.push(...lines.map((line) => JSON.parse(line)));
      if (answers.length < (both && answers[0].type !== 'refused' ? 2 : 1)) return;
      resolve(both ? answers : answers[0]);
      socket.destroy();
    });
    socket.write(`${JSON.stringify({ id: randomUUID(), ...request })}\n`);
  });
}
