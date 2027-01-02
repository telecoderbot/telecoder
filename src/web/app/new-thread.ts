/**
 * Threads that you are about to start. The bot makes one once your first message
 * gets there. Until then only this browser has it: for as long as it is open, has
 * text in it, or has a message on its way.
 *
 * Its key says all there is to know of it: when you made it, with which bot and
 * person, and in which directory.
 */

import type { ThreadInfo } from '../protocol.js';
import { describePending, type PendingMessage } from './pending.js';
import { lastActive } from './search.js';

const KEY = /^new:(?:(\d+):([^:]*):)?(.+)$/s;
/** Of the first message, for the list. */
const NAME_LENGTH = 120;

/** In the list among the threads, as one of them. */
export interface NewThread extends ThreadInfo {
  isNew: true;
  /** How its first message is going, once you sent it. */
  progress?: string;
  /** That one can't be taken back any more. */
  onItsWay: boolean;
}

export const isNewThread = (thread: ThreadInfo): thread is NewThread => 'isNew' in thread;

function parse(key: string | undefined): { at: number; chat: string; path: string } | undefined {
  // Without the first two it is from before there could be several in a project.
  const [, at, chat, path] = KEY.exec(key ?? '') ?? [];
  return path === undefined ? undefined : { at: Number(at ?? 0), chat: chat ?? '', path };
}

/** The project a thread is to be started in, if this is the key of one that isn't there yet. */
export const projectOfNew = (key: string | undefined) => parse(key)?.path;

/** The bot and the person: `<bot id>/<chat id>`. */
const chatOf = (key: string) => key.split(':')[0]!;
const inGroup = ({ key }: ThreadInfo) => key.includes('/-');

function like(threads: Iterable<ThreadInfo>, path: string, chat: string): ThreadInfo | undefined {
  const other = ({ key }: ThreadInfo) => Number(chatOf(key) !== chat);
  return [...threads].filter((thread) => thread.projectPath === path && !inGroup(thread))
    .sort((a, b) => other(a) - other(b) || Number(a.deleted ?? false) - Number(b.deleted ?? false) || lastActive(b) - lastActive(a))[0];
}

/** The thread that this new one starts like: the same bot, talking to the same person. */
export function threadLike(threads: Iterable<ThreadInfo>, newKey: string): ThreadInfo | undefined {
  const made = parse(newKey);
  return made && like(threads, made.path, made.chat);
}

/** A key for another new thread, with the bot and person of the thread you are in, or else of the one used last there. */
export function newThreadIn(path: string, threads: Iterable<ThreadInfo>, open: string | undefined, at = Date.now()): string {
  const found = like(threads, path, parse(open)?.chat ?? chatOf(open ?? ''));
  return `new:${at}:${found ? chatOf(found.key) : ''}:${path}`;
}

/** What the list says of a new thread: it goes by what you wrote in it. */
export function describeNew(key: string, threads: Iterable<ThreadInfo>, text: string, pending: PendingMessage[]): NewThread {
  const { at, path } = parse(key)!;
  const from = threadLike(threads, key);
  const [first] = pending;
  const name = (first?.text ?? text).trim().split('\n')[0]!.slice(0, NAME_LENGTH).trimEnd();
  return {
    key, name: name || 'New thread', isNew: true, state: 'idle', lastActivity: at, prompt: first?.text ?? text, reply: '',
    projectPath: path, project: from?.project ?? path, projectBot: from?.projectBot, botId: from?.botId ?? '', bot: from?.bot ?? '',
    progress: first && describePending(first),
    onItsWay: pending.some(({ state }) => state !== 'failed'),
  };
}
