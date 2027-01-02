/**
 * A thread as the web app shows it: the conversation from Claude Code's log, with
 * what the bot said itself (telegram/chat-feed.ts) in between, by when it did.
 *
 * Both are followed on their own, and either can change near the end. The items
 * are numbered as one list, so the app needs to know nothing of the two.
 */

import type { FeedEntry } from '../telegram/chat-feed-file.js';
import { itemFile } from './files.js';
import { entitiesToHtml, plainToHtml } from './markdown-html.js';
import type { Item, ItemsMessage } from './protocol.js';
import type { Transcript } from './transcript.js';

/** Something the bot said, and how many items of the conversation come before it. */
interface Placed {
  before: number;
  entry: FeedEntry;
  /** To tell one that changed. */
  says: string;
}

/** By the entry as it was read: it is asked for again whenever something near it changes. */
const drawn = new WeakMap<FeedEntry, Item>();

function itemOf(entry: FeedEntry): Item {
  let item = drawn.get(entry);
  if (!item) {
    const { id, kind, at, text, entities, chatId, file } = entry;
    // In a group, everybody should see who pressed it, so that is done in Telegram.
    const rows = entry.rows.map((row) => row.filter(({ url }) => url !== undefined || chatId > 0)).filter((row) => row.length > 0);
    item = {
      id: `said-${id}`, kind: kind === 'command' ? 'command' : 'said', at,
      ...(file ? { file: itemFile(file) } : {}),
      // A file can come without a word.
      ...(file && !text ? {} : { html: kind === 'command' ? plainToHtml(text) : entitiesToHtml(text, entities) }),
      ...(rows.length > 0 ? { rows, message: id } : {}),
    };
    drawn.set(entry, item);
  }
  return item;
}

export class ThreadFeed {
  private placed: Placed[] = [];
  /** How many items there were when it was last looked at. */
  private known = 0;

  constructor(private readonly transcript: Transcript | undefined, private said: FeedEntry[]) {
    this.placed = this.place();
    this.known = this.length;
  }

  get length(): number {
    return (this.transcript?.length ?? 0) + this.placed.length;
  }

  /** The number of the first thing the bot said from number `from` on. */
  firstSaid(from: number): number | undefined {
    const at = this.placed.findIndex(({ before }, i) => before + i >= from);
    return at === -1 ? undefined : this.placed[at]!.before + at;
  }

  idAt(index: number): string | undefined {
    return this.items(index, index + 1)[0]?.id;
  }

  /** Items as the app is sent them. */
  part(from: number, to?: number): Pick<ItemsMessage, 'from' | 'items' | 'promptsBefore'> {
    const said = this.placed.filter(({ before }, i) => before + i < from).length;
    return { from, items: this.items(from, to), promptsBefore: this.transcript?.promptsBefore(from - said) ?? 0 };
  }

  items(from: number, to = this.length): Item[] {
    const items: Item[] = [];
    let next = this.placed.findIndex(({ before }, i) => before + i >= from);
    if (next === -1) next = this.placed.length;
    for (let i = Math.max(0, from); i < Math.min(to, this.length);) {
      const placed = this.placed[next];
      if (placed && placed.before + next === i) {
        items.push(itemOf(placed.entry));
        next++;
        i++;
        continue;
      }
      const end = Math.min(to, placed ? placed.before + next : this.length);
      items.push(...this.transcript!.items(i - next, end - next));
      i = end;
    }
    return items;
  }

  /** The conversation changed from its item `from` on, or the bot said something. Answers the number of the first item that did, if any. */
  update({ from, said }: { from?: number; said?: FeedEntry[] }): number | undefined {
    const [old, before] = [this.placed, this.known];
    if (said) this.said = said;
    this.placed = this.place();
    this.known = this.length;
    let changed = from === undefined ? Infinity : from + this.placed.filter((one) => one.before <= from).length;
    for (let i = 0; i < Math.max(old.length, this.placed.length); i++) {
      const [was, is] = [old[i], this.placed[i]];
      if (was && is && was.before === is.before && was.says === is.says) continue;
      changed = Math.min(changed, i + Math.min(was?.before ?? Infinity, is?.before ?? Infinity));
      break;
    }
    return changed < this.length || before > this.length ? Math.min(changed, this.length) : undefined;
  }

  private place(): Placed[] {
    const { transcript } = this;
    const count = transcript?.length ?? 0;
    let start: number | undefined;
    for (let i = 0; i < count && start === undefined; i++) start = transcript!.timeAt(i);
    const placed: Placed[] = [];
    let before = count;
    for (const entry of [...this.said].reverse()) {
      // From a conversation the thread was in before this one.
      if (start !== undefined && entry.at < start) break;
      while (before > 0 && (transcript!.timeAt(before - 1) ?? 0) > entry.at) before--;
      placed.unshift({ before, entry, says: JSON.stringify(entry) });
    }
    return placed;
  }
}
