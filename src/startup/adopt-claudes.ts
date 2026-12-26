/**
 * Taking over the claudes that kept running while the bot restarted.
 *
 * They run in the Claude host (host/claude-host.ts), which hands them to the bot
 * when it connects, each with what the bot before it kept (claude/kept-session.ts).
 * One this bot can't go on with is ended, and its chat's next message resumes the
 * conversation in a new claude, as after any restart without the host.
 *
 * A claude in the middle of a turn is taken over like any other. The turn itself
 * goes on after this (carry-on-turns.ts), and what Claude asks meanwhile waits in
 * the host until then.
 */

import type { Api } from 'grammy';
import { itemsIn } from '../bot/inbox.js';
import { whyLeftOver } from '../bot/middleware/queued-messages.js';
import { claudesOutliveRestart, runningClaudes } from '../claude/pty-backend.js';
import { readKeptSession, type KeptSession } from '../claude/kept-session.js';
import { sessionManager } from '../claude/session-manager.js';
import { buildSyntheticCtx } from '../claude/synthetic-ctx.js';
import { getPtyProvider } from '../providers/claude-provider.js';
import { parseSessionKey } from '../utils/session-key.js';
import { allowedChatIds } from './shared.js';

/** Why this bot can't go on with a claude, or null when it can. Makes its conversation the chat's. */
function whyNot(kept: KeptSession | null): string | null {
  if (!kept) return 'kept by a build this one can\'t read';
  const { sessionKey } = kept;
  if (kept.busy && kept.inTurn === undefined) return 'the bot was in the middle of something at its keyboard';
  if (kept.inTurn && turnIn(sessionKey) === 'crashed') return 'the bot kept crashing on its turn';
  if (kept.idUnclaimed) return 'nothing was said in it yet';
  if (!allowedChatIds().has(parseSessionKey(sessionKey).chatId)) return 'its chat is no longer allowed';
  if (getPtyProvider().hasLiveSession(sessionKey)) return 'its chat has another one';
  const session = sessionManager.getSession(sessionKey) ?? sessionManager.resumeLastSession(sessionKey);
  if (session?.claudeSessionId !== kept.claudeSessionId || session.workingDirectory !== kept.cwd) {
    return 'its chat has moved on to another conversation';
  }
  return null;
}

/** Whether the turn that was running in the chat is to go on, and if not, why. Undefined when there was none. */
function turnIn(sessionKey: string): 'goes on' | 'crashed' | 'gone-long' | undefined {
  const item = itemsIn(sessionKey).find(({ turn, started }) => turn && started);
  return item && (whyLeftOver(item) ?? 'goes on');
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
        await getPtyProvider().adopt(claude, kept!, ctx, turnIn(kept!.sessionKey) === 'goes on');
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
}
