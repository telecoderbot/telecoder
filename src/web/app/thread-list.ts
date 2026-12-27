/** The list of threads: which are shown, in what order, and their rows. */

import type { ThreadInfo } from '../protocol.js';
import { ago, el, setText } from './dom.js';
import { orderThreads, searchThreads } from './search.js';

/** More than this nobody scrolls through; another word in the search does more. */
const MAX_ROWS = 150;

interface Row {
  element: HTMLElement;
  name: HTMLElement;
  about: HTMLElement;
  when: HTMLElement;
}

export class ThreadList {
  shown: ThreadInfo[] = [];
  query = '';
  /** Only this bot's threads. */
  botId: string | undefined;
  showDeleted = false;
  openKey: string | undefined;
  /** Where the arrow keys are while searching. */
  cursor = 0;
  private readonly rows = new Map<string, Row>();

  constructor(private readonly host: HTMLElement, private readonly threads: () => Iterable<ThreadInfo>, open: (key: string) => void) {
    // On the way down: a click that waits for the button to come up feels slower.
    host.addEventListener('mousedown', (event) => {
      const key = (event.target as Element).closest<HTMLElement>('.row')?.dataset.key;
      if (event.button !== 0 || !key) return;
      event.preventDefault();
      open(key);
    });
  }

  /** The bots that have a thread to show, in order of their names. */
  bots(): Array<{ id: string; name: string }> {
    const bots = new Map<string, string>();
    for (const thread of this.threads()) if (!thread.deleted || this.showDeleted) bots.set(thread.botId, thread.bot);
    return [...bots].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  render(): void {
    const searching = this.query.trim() !== '';
    // A search looks through deleted threads too: finding one back is half the point of it.
    const candidates = [...this.threads()].filter((thread) =>
      (!this.botId || thread.botId === this.botId) && (searching || this.showDeleted || !thread.deleted || thread.key === this.openKey));
    const found = searching ? searchThreads(candidates, this.query) : orderThreads(candidates);
    this.shown = found.slice(0, MAX_ROWS);
    this.cursor = Math.max(0, Math.min(this.cursor, this.shown.length - 1));

    const elements: Node[] = this.shown.map((thread, i) => this.row(thread, searching && i === this.cursor));
    if (found.length > MAX_ROWS) elements.push(el('p', 'empty', `${found.length - MAX_ROWS} more. Add a word to narrow it down.`));
    if (found.length === 0) elements.push(el('p', 'empty', searching ? 'No thread has all of these words.' : 'No threads yet.'));
    const same = elements.length === this.host.childNodes.length && elements.every((element, i) => element === this.host.childNodes[i]);
    if (!same) this.host.replaceChildren(...elements);
    const keys = new Set(this.shown.map((thread) => thread.key));
    for (const key of this.rows.keys()) if (!keys.has(key)) this.rows.delete(key);
  }

  private row(thread: ThreadInfo, atCursor: boolean): HTMLElement {
    let row = this.rows.get(thread.key);
    if (!row) {
      const [name, about, when] = [el('span', 'name'), el('span', 'about'), el('span', 'when')];
      row = { name, about, when, element: el('div', 'row', el('i', 'state'), name, when, about) };
      row.element.dataset.key = thread.key;
      row.element.setAttribute('role', 'option');
      this.rows.set(thread.key, row);
    }
    setText(row.name, thread.name);
    setText(row.about, [thread.state === 'idle' ? '' : thread.detail ?? thread.state, thread.deleted ? 'deleted' : '', thread.project, this.botId ? '' : thread.bot].filter(Boolean).join(' · '));
    setText(row.when, ago(thread.state === 'waiting' ? thread.since ?? thread.lastActivity : thread.lastActivity));
    const open = thread.key === this.openKey;
    const className = ['row', thread.state, open && 'open', atCursor && 'cursor', thread.deleted && 'deleted'].filter(Boolean).join(' ');
    if (row.element.className !== className) row.element.className = className;
    row.element.setAttribute('aria-selected', String(open));
    return row.element;
  }

  /** The thread `by` places from the open one, around the ends. */
  neighbour(by: 1 | -1, only: (thread: ThreadInfo) => boolean = () => true): string | undefined {
    const at = this.shown.findIndex((thread) => thread.key === this.openKey);
    const count = this.shown.length;
    for (let step = 1; step <= count; step++) {
      const thread = this.shown[(((at === -1 && by === -1 ? 0 : at) + by * step) % count + count) % count];
      if (thread && thread.key !== this.openKey && only(thread)) return thread.key;
    }
    return undefined;
  }

  moveCursor(by: 1 | -1): void {
    if (this.shown.length === 0) return;
    this.cursor = (this.cursor + by + this.shown.length) % this.shown.length;
    this.render();
    this.host.querySelector('.cursor')?.scrollIntoView({ block: 'nearest' });
  }
}
