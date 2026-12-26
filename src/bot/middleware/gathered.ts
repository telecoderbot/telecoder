/**
 * Messages that go as one: gathered by the text collector, the album collector or
 * /collect. The first carries the others, on the message itself, so they stay with
 * it when it's set aside or written to disk. Each is as it was sent, so what only
 * one of them has, such as the mention of the bot or an album's caption, is to be
 * looked for in all of them.
 */

import type { Message } from 'grammy/types';

interface Lead {
  /** Forwards, and what was typed along with them. Empty on a forward by itself, which is labelled the same way. */
  bundle?: Message[];
  /** Files sent together. */
  album?: Message[];
  /** Its text is that of several: the parts Telegram split a long one into. */
  batched?: boolean;
}

/** The other messages this one leads, or undefined when it leads none. */
export function bundleParts(message: object | undefined): Message[] | undefined {
  return (message as Lead | undefined)?.bundle;
}

/** The other files of the album this message leads, or undefined when it leads none. */
export function albumParts(message: object | undefined): Message[] | undefined {
  return (message as Lead | undefined)?.album;
}

/**
 * Whether this message carries the text of several. An edit to one of them can't
 * be applied, since it would replace the text of the lot.
 */
export function wasSplit(message: object): boolean {
  return (message as Lead).batched === true;
}

/** This message and those gathered into it. */
export function allIn(message: Message): Message[] {
  return [message, ...(bundleParts(message) ?? albumParts(message) ?? [])];
}

/** The same, with the first of them no longer carrying the others. */
export function takenApart(message: Message): Message[] {
  const { bundle, album, ...first } = message as Message & Lead;
  return [first as Message, ...(bundle ?? album ?? [])];
}

/** The first thing said in it, as text or as a caption. */
export function firstWords(message: Message): string | undefined {
  return allIn(message).map((one) => one.text ?? one.caption).find((words) => words?.trim());
}
