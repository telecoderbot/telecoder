/** The list of threads: which are shown, in what order, and their rows. */

import type { ThreadInfo } from '../protocol.js';
import { ago, el, setText } from './dom.js';
import { isNewThread, type NewThread } from './new-thread.js';
import { namesOfProjects } from './projects.js';
import { describeState, isStopped, orderThreads, searchThreads } from './search.js';

/** More than this nobody scrolls through; another word in the search does more. */
const MAX_ROWS = 150;

interface Row {
  element: HTMLElement;
  name: HTMLElement;
  draft: HTMLElement;
  about: HTMLElement;
  when: HTMLElement;
}

interface Source {
  threads: () => Iterable<ThreadInfo>;
  /** The ones you are about to start, the latest first. */
  newThreads: () => NewThread[];
  /** Whether you typed something in this thread and didn't send it. */
  hasDraft: (key: string) => boolean;
}

/** Above the other threads, and below the ones that wait on you. */
function placeNew(ordered: ThreadInfo[], fresh: NewThread[]): ThreadInfo[] {
  const at = ordered.findIndex((thread) => !isStopped(thread));
  return at === -1 ? [...ordered, ...fresh] : [...ordered.slice(0, at), ...fresh, ...ordered.slice(at)];
}

function discardButton(): HTMLElement {
  const button = el('button', 'discard', '×') as HTMLButtonElement;
  button.type = 'button';
  button.title = 'Discard';
  button.tabIndex = -1;
  button.setAttribute('aria-label', 'Discard this new thread');
  return button;
}

export class ThreadList {
  shown: ThreadInfo[] = [];
  query = '';
  /** Only the threads in this directory. There is none until a thread is open. */
  project: string | undefined;
  showDeleted = false;
  openKey: string | undefined;
  /** Where the arrow keys are while searching. */
  cursor = 0;
  private readonly rows = new Map<string, Row>();

  constructor(private readonly host: HTMLElement, private readonly source: Source, open: (key: string) => void, discard: (key: string) => void) {
    const keyAt = (event: Event) => (event.target as Element).closest<HTMLElement>('.row')?.dataset.key;
    const onDiscard = (event: Event) => (event.target as Element).closest('.discard') !== null;
    // On the way down: a click that waits for the button to come up feels slower.
    host.addEventListener('mousedown', (event) => {
      const key = keyAt(event);
      if (event.button !== 0 || !key) return;
      event.preventDefault();
      if (!onDiscard(event)) open(key);
    });
    host.addEventListener('click', (event) => {
      const key = keyAt(event);
      if (key && onDiscard(event)) discard(key);
    });
  }

  /** The threads that have a place in the list when nothing is searched for. */
  listed(): ThreadInfo[] {
    return [...this.source.threads()].filter((thread) => this.showDeleted || !thread.deleted || thread.key === this.openKey);
  }

  render(): void {
    const searching = this.query.trim() !== '';
    // A search looks everywhere, in deleted threads too: finding one back is half the point of it.
    const fresh = this.source.newThreads().filter((thread) => searching || !this.project || thread.projectPath === this.project);
    const candidates = searching ? [...this.source.threads(), ...fresh] : this.listed().filter((thread) => !this.project || thread.projectPath === this.project);
    const names = searching ? namesOfProjects(this.source.threads()) : undefined;
    const withBot = !searching && new Set(candidates.map((thread) => thread.botId)).size > 1;
    const found = searching ? searchThreads(candidates, this.query) : placeNew(orderThreads(candidates), fresh);
    this.shown = found.slice(0, MAX_ROWS);
    this.cursor = Math.max(0, Math.min(this.cursor, this.shown.length - 1));

    const elements: Node[] = this.shown.map((thread, i) => this.row(thread, searching && i === this.cursor, names?.get(thread.projectPath) ?? (withBot ? thread.bot : '')));
    if (found.length > MAX_ROWS) elements.push(el('p', 'empty', `${found.length - MAX_ROWS} more. Add a word to narrow it down.`));
    if (found.length === 0) elements.push(el('p', 'empty', searching ? 'No thread has all of these words.' : 'No threads yet.'));
    const same = elements.length === this.host.childNodes.length && elements.every((element, i) => element === this.host.childNodes[i]);
    if (!same) this.host.replaceChildren(...elements);
    const keys = new Set(this.shown.map((thread) => thread.key));
    for (const key of this.rows.keys()) if (!keys.has(key)) this.rows.delete(key);
  }

  private row(thread: ThreadInfo, atCursor: boolean, where: string): HTMLElement {
    let row = this.rows.get(thread.key);
    if (!row) {
      const [name, draft, about, when] = [el('span', 'name'), el('span', 'draft'), el('span'), el('span', 'when')];
      row = { name, draft, about, when, element: el('div', 'row', el('i', 'state'), name, when, el('span', 'about', draft, about)) };
      if (isNewThread(thread)) when.replaceWith(discardButton());
      row.element.dataset.key = thread.key;
      row.element.setAttribute('role', 'option');
      this.rows.set(thread.key, row);
    }
    const open = thread.key === this.openKey;
    const fresh = isNewThread(thread) ? thread : undefined;
    // In the open one you see it in the box. A new one has nothing else to say, until you sent it.
    const draft = this.source.hasDraft(thread.key) && (!open || (fresh !== undefined && !fresh.progress));
    const about = [fresh?.progress ?? (thread.deleted ? 'Deleted' : describeState(thread)), where].filter(Boolean).join(' · ');
    setText(row.name, thread.name);
    setText(row.draft, draft ? 'Draft' : '');
    setText(row.about, draft && about ? ` · ${about}` : about);
    setText(row.when, ago(isStopped(thread) ? thread.since ?? thread.lastActivity : thread.lastActivity));
    const className = ['row', fresh && 'new', fresh?.onItsWay && 'on-its-way', thread.putOff ? 'put-off' : thread.state === 'open' ? 'open-ends' : thread.state, thread.meanwhile && 'meanwhile', open && 'open', atCursor && 'cursor', thread.deleted && 'deleted'].filter(Boolean).join(' ');
    if (row.element.className !== className) row.element.className = className;
    row.element.setAttribute('aria-selected', String(open));
    return row.element;
  }

  /** The thread `by` places from the open one, around the ends. */
  neighbour(by: 1 | -1): string | undefined {
    const at = this.shown.findIndex((thread) => thread.key === this.openKey);
    const count = this.shown.length;
    return this.shown[at === -1 ? (by === 1 ? 0 : count - 1) : (at + by + count) % count]?.key;
  }

  /** Where to go when the open thread goes, the best first: the ones below it, then the ones above it from there up. */
  nearby(): string[] {
    const keys = this.shown.map((thread) => thread.key);
    const at = keys.indexOf(this.openKey ?? '');
    return at === -1 ? keys : [...keys.slice(at + 1), ...keys.slice(0, at).reverse()];
  }

  moveCursor(by: 1 | -1): void {
    if (this.shown.length === 0) return;
    this.cursor = (this.cursor + by + this.shown.length) % this.shown.length;
    this.render();
    this.host.querySelector('.cursor')?.scrollIntoView({ block: 'nearest' });
  }
}
