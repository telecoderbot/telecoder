/**
 * The chats and threads of this bot that work or wait on their user, for the
 * web app (`telecoder web`), which gets them over the watch socket
 * (claude/pty-watch.ts). The same reading of a thread as /threads gives.
 */

import { sessionHistory } from '../claude/session-history.js';
import type { ThreadStatus } from '../claude/pty-watch.js';
import { isThreadForgotten } from './deleted-threads.js';
import { threadState } from './handlers/command/threads.js';

export function busyThreads(): ThreadStatus[] {
  const busy: ThreadStatus[] = [];
  for (const key of sessionHistory.getAllActiveSessions().keys()) {
    if (isThreadForgotten(key)) continue;
    const { state, detail, since } = threadState(key);
    if (state !== 'waiting' && state !== 'working') continue;
    busy.push({ key, state, ...(detail ? { detail } : {}), ...(since ? { since } : {}) });
  }
  return busy;
}
