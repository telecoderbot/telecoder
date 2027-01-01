/**
 * What the file with a bot's profile picture holds (bot-photo.ts). On its own because
 * the web server (web/threads.ts) reads that file too, and has no bot's settings.
 */

import { z } from 'zod';

export const botPhotoSchema = z.object({
  /** Telegram's id for the picture, which a new one doesn't share. */
  id: z.string(),
  /** In base64. */
  jpeg: z.string().regex(/^[\w+/]+={0,2}$/),
});

export const botPhotoFileName = (botId: string | number) => `bot-photo-${botId}.json`;
