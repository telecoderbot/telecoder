/**
 * A thread that you are about to start. The bot makes it once your first message
 * gets there. Until then it goes by its project, so each has one to write in.
 */

import type { ThreadInfo } from '../protocol.js';
import { lastActive } from './search.js';

const NEW = 'new:';

export const newThreadIn = (path: string) => NEW + path;

/** The project a thread is to be started in, if this is the key of one that isn't there yet. */
export const projectOfNew = (key: string | undefined) => (key?.startsWith(NEW) ? key.slice(NEW.length) : undefined);

const inGroup = ({ key }: ThreadInfo) => key.includes('/-');

/**
 * The thread that a new one in this project starts like: the same bot, talking to
 * the same person. That is the one you are in, or else the one used last.
 */
export function threadLike(threads: Iterable<ThreadInfo>, path: string, open: string | undefined): ThreadInfo | undefined {
  const there = [...threads].filter((thread) => thread.projectPath === path && !inGroup(thread));
  return there.find(({ key }) => key === open)
    ?? there.sort((a, b) => Number(a.deleted ?? false) - Number(b.deleted ?? false) || lastActive(b) - lastActive(a))[0];
}
