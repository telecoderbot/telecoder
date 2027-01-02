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
  deleted: boolean;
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

function restoreButton(): HTMLElement {
  const button = el('button', 'restore', 'Restore') as HTMLButtonElement;
  button.type = 'button';
  button.tabIndex = -1;
  return button;
}

/** The ones deleted last on top. */
const goneSince = (thread: ThreadInfo) => thread.deletedAt ?? thread.lastActivity;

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
  /** Above the deleted threads, which are at the end. */
  private readonly section = el('button', 'section', 'Deleted', el('span', 'count')) as HTMLButtonElement;

  constructor(private readonly host: HTMLElement, private readonly source: Source, open: (key: string) => void, discard: (key: string) => void, restore: (key: string) => void) {
    this.section.type = 'button';
    this.section.tabIndex = -1;
    this.section.dataset.action = 'toggle_deleted';
    const keyAt = (event: Event) => (event.target as Element).closest<HTMLElement>('.row')?.dataset.key;
    const on = (event: Event, button: string) => (event.target as Element).closest(button) !== null;
    // On the way down: a click that waits for the button to come up feels slower.
    host.addEventListener('mousedown', (event) => {
      const key = keyAt(event);
      if (event.button !== 0 || !key) return;
      event.preventDefault();
      if (!on(event, '.discard, .restore')) open(key);
    });
    host.addEventListener('click', (event) => {
      const key = keyAt(event);
      if (key && on(event, '.discard')) discard(key);
      if (key && on(event, '.restore')) restore(key);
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
    const found = searching ? searchThreads(candidates, this.query) : placeNew(orderThreads(candidates.filter((thread) => !thread.deleted)), fresh);
    const gone = searching ? [] : candidates.filter((thread) => thread.deleted).sort((a, b) => goneSince(b) - goneSince(a));
    const rowsAbove = Math.min(found.length, MAX_ROWS);
    this.shown = [...found.slice(0, MAX_ROWS), ...gone.slice(0, MAX_ROWS)];
    this.cursor = Math.max(0, Math.min(this.cursor, this.shown.length - 1));

    const elements: Node[] = this.shown.map((thread, i) => this.row(thread, searching, searching && i === this.cursor, names?.get(thread.projectPath) ?? (withBot ? thread.bot : '')));
    const allGone = searching ? 0 : [...this.source.threads()].filter((thread) => thread.deleted && (!this.project || thread.projectPath === this.project)).length;
    if (allGone > 0) {
      setText(this.section.querySelector('.count')!, String(allGone));
      this.section.setAttribute('aria-expanded', String(this.showDeleted));
      elements.splice(rowsAbove, 0, this.section);
    }
    if (gone.length > MAX_ROWS) elements.push(el('p', 'empty', `${gone.length - MAX_ROWS} more. Search to find one.`));
    if (found.length > MAX_ROWS) elements.splice(rowsAbove, 0, el('p', 'empty', `${found.length - MAX_ROWS} more. Add a word to narrow it down.`));
    if (found.length === 0) elements.unshift(el('p', 'empty', searching ? 'No thread has all of these words.' : allGone > 0 ? 'No threads left.' : 'No threads yet.'));
    const same = elements.length === this.host.childNodes.length && elements.every((element, i) => element === this.host.childNodes[i]);
    if (!same) this.host.replaceChildren(...elements);
    const keys = new Set(this.shown.map((thread) => thread.key));
    for (const key of this.rows.keys()) if (!keys.has(key)) this.rows.delete(key);
  }

  private row(thread: ThreadInfo, searching: boolean, atCursor: boolean, where: string): HTMLElement {
    let row = this.rows.get(thread.key);
    if (!row || row.deleted !== (thread.deleted ?? false)) {
      const [name, draft, about, when] = [el('span', 'name'), el('span', 'draft'), el('span'), el('span', 'when')];
      row = { name, draft, about, when, deleted: thread.deleted ?? false, element: el('div', 'row', el('i', 'state'), name, when, el('span', 'about', draft, about)) };
      if (isNewThread(thread)) when.replaceWith(discardButton());
      if (thread.deleted) when.after(restoreButton());
      row.element.dataset.key = thread.key;
      row.element.setAttribute('role', 'option');
      this.rows.set(thread.key, row);
    }
    const open = thread.key === this.openKey;
    const fresh = isNewThread(thread) ? thread : undefined;
    // In the open one you see it in the box. A new one has nothing else to say, until you sent it.
    const draft = this.source.hasDraft(thread.key) && (!open || (fresh !== undefined && !fresh.progress));
    const about = [fresh?.progress ?? (thread.deleted ? searching && 'Deleted' : describeState(thread)), where].filter(Boolean).join(' · ');
    setText(row.name, thread.name);
    setText(row.draft, draft ? 'Draft' : '');
    setText(row.about, draft && about ? ` · ${about}` : about);
    setText(row.when, ago(thread.deleted ? goneSince(thread) : isStopped(thread) ? thread.since ?? thread.lastActivity : thread.lastActivity));
    const className = ['row', fresh && 'new', fresh?.onItsWay && 'on-its-way', thread.putOff ? 'put-off' : thread.state === 'open' ? 'open-ends' : thread.state, thread.meanwhile && 'meanwhile', open && 'open', atCursor && 'cursor', thread.deleted && 'deleted'].filter(Boolean).join(' ');
    if (row.element.className !== className) row.element.className = className;
    row.element.setAttribute('aria-selected', String(open));
    return row.element;
  }

  /** Put the deleted threads in view, as they start below what you see. */
  showSection(): void {
    this.host.scrollTop += this.section.nextElementSibling ? this.section.nextElementSibling.getBoundingClientRect().top - this.section.offsetHeight - this.host.getBoundingClientRect().top : 0;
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
