/**
 * Helpers shared by every message-handling entry point: `handleMessage`, the
 * ForceReply handlers, and the voice, upload and button handlers.
 */

import { Context } from 'grammy';
import * as path from 'path';
import { config } from '../../../config.js';
import { sessionManager } from '../../../claude/session-manager.js';
import { summarizeTopicWithHaiku } from '../../../claude/auto-topic-haiku.js';
import { recapTurns, requestRecap } from '../../../claude/prompt-recap.js';
import { readLastAiTitle } from '../../../claude/session-jsonl.js';
import { namesThread } from '../../../telegram/thread-titles.js';
import { userPreferences } from '../../../providers/user-preferences.js';
import { parseSessionKey } from '../../../utils/session-key.js';
import { getSessionTopic, setSessionTopic } from '../command.handler.js';
import { getMsSinceTopicSet } from '../command/topic-store.js';

export { requireSession } from '../session-guard.js';

export async function replyFeatureDisabled(ctx: Context, feature: string): Promise<void> {
  await ctx.reply(`⚠️ ${feature} feature is disabled in configuration.`);
}

/**
 * Fire-and-forget topic update via a parallel Haiku call. Runs alongside
 * the main agent turn so the status line and the thread name reflect the new
 * topic almost immediately, without depending on the main agent calling
 * telecoder_set_topic.
 */
export function fireAutoTopic(ctx: Context, sessionKey: string, userMessage: string): void {
  fireRecap(sessionKey, userMessage);
  if (!config.AUTO_TOPIC_HAIKU) return;
  // Fire if the topic will be visible somewhere — the status line or the
  // thread's name. Skipping when nothing displays it avoids wasted Haiku calls.
  const { chatId } = parseSessionKey(sessionKey);
  const wantsTopic = userPreferences.getShowTopicInStatusLine(chatId)
    || namesThread(sessionKey);
  if (!wantsTopic) return;
  void (async () => {
    try {
      const previousTopic = getSessionTopic(sessionKey);
      const startedAt = Date.now();
      const workingDirectory = sessionManager.getSession(sessionKey)?.workingDirectory;
      let topic = await summarizeTopicWithHaiku(
        userMessage,
        previousTopic,
        workingDirectory ? path.basename(workingDirectory) : undefined,
      );
      // The agent (or the user's /topic) set one while Haiku was thinking:
      // that topic is newer and deliberate, and Haiku's guess, made from the
      // topic before it, would otherwise land a few seconds later on top.
      const setSince = getMsSinceTopicSet(sessionKey);
      if (setSince !== undefined && setSince < Date.now() - startedAt) return;
      // If Haiku failed AND we have no prior topic at all, seed from Claude
      // Code's aiTitle so the status line shows *something* instead of staying
      // blank until the next turn succeeds. With a prior topic we keep it.
      if (!topic && !previousTopic) {
        const session = sessionManager.getSession(sessionKey);
        if (session?.claudeSessionId) {
          topic = readLastAiTitle(session.workingDirectory, session.claudeSessionId);
        }
      }
      if (!topic) return;
      // Topic lives in the status line and the thread name, not the Telegram
      // bot name, so no setMyName call.
      setSessionTopic(sessionKey, topic);
    } catch (err) {
      console.debug('[AutoTopic] Side-call update failed:', err instanceof Error ? err.message : err);
    }
  })();
}

/**
 * Start the footer's recap of what the user asked lately, alongside the turn,
 * when the footer will show it. Unlike the topic it runs on a "yeah" too:
 * that's where a recap helps most, saying what the "yeah" agreed to.
 */
function fireRecap(sessionKey: string, userMessage: string): void {
  const { chatId } = parseSessionKey(sessionKey);
  if (!userPreferences.getShowStatusLine(chatId) || !userPreferences.getShowRecapInStatusLine(chatId)) return;
  const session = sessionManager.getSession(sessionKey);
  if (!session) return;
  try {
    void requestRecap(sessionKey, recapTurns(session.workingDirectory, session.claudeSessionId, userMessage), {
      project: path.basename(session.workingDirectory),
    });
  } catch (err) {
    console.debug('[Recap] Could not start:', err instanceof Error ? err.message : err);
  }
}
