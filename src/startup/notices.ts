/**
 * The two startup messages that aren't about restoring a session: warning a
 * chat that its task was cut off mid-run, and confirming a user-initiated
 * restart actually landed.
 *
 * Both consult the `notified` set the session-restore paths fill in, so a chat
 * that already heard from us this startup doesn't get piled on.
 */

import { GrammyError, type Bot } from 'grammy';
import { config } from '../config.js';
import { sessionManager } from '../claude/session-manager.js';
import { sessionHistory } from '../claude/session-history.js';
import { consumeAllInFlight } from '../claude/in-flight-tracker.js';
import { parseSessionKey } from '../utils/session-key.js';
import { describeRunningBuild } from '../utils/build-info.js';
import { sanitizeError } from '../utils/sanitize.js';
import { isThreadForgotten, isThreadGoneError } from '../bot/deleted-threads.js';
import { taskListDisplay } from '../telegram/task-list.js';
import { allowedChatIds, threadOpts, sendBlockWithPlainFallback } from './shared.js';

/**
 * If a task was running when the bot exited (clean or crash), surface that
 * to the affected chat so the user knows their last prompt may not have
 * completed. Also ensures the session is restored in memory so the next
 * message arrives at a live session.
 */
export async function notifyInterruptedSessions(bot: Bot, notified: Set<string>): Promise<void> {
  const interrupted = consumeAllInFlight();
  if (interrupted.length === 0) return;

  const allowedIds = allowedChatIds();

  for (const entry of interrupted) {
    const { chatId, threadId } = parseSessionKey(entry.sessionKey);
    if (!allowedIds.has(chatId)) continue;
    // Auto-resume already showed this session's task list with its recap.
    const listShown = notified.has(entry.sessionKey);

    // Make sure the session is live in memory so the user can immediately reply.
    if (!sessionManager.getSession(entry.sessionKey)) {
      sessionManager.resumeLastSession(entry.sessionKey);
    }

    const opts = threadOpts(threadId);
    const text = '⚠️ I was interrupted while running a task. The last action may not have completed.';
    try {
      await bot.api.sendMessage(chatId, text, opts);
      notified.add(entry.sessionKey);
    } catch (err) {
      console.error(`[InFlight] Failed to notify ${entry.sessionKey}:`, err);
    }

    // Deliver the interrupted prompt as its own chunked block so long prompts
    // survive intact rather than getting clipped into the header.
    if (entry.messagePreview) {
      try {
        await bot.api.sendMessage(chatId, '📝 Last prompt:', opts);
        await sendBlockWithPlainFallback(bot, chatId, opts, entry.messagePreview, 'InFlight');
      } catch (err) {
        console.error(`[InFlight] Failed to deliver prompt for ${entry.sessionKey}:`, err);
      }
    }

    if (!listShown) {
      const claudeSessionId = sessionManager.getSession(entry.sessionKey)?.claudeSessionId;
      await taskListDisplay.showRestored(bot.api, entry.sessionKey, claudeSessionId);
    }
  }
}

/**
 * Confirm a user-initiated restart in Telegram.
 *
 * Apart from this, only the resume recap and the interrupted-task warning speak
 * on startup, and the recap only for a session idle under an hour — a chat that
 * carries on silently, or one quiet for longer than the restore window, hears
 * nothing. After an explicit /botrebuild or /botrestart that reads as "did my
 * restart even land?", especially for `all`, where five sibling instances
 * restart with no visible sign either way. Like the recap, it says which build
 * came back, since landing on the wrong one reads just the same.
 *
 * Sends to the most recently active chat this instance serves, passing over
 * threads that were deleted, and only when
 * that chat heard nothing else this startup — so a chat that already got the
 * resume recap or the interrupted-task warning doesn't get a redundant second
 * message.
 *
 * Gated on the caller having seen a fresh reload marker, so crash-loop
 * respawns and plain pm2 restarts stay quiet.
 */
export async function notifyRestartComplete(bot: Bot, notified: Set<string>): Promise<void> {
  const allowedIds = allowedChatIds();

  // getAllActiveSessions is keyed in insertion order, not recency — the most
  // recent chat goes first, since that's the one the user most plausibly ran
  // the command from.
  const chats = [...sessionHistory.getAllActiveSessions()]
    .map(([sessionKey, entry]) => ({ sessionKey, lastActivity: new Date(entry.lastActivity).getTime() }))
    .filter(({ sessionKey, lastActivity }) => allowedIds.has(parseSessionKey(sessionKey).chatId) && Number.isFinite(lastActivity))
    .sort((a, b) => b.lastActivity - a.lastActivity);

  const build = describeRunningBuild();
  const text = `✅ ${config.BOT_NAME} restarted and is ready.` + (build ? `\nVersion: ${build}` : '');

  for (const { sessionKey } of chats) {
    // The history keeps a deleted thread's conversations, for /resume.
    if (isThreadForgotten(sessionKey)) continue;
    if (notified.has(sessionKey)) {
      console.log(`[Restart] ${sessionKey} already heard from us this startup — skipping restart confirmation`);
      return;
    }
    const { chatId, threadId } = parseSessionKey(sessionKey);
    try {
      // Plain text, no formatting to carry.
      await bot.api.sendMessage(chatId, text, threadOpts(threadId));
      console.log(`[Restart] Confirmed restart to ${sessionKey}`);
      return;
    } catch (err) {
      if (err instanceof GrammyError && isThreadGoneError(err.description)) {
        console.log(`[Restart] ${sessionKey} was deleted — confirming the restart in the next most recent chat`);
        continue;
      }
      console.error(`[Restart] Failed to confirm restart to ${sessionKey}:`, sanitizeError(err));
      return;
    }
  }
  console.log('[Restart] No active chat to notify — skipping restart confirmation');
}
