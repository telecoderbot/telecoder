/**
 * How the chats and threads of this bot are doing, for the web app (`telecoder
 * web`), which gets it over the watch socket (claude/pty-watch.ts). The same
 * reading of a thread as /threads gives.
 *
 * Whether a finished thread has loose ends is Haiku's guess, and asking starts
 * a claude. So reading the status never asks: it says how many threads want a
 * verdict, and the web app picks the moment, one bot at a time.
 */

import { sessionHistory } from '../claude/session-history.js';
import type { ThreadStatus } from '../claude/pty-watch.js';
import { judgeThreadsCached, keptVerdict, type JudgeItem } from '../claude/thread-judge-haiku.js';
import { isThreadForgotten } from './deleted-threads.js';
import { MAX_JUDGED, threadState } from './handlers/command/threads.js';

function survey(): { threads: ThreadStatus[]; unjudged: JudgeItem[] } {
  const threads: ThreadStatus[] = [];
  const finished: JudgeItem[] = [];
  for (const [key, entry] of sessionHistory.getAllActiveSessions()) {
    if (isThreadForgotten(key)) continue;
    const { state, detail, since } = threadState(key);
    if (state === 'waiting' || state === 'working') {
      threads.push({ key, state, ...(detail ? { detail } : {}), ...(since ? { since } : {}) });
    } else if (entry.lastAssistantPreview) {
      finished.push({
        sessionKey: key,
        stamp: entry.lastActivity,
        summary: { topic: entry.topic, lastUserMessage: entry.lastMessagePreview, lastReply: entry.lastAssistantPreview },
      });
    }
  }
  finished.sort((a, b) => b.stamp.localeCompare(a.stamp));
  const unjudged: JudgeItem[] = [];
  finished.forEach((item, i) => {
    const verdict = keptVerdict(item.sessionKey, item.stamp);
    if (verdict) threads.push({ key: item.sessionKey, state: verdict });
    else if (i < MAX_JUDGED) unjudged.push(item);
  });
  return { threads, unjudged };
}

export function webStatus(): { threads: ThreadStatus[]; unjudged: number } {
  const { threads, unjudged } = survey();
  return { threads, unjudged: unjudged.length };
}

/** Have Haiku read the threads that changed since it last did. False when it couldn't. */
export async function judgeForWeb(): Promise<boolean> {
  const { unjudged } = survey();
  return unjudged.length === 0 || !(await judgeThreadsCached(unjudged)).failed;
}
