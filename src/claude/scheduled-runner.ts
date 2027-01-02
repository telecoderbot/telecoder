import type { Bot } from 'grammy';
import { startTurn } from '../bot/turns.js';
import { FolderGoneError, folderGoneMessage, folderIsGone } from './folder-gone.js';
import { getPtyProvider } from '../providers/claude-provider.js';
import { sessionManager } from './session-manager.js';
import { sessionHistory } from './session-history.js';
import { messageSender } from '../telegram/message-sender.js';
import { parseSessionKey } from '../utils/session-key.js';
import { buildSyntheticCtx } from './synthetic-ctx.js';
import { scheduler, type Schedule } from './scheduler.js';

/**
 * Wires the scheduler to the rest of the bot. On boot, registers a fire
 * handler that resolves the session, posts a "🔔 Scheduled" header, then
 * enqueues the schedule's prompt through the normal turn pipeline so the
 * response renders identically to a user-typed message.
 *
 * Failures don't auto-disable on a single miss — the scheduler tracks
 * consecutive failures and disables only after MAX_CONSECUTIVE_FAILURES so
 * transient errors don't silently kill an otherwise healthy schedule.
 */

export function startScheduledRunner(bot: Bot): void {
  scheduler.loadAll((schedule) => fireSchedule(bot, schedule));
}

async function fireSchedule(bot: Bot, schedule: Schedule): Promise<void> {
  const { sessionKey, prompt, label } = schedule;
  const { chatId, threadId } = parseSessionKey(sessionKey);
  const threadOpts = threadId !== undefined ? { message_thread_id: threadId } : {};

  // Resolve the session — restore from disk if the PTY isn't live anymore.
  // The scheduler doesn't capture a long-lived ctx, so cold-restore is
  // expected after a bot restart.
  let { session } = sessionManager.getOrRestoreSession(sessionKey);
  if (!session) {
    // Fall back to the most recent persisted entry regardless of age — a
    // user who explicitly scheduled a task wants it to fire even if the
    // session has been idle for weeks.
    if (sessionHistory.getLastSession(sessionKey)) {
      session = sessionManager.resumeLastSession(sessionKey) ?? undefined;
    }
  }

  if (!session) {
    // Can't fire — let the user know but keep the schedule armed; they may
    // restore the project shortly.
    try {
      await bot.api.sendMessage(
        chatId,
        '⚠️ Scheduled fire skipped — no project bound to this chat. Use /dir to bind one, then the next fire will run.',
        threadOpts,
      );
    } catch (err) {
      console.error('[ScheduledRunner] failed to notify missing session:', err);
    }
    throw new Error('no session');
  }

  const folder = session.workingDirectory;
  if (folderIsGone(folder) && !getPtyProvider().hasLiveSession(sessionKey)) {
    const { text, entities } = folderGoneMessage(folder);
    try {
      await bot.api.sendMessage(chatId, text, { ...threadOpts, entities });
    } catch (err) {
      console.error('[ScheduledRunner] failed to notify missing folder:', err);
    }
    throw new FolderGoneError(folder);
  }

  const ctx = buildSyntheticCtx({ api: bot.api, sessionKey, syntheticText: prompt });
  const labelText = label ?? prompt.slice(0, 60);
  await messageSender.postScheduledFire(ctx, labelText, prompt);

  // Behind a turn that's running, as a message would be.
  const failure = await startTurn(ctx, sessionKey, { prompt, label: 'Scheduled', scheduled: true });
  // The chat has been told. The scheduler counts it.
  if (failure) throw failure;
}
