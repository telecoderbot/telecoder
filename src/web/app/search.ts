/** Finding threads as you type, over what the list already has: no request, so no wait. */

import type { ThreadInfo } from '../protocol.js';

const plain = (text: string) => text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

/** Every word has to be somewhere in the thread. One whose name has them all goes first, then the last used. */
export function searchThreads(threads: ThreadInfo[], query: string): ThreadInfo[] {
  const words = plain(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return threads;
  const found: Array<{ thread: ThreadInfo; rank: number }> = [];
  for (const thread of threads) {
    const name = plain(thread.name);
    const place = `${name}\n${plain(thread.project)}\n${plain(thread.projectBot ?? '')}\n${plain(thread.bot)}`;
    const everything = `${place}\n${plain(thread.prompt)}\n${plain(thread.reply)}`;
    if (!words.every((word) => everything.includes(word))) continue;
    const rank = words.every((word) => name.includes(word)) ? 0 : words.every((word) => place.includes(word)) ? 1 : 2;
    found.push({ thread, rank });
  }
  return found
    .sort((a, b) => a.rank - b.rank || b.thread.lastActivity - a.thread.lastActivity)
    .map(({ thread }) => thread);
}

/** Whether Claude is stopped until you do something, which you didn't put off. */
export function isStopped({ state, putOff }: Pick<ThreadInfo, 'state' | 'putOff'>): boolean {
  return state === 'waiting' && !putOff;
}

/** Whether a thread has something for you to do, which you didn't put off. */
export function wantsYou(thread: Pick<ThreadInfo, 'state' | 'putOff'>): boolean {
  return isStopped(thread) || (thread.state === 'asks' && !thread.putOff);
}

/** When something last happened in a thread. Claude stopping for you counts. */
export function lastActive({ state, since, lastActivity }: Pick<ThreadInfo, 'state' | 'since' | 'lastActivity'>): number {
  return state === 'waiting' ? Math.max(since ?? 0, lastActivity) : lastActivity;
}

/** The list as it stands: threads that wait on you first, the longest wait on top, then the latest activity. */
export function orderThreads(threads: ThreadInfo[]): ThreadInfo[] {
  return [...threads].sort((a, b) => {
    const stopped = Number(isStopped(b)) - Number(isStopped(a));
    if (stopped) return stopped;
    if (isStopped(a)) return (a.since ?? a.lastActivity) - (b.since ?? b.lastActivity);
    return b.lastActivity - a.lastActivity;
  });
}

/** The threads that want something from you: the ones that can't go on without it, then the ones that asked. */
export function wantYou(threads: Iterable<ThreadInfo>): ThreadInfo[] {
  // The ones that are stopped come first in that order.
  return orderThreads([...threads].filter((thread) => !thread.deleted && wantsYou(thread)));
}

const STATE_NAMES: Record<ThreadInfo['state'], string> = {
  waiting: 'Waits on you', working: 'Working', asks: 'Asked you something', open: 'Unfinished', done: 'Finished', idle: '',
};

const MEANWHILE = { working: 'still working', 'background task': 'background task' };

/** How a thread is doing, in words: `Waits on you: question`, `Asked you something · background task`. */
export function describeState({ state, detail, meanwhile, putOff }: Pick<ThreadInfo, 'state' | 'detail' | 'meanwhile' | 'putOff'>): string {
  return [[putOff ? 'For later' : STATE_NAMES[state], detail].filter(Boolean).join(': '), meanwhile && MEANWHILE[meanwhile]].filter(Boolean).join(' · ');
}

/** Whether Claude is at it, also when there is a question for you. A background task next to a question isn't Claude. */
export function isWorking(thread: Pick<ThreadInfo, 'state' | 'meanwhile'> | undefined): boolean {
  return thread?.state === 'working' || thread?.meanwhile === 'working';
}
