/** Hands a message from the web app to the bot whose thread it is for, over the bot's watch socket. */

import * as net from 'net';
import type { WebMessage, WebMessageTaken } from '../claude/pty-watch.js';

/** The bot posts the message in Telegram before it answers, and one that is ahead of it. */
const ANSWER_MS = 20_000;

/** The bot won't take this message, and the reason is for the user. */
export class MessageRefusedError extends Error {}
/** The bot stopped, or didn't answer. The same message can go again. */
export class BotAwayError extends Error {}

/**
 * Resolves once the bot has the message. `onHandled` is called when it is done
 * with it, which for a prompt is when its turn is over. Not when the bot goes
 * down first: the next one goes on with the message, and nobody here hears of it.
 */
export function sendToBot(socketPath: string, message: WebMessage, onHandled: () => void): Promise<Pick<WebMessageTaken, 'as'>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    // A turn can take hours. That shouldn't keep a server that is closing.
    socket.unref();
    const giveUp = setTimeout(() => socket.destroy(), ANSWER_MS);
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ op: 'send', ...message })}\n`));
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      clearTimeout(giveUp);
      reject(new BotAwayError('The bot went away'));
    });
    socket.on('data', (data: string) => {
      buffered += data;
      let newline: number;
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const answer = JSON.parse(buffered.slice(0, newline)) as { type: string; as: WebMessageTaken['as']; message?: string; later?: boolean };
        buffered = buffered.slice(newline + 1);
        clearTimeout(giveUp);
        if (answer.type === 'sent') {
          resolve({ as: answer.as });
        } else if (answer.type === 'handled') {
          onHandled();
          socket.destroy();
        } else if (answer.later) {
          reject(new BotAwayError(answer.message));
          socket.destroy();
        } else {
          reject(new MessageRefusedError(answer.type === 'refused' && answer.message
            ? answer.message : 'The bot runs an older build. /botrebuild updates it.'));
          socket.destroy();
        }
      }
    });
  });
}
