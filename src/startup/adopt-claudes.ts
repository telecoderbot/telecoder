/**
 * Taking over the claudes that kept running while the bot restarted.
 *
 * They run in the Claude host (host/claude-host.ts), which hands them to the bot
 * when it connects, each with what the bot before it kept (claude/kept-session.ts).
 * One this bot can't go on with is ended, and its chat's next message resumes the
 * conversation in a new claude, as after any restart without the host.
 */

import type { Api } from 'grammy';
import { claudesOutliveRestart, runningClaudes, takeRequests } from '../claude/pty-backend.js';
import { readKeptSession, type KeptSession } from '../claude/kept-session.js';
import { sessionManager } from '../claude/session-manager.js';
import { buildSyntheticCtx } from '../claude/synthetic-ctx.js';
import { getPtyProvider } from '../providers/claude-provider.js';
import { parseSessionKey } from '../utils/session-key.js';
import { allowedChatIds } from './shared.js';

/** Why this bot can't go on with a claude, or null when it can. Makes its conversation the chat's. */
function whyNot(kept: KeptSession | null): string | null {
  if (!kept) return 'kept by a build this one can\'t read';
  // The bot went down in the middle of a turn, and the turn with it.
  if (kept.busy) return 'it was in the middle of a turn';
  if (kept.idUnclaimed) return 'nothing was said in it yet';
  const { sessionKey } = kept;
  if (!allowedChatIds().has(parseSessionKey(sessionKey).chatId)) return 'its chat is no longer allowed';
  if (getPtyProvider().hasLiveSession(sessionKey)) return 'its chat has another one';
  const session = sessionManager.getSession(sessionKey) ?? sessionManager.resumeLastSession(sessionKey);
  if (session?.claudeSessionId !== kept.claudeSessionId || session.workingDirectory !== kept.cwd) {
    return 'its chat has moved on to another conversation';
  }
  return null;
}

/** Before the first update, and before the chats are restored: see index.ts. */
export async function adoptRunningClaudes(api: Api): Promise<void> {
  if (!claudesOutliveRestart()) return;
  for (const claude of runningClaudes()) {
    const kept = readKeptSession(claude.meta);
    const where = kept?.sessionKey ?? `pid ${claude.pty.pid}`;
    let reason = whyNot(kept);
    if (!reason) {
      try {
        const ctx = buildSyntheticCtx({ api, sessionKey: kept!.sessionKey, syntheticText: '' });
        await getPtyProvider().adopt(claude, kept!, ctx);
        console.log(`[Adopt] ${where}: claude kept running (pid ${claude.pty.pid})`);
      } catch (err) {
        console.error(`[Adopt] ${where}:`, err);
        reason = 'taking it over failed';
      }
    }
    if (reason) {
      console.log(`[Adopt] ${where}: ending claude (pid ${claude.pty.pid}), ${reason}`);
      claude.pty.kill();
    }
  }
  getPtyProvider().startKeeping();
  takeRequests();
}
