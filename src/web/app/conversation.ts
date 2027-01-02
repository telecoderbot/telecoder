/** The part of a conversation the app has, kept up to date with what the server sends. */

import type { Item, ItemsMessage, Usage } from '../protocol.js';

export interface Conversation {
  id: string;
  /** The number of its first item here; the ones before it are on the server. */
  from: number;
  items: Item[];
  /** How many prompts there are ahead of `from`. A copy the browser kept from an older app doesn't say. */
  promptsBefore?: number;
  usage?: Usage;
  /** Its log is gone from the server. */
  missing?: true;
}

export const promptsIn = (items: Item[]) => items.filter((item) => item.kind === 'prompt').length;

/**
 * Work a message in. Answers `gap` when something in between was missed and
 * the thread has to be asked for again.
 */
export function applyItems(have: Conversation | undefined, message: ItemsMessage): Conversation | 'gap' {
  const about = { usage: message.usage, ...(message.missing ? { missing: message.missing } : {}) };
  const fresh = () => ({ id: message.conversation, from: message.from, items: message.items, promptsBefore: message.promptsBefore, ...about });
  if (message.reset) return fresh();
  if (!have || have.id !== message.conversation) return 'gap';
  if (message.from < have.from) return fresh();
  const at = message.from - have.from;
  if (at > have.items.length) return 'gap';
  const kept = have.items.slice(0, at);
  return { id: have.id, from: have.from, items: [...kept, ...message.items], promptsBefore: message.promptsBefore - promptsIn(kept), ...about };
}

/** Put older items in front. Leaves the conversation as it is if they don't join up. */
export function prependItems(have: Conversation, message: ItemsMessage): Conversation {
  if (have.id !== message.conversation || message.from + message.items.length !== have.from) return have;
  return { ...have, from: message.from, promptsBefore: message.promptsBefore, items: [...message.items, ...have.items] };
}
