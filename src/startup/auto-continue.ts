/**
 * Cold-start auto-continue.
 *
 * Runs on every startup, and never says a word: a restart shouldn't change
 * which conversation a chat is in, so every chat used within the restore window
 * carries straight on where it left off. Whoever wants a clean slate sends
 * /clear. What a chat does hear after a restart comes from auto-resume.ts and
 * notices.ts, which run after this.
 */

import { sessionManager, RESTORE_MAX_IDLE_MS } from '../claude/session-manager.js';
import { sessionHistory } from '../claude/session-history.js';
import { isThreadForgotten } from '../bot/deleted-threads.js';
import { setSessionTopic } from '../bot/handlers/command/topic-store.js';
import { parseSessionKey } from '../utils/session-key.js';
import { allowedChatIds } from './shared.js';

/**
 * Cold-start auto-continue. For every chat with a prior session belonging to
 * this instance:
 *   - idle ≤ 7d          → silently restore in memory (no chat noise)
 *   - idle > 7d          → skip (the chat can /resume it)
 *
 * Sessions already live in memory are skipped: their claude kept running, and
 * adopt-claudes.ts put them back. Either way the chat's topic comes back too, or
 * the next message would name the thread as if it were its first.
 */
export function autoContinueOnStartup(): void {
  const activeSessions = sessionHistory.getAllActiveSessions();
  const allowedIds = allowedChatIds();

  let restored = 0;
  const skipped: Record<string, number> = { notAllowed: 0, deleted: 0, alreadyLive: 0, noClaudeSessionId: 0, tooOld: 0, threw: 0 };

  for (const [sessionKey, entry] of activeSessions) {
    const { chatId } = parseSessionKey(sessionKey);

    if (!allowedIds.has(chatId)) {
      skipped.notAllowed++;
      continue;
    }
    // The history keeps a deleted thread's conversations, for /resume.
    if (isThreadForgotten(sessionKey)) {
      skipped.deleted++;
      continue;
    }
    if (sessionManager.getSession(sessionKey)) {
      if (entry.topic) setSessionTopic(sessionKey, entry.topic);
      skipped.alreadyLive++;
      continue;
    }
    // Nothing said in it yet: the chat's next message brings the project back
    // on its own, through the same restore window.
    if (!entry.claudeSessionId) {
      skipped.noClaudeSessionId++;
      continue;
    }

    const idleMs = Date.now() - new Date(entry.lastActivity).getTime();
    if (idleMs < 0 || idleMs > RESTORE_MAX_IDLE_MS) {
      skipped.tooOld++;
      continue;
    }

    try {
      sessionManager.resumeLastSession(sessionKey);
      if (entry.topic) setSessionTopic(sessionKey, entry.topic);
      restored++;
    } catch (err) {
      console.error(`[AutoContinue] Restore failed for ${sessionKey}:`, err);
      skipped.threw++;
    }
  }

  const skipSummary = Object.entries(skipped)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k}=${n}`)
    .join(', ');
  console.log(
    `[AutoContinue] restored=${restored}, total=${activeSessions.size}` +
    (skipSummary ? `, skipped(${skipSummary})` : '')
  );
}
