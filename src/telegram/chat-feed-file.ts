/**
 * What the file of a chat feed holds (chat-feed.ts). On its own because the web
 * server (web/threads.ts) reads that file too, and has no bot's settings.
 */

import type { MessageEntity } from 'grammy/types';
import * as path from 'path';
import { z } from 'zod';

const fileSchema = z.object({
  name: z.string(),
  /** What the bot's copy of it is called. Nobody can guess it, so it's the key to the file too. Without it there is no copy. */
  id: z.string().regex(/^[0-9a-f]{32}$/).optional(),
  size: z.number().optional(),
});
export type FeedFile = z.infer<typeof fileSchema>;

const entrySchema = z.object({
  /** Our own, as Telegram gives a message its id only once it has taken it. */
  id: z.number(),
  /**
   * `said`: something the bot said. `question`: it waits for an answer, or did.
   * `command`: a command of the bot's that the user typed.
   */
  kind: z.enum(['said', 'question', 'command']),
  sessionKey: z.string(),
  chatId: z.number(),
  at: z.number(),
  /** Telegram's id for it, once it has one. */
  messageId: z.number().optional(),
  text: z.string(),
  /** The file it is. `text` is the caption then. */
  file: fileSchema.optional(),
  entities: z.custom<MessageEntity[]>(Array.isArray).optional(),
  /** Its buttons: what a press sends the bot, or the link it opens. */
  rows: z.array(z.array(z.object({ text: z.string(), data: z.string().optional(), url: z.string().optional() }))),
  /** The plan it asks to approve, in Markdown. In Telegram that is a message of its own. */
  plan: z.string().optional(),
  /** What the user sends next is the answer to it. */
  takesReply: z.boolean().optional(),
});
export type FeedEntry = z.infer<typeof entrySchema>;

export const feedSchema = z.object({ entries: z.array(entrySchema) });

export const feedFileName = (botId: string | number) => `chat-feed-${botId}.json`;
/** Where the copy of a file is, in the state directory. */
export const feedFilePath = (botId: string | number, id = '') => path.join(`chat-files-${botId}`, id);
