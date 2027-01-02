/** Hands what the user does in the web app to the bot whose thread it is for, over the bot's watch socket. */

import { randomUUID } from 'crypto';
import * as net from 'net';
import type { CommandList, WebMessage, WebMessageTaken, WebTap } from '../claude/pty-watch.js';

/** The bot posts the message in Telegram before it answers, and one that is ahead of it. */
const ANSWER_MS = 20_000;

/** The bot won't take this message, and the reason is for the user. */
export class MessageRefusedError extends Error {}
/** The bot stopped, or didn't answer. The same message can go again. */
export class BotAwayError extends Error {}

interface Answer {
  type: string;
  as?: WebMessageTaken['as'];
  message?: string;
  text?: string;
  key?: string;
  url?: string;
  later?: boolean;
  commands?: CommandList['commands'];
  partial?: true;
}

/** Ask the bot something. Resolves with its first answer; `onHandled` hears the one after, for a request that has one. */
function askBot(socketPath: string, request: object, onHandled?: () => void): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    // A turn can take hours. That shouldn't keep a server that is closing.
    socket.unref();
    const giveUp = setTimeout(() => socket.destroy(), ANSWER_MS);
    let buffered = '';
    let taken = false;
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      clearTimeout(giveUp);
      reject(new BotAwayError('The bot went away'));
    });
    socket.on('data', (data: string) => {
      buffered += data;
      let newline: number;
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const answer = JSON.parse(buffered.slice(0, newline)) as Answer;
        buffered = buffered.slice(newline + 1);
        clearTimeout(giveUp);
        if (taken) {
          if (answer.type === 'handled') onHandled?.();
          socket.destroy();
        } else if (answer.type === 'sent' || answer.type === 'tapped' || answer.type === 'placed' || answer.type === 'restored' || answer.type === 'noted' || answer.type === 'commands') {
          taken = true;
          resolve(answer);
          if (!onHandled) socket.destroy();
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

/**
 * Resolves once the bot has the message. `onHandled` is called when it is done
 * with it, which for a prompt is when its turn is over. Not when the bot goes
 * down first: the next one goes on with the message, and nobody here hears of it.
 */
export async function sendToBot(socketPath: string, message: WebMessage, onHandled: () => void): Promise<Pick<WebMessageTaken, 'as'>> {
  const { as } = await askBot(socketPath, { op: 'send', ...message }, onHandled);
  return { as: as! };
}

/** The same for the first message of a new thread, one like the thread of `message.key`. Resolves with the new one's key too. */
export async function startInBot(socketPath: string, message: WebMessage, onHandled: () => void): Promise<Pick<WebMessageTaken, 'as'> & { key: string }> {
  const { as, key } = await askBot(socketPath, { op: 'start', ...message }, onHandled);
  return { as: as!, key: key! };
}

/** Put a thread in Telegram. Resolves with the link to it there. */
export async function putInTelegram(socketPath: string, key: string): Promise<string> {
  return (await askBot(socketPath, { op: 'telegram', id: randomUUID(), key })).url!;
}

/** Bring a deleted thread back. */
export async function restoreInBot(socketPath: string, key: string): Promise<void> {
  await askBot(socketPath, { op: 'restore', id: randomUUID(), key });
}

/** Have the bot look again at what was put off in a thread. */
export async function tellPutOff(socketPath: string, key: string): Promise<void> {
  await askBot(socketPath, { op: 'put-off', key });
}

/** The slash commands that work in a thread. */
export async function commandsOfBot(socketPath: string, key: string): Promise<CommandList> {
  const { commands, partial } = await askBot(socketPath, { op: 'commands', id: randomUUID(), key });
  return { commands: commands ?? [], ...(partial ? { partial } : {}) };
}

/** Press a button of a question. Resolves with what the bot says to it, if anything. */
export async function tapInBot(socketPath: string, tap: WebTap): Promise<{ text?: string }> {
  const { text } = await askBot(socketPath, { op: 'tap', id: randomUUID(), ...tap });
  return text ? { text } : {};
}
