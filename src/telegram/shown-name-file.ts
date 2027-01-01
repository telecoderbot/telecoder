/**
 * What the file with the name Telegram shows for a bot holds (botname-settings.ts).
 * On its own because the web server (web/threads.ts) reads that file too, and has no
 * bot's settings.
 */

import { z } from 'zod';

export const shownNameSchema = z.object({ name: z.string() });

/** Called after what it was first for: not sending Telegram a name it has already. */
export const shownNameFileName = (botId: string | number) => `setmyname-lastsent-${botId}.json`;
