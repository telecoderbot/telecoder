/**
 * Albums: files sent together, gathered into one message.
 *
 * Telegram has no message holding several files. Files picked together arrive
 * one message each, with the caption on just one of them. Taken one at a time,
 * each became a turn of its own: Claude answered once per file, never knowing
 * the others came with it, and all but one went without the caption.
 *
 * With "Group items" on, the parts share a `media_group_id`, but that can't be
 * relied on: with it off they share nothing, and the comment typed in the send
 * box goes on the last file; and a pick the client can't put in one album
 * (photos with documents, more than ten files) goes as several groups. So what
 * ties the parts together here is who sent them, where, and when: every file a
 * sender sends in a thread with no more than ALBUM_WAIT_MS between one and the
 * next is one lot, grouped or not. A file sent alone waits that long too, for
 * the others that may be behind it.
 *
 * The parts are gathered into the first to arrive, which carries the others in
 * `album` and goes on alone. handlers/album.handler.ts sends the lot as one
 * prompt. The others leave the stream. Anything else the sender sends ends the
 * wait, and the files go first, so nothing overtakes them.
 *
 * The caption moves onto that first part when another has it. The group
 * mention gate reads it to decide whether a message is for the bot, and this
 * runs ahead of the gate, since a part without the caption would fail it on its
 * own. It runs behind auth, so only an allowed sender's parts are gathered, and
 * ahead of sequentialize, like the message batcher: the parts would otherwise
 * wait there behind the first one's turn.
 *
 * The parts ride on the message itself, so they stay with a message set aside
 * and sent later, which comes back through here and goes straight on.
 */

import { type Context, type MiddlewareFn } from 'grammy';
import type { Message } from 'grammy/types';
import { absorb } from '../inbox.js';
import { hasBeenInLine } from './second-pass.js';

/**
 * How long after the last file the lot is taken as complete. The files of one
 * send arrive within moments of each other: a client uploads an album's files
 * before it sends any of them, and ungrouped files go out as their uploads end.
 */
export const ALBUM_WAIT_MS = 1000;

interface PendingAlbum {
  lead: Message;
  parts: Message[];
  timer: NodeJS.Timeout;
  close: () => void;
}

const albums: Map<string, PendingAlbum> = new Map();

/** The other parts of the album this message leads, or undefined when it leads none. */
export function albumParts(message: object | undefined): Message[] | undefined {
  return (message as { album?: Message[] } | undefined)?.album;
}

/** Whether a message is a file that can be sent with others: what an album can hold. */
function isFile(message: Message): boolean {
  return !!(message.photo || message.document || message.video || message.audio || message.animation);
}

export function createAlbumMiddleware(): MiddlewareFn<Context> {
  return async (ctx, next) => {
    const message = ctx.message;
    // A bundle carries its album's parts already, each on its own.
    if (!message || albumParts(message) || (message as { bundle?: unknown }).bundle || !ctx.chat || hasBeenInLine(ctx.update)) return next();

    const thread = message.is_topic_message ? message.message_thread_id : undefined;
    const key = `${ctx.chat.id}:${thread ?? ''}:${ctx.from?.id ?? ''}`;
    const existing = albums.get(key);

    if (!isFile(message)) {
      if (existing) {
        // The files held go first. The released one carries on from a resolved
        // promise; give it the turn it needs to get past here.
        existing.close();
        await new Promise((resolve) => setImmediate(resolve));
      }
      return next();
    }

    if (existing) {
      existing.parts.push(message);
      absorb(message, existing.lead);
      existing.timer.refresh();
      return; // absorbed into the first file
    }

    const parts: Message[] = [];
    await new Promise<void>((resolve) => {
      const close = (): void => {
        clearTimeout(timer);
        if (albums.get(key)?.parts === parts) albums.delete(key);
        resolve();
      };
      const timer = setTimeout(close, ALBUM_WAIT_MS);
      albums.set(key, { lead: message, parts, timer, close });
    });

    if (parts.length > 0) {
      const captioned = message.caption ? undefined : parts.find((part) => part.caption);
      if (captioned) {
        Object.assign(message, { caption: captioned.caption, caption_entities: captioned.caption_entities });
        delete (captioned as { caption?: string }).caption;
        delete (captioned as { caption_entities?: unknown }).caption_entities;
      }
      console.log(`[Album] Gathered ${parts.length + 1} files sent together`);
      Object.assign(message, { album: parts });
    }
    return next();
  };
}
