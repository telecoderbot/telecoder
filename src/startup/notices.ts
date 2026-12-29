/**
 * Warning a chat at startup that its task was cut off mid-run by a build that
 * couldn't go on with it. It fills in the `notified` set, so the messages after
 * it don't tell that chat the same again.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { Bot } from 'grammy';
import { z } from 'zod';
import { BOT_ID } from '../config.js';
import { sessionManager } from '../claude/session-manager.js';
import { getStateDir, readJsonFile } from '../utils/json-store.js';
import { parseSessionKey } from '../utils/session-key.js';
import { tellCutOff } from '../bot/turns.js';
import { allowedChatIds } from './shared.js';

const cutOffSchema = z.object({
  entries: z.array(z.object({ sessionKey: z.string(), messagePreview: z.string() })),
});

/**
 * Tell the chats whose turn ended with the bot, so the user knows their last
 * prompt may not have completed. A bot goes on with the turns of the one before it
 * (carry-on-turns.ts), but the builds that didn't left a file with the turns they
 * were in, and the first start after an update finds it.
 */
export async function notifyInterruptedSessions(bot: Bot, notified: Set<string>): Promise<void> {
  const file = path.join(getStateDir(), `in-flight-${BOT_ID}.json`);
  const interrupted = readJsonFile(file, cutOffSchema, 'InFlight')?.entries ?? [];
  fs.rmSync(file, { force: true });

  for (const { sessionKey, messagePreview } of interrupted) {
    if (!allowedChatIds().has(parseSessionKey(sessionKey).chatId)) continue;

    // Make sure the session is live in memory so the user can immediately reply.
    if (!sessionManager.getSession(sessionKey)) sessionManager.resumeLastSession(sessionKey);
    await tellCutOff(bot.api, sessionKey, messagePreview);
    notified.add(sessionKey);
  }
}
