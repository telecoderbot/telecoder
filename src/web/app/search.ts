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
    const place = `${name}\n${plain(thread.project)}\n${plain(thread.bot)}`;
    const everything = `${place}\n${plain(thread.prompt)}\n${plain(thread.reply)}`;
    if (!words.every((word) => everything.includes(word))) continue;
    const rank = words.every((word) => name.includes(word)) ? 0 : words.every((word) => place.includes(word)) ? 1 : 2;
    found.push({ thread, rank });
  }
  return found
    .sort((a, b) => a.rank - b.rank || b.thread.lastActivity - a.thread.lastActivity)
    .map(({ thread }) => thread);
}

/** The list as it stands: threads that wait on you first, the longest wait on top, then the last used. */
export function orderThreads(threads: ThreadInfo[]): ThreadInfo[] {
  return [...threads].sort((a, b) => {
    const waiting = Number(b.state === 'waiting') - Number(a.state === 'waiting');
    if (waiting) return waiting;
    if (a.state === 'waiting') return (a.since ?? a.lastActivity) - (b.since ?? b.lastActivity);
    return b.lastActivity - a.lastActivity;
  });
}
