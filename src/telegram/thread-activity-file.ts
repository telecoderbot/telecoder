/**
 * What the file with each thread's last message holds (thread-activity.ts). On its
 * own because the web server (web/threads.ts) reads that file too, and has no bot's
 * settings.
 */

import { z } from 'zod';

/** By session key, in milliseconds. */
export const threadActivitySchema = z.object({ threads: z.record(z.string(), z.number()) });

export const threadActivityFileName = (botId: string | number) => `thread-activity-${botId}.json`;
