/** The TeleCoder web app: puts the list, the open thread and the keys together. */

import type { ShortcutsMessage, ThreadInfo } from '../protocol.js';
import { DEFAULT_KEYS, on, run, type ActionName } from './actions.js';
import { byId, setText } from './dom.js';
import { bind, isTyping, namesOf } from './keys.js';
import { Overlay } from './overlay.js';
import { Store, TOKEN_KEY } from './store.js';
import { ThreadList } from './thread-list.js';
import { ThreadView } from './thread-view.js';

const OPEN_THREAD = 'telecoder:open';
const SIDEBAR = 'telecoder:sidebar';
const TIMES_MS = 30_000;

const search = byId<HTMLInputElement>('search');
const telegram = byId<HTMLAnchorElement>('telegram');

let bindings = bind(DEFAULT_KEYS, []);
let shortcuts: ShortcutsMessage | undefined;
let previousKey: string | undefined;

const store = new Store({
  threads: () => {
    list.render();
    renderAround();
    if (!list.openKey) openFirst();
  },
  items: (key) => view.update(key),
  shortcuts: (message) => {
    shortcuts = message;
    bindings = bind(DEFAULT_KEYS, message.shortcuts);
    const problem = message.error ?? bindings.problems[0];
    notice('shortcuts-problem', problem && `Shortcuts file: ${problem}`);
  },
  connection: (state) => notice('offline', state === 'up' ? undefined
    : state === 'locked' ? 'This browser has no key to the app, or an old one. Open the link that "telecoder web" printed.'
    : 'Not connected. Is the SSH tunnel up, and "telecoder web" running?'),
  bots: ({ silent }) => notice('silent', silent.length === 0 ? undefined
    : `No live status from ${silent.length === 1 ? `@${silent[0]}` : `${silent.length} bots`}: they run an older build. /botrebuild updates them.`),
});
const list = new ThreadList(byId('list'), () => store.threads.values(), open);
const view = new ThreadView(byId('pane'), {
  conversation: (key) => store.conversation(key),
  older: (key, limit) => store.older(key, limit),
});
const overlay = new Overlay(() => {});

function notice(id: string, text: string | undefined): void {
  const element = byId(id);
  setText(element, text ?? '');
  element.hidden = !text;
}

function open(key: string): void {
  if (key !== list.openKey) {
    performance.mark('switch');
    previousKey = list.openKey;
    list.openKey = key;
    view.show(key);
    list.render();
    renderAround();
    localStorage.setItem(OPEN_THREAD, key);
    void store.open(key);
    // Until the browser has drawn it: a frame's callback runs ahead of drawing, a task after it comes behind.
    requestAnimationFrame(() => setTimeout(() => performance.measure('switch', 'switch')));
  }
  byId('list').querySelector('.open')?.scrollIntoView({ block: 'nearest' });
}

/** The thread that was open the last time, or else the top one. */
function openFirst(): void {
  const last = localStorage.getItem(OPEN_THREAD);
  const key = last && store.threads.has(last) ? last : list.shown[0]?.key;
  if (key) open(key);
}

/** Everything that says something about the open thread or the list as a whole. */
function renderAround(): void {
  const thread = list.openKey ? store.threads.get(list.openKey) : undefined;
  setText(byId('title'), thread?.name ?? '');
  setText(byId('where'), thread ? [thread.projectPath, thread.bot, thread.deleted ? 'deleted in Telegram' : ''].filter(Boolean).join(' · ') : '');
  const state = byId('state');
  setText(state, !thread || thread.state === 'idle' ? '' : thread.state === 'waiting' ? `waits on you: ${thread.detail ?? 'an answer'}` : thread.detail ?? 'working');
  state.className = thread?.state ?? '';
  telegram.hidden = !thread?.link;
  if (thread?.link) telegram.href = thread.link;

  const waiting = [...store.threads.values()].filter((other) => other.state === 'waiting').length;
  const title = `${waiting > 0 ? `(${waiting}) ` : ''}${thread ? `${thread.name} · ` : ''}TeleCoder`;
  if (document.title !== title) document.title = title;
  setText(byId('bot'), list.bots().find((bot) => bot.id === list.botId)?.name ?? 'All bots');
}

function showBot(id: string | undefined): void {
  list.botId = id;
  list.render();
  renderAround();
}

function stepBot(by: 1 | -1): void {
  const ids = [undefined, ...list.bots().map((bot) => bot.id)];
  showBot(ids[(ids.indexOf(list.botId) + by + ids.length) % ids.length]);
}

function step(by: 1 | -1, only?: (thread: ThreadInfo) => boolean): void {
  const key = list.neighbour(by, only);
  if (key) open(key);
}

function endSearch(): void {
  search.value = '';
  list.query = '';
  search.blur();
  list.render();
}

on('next_thread', () => step(1));
on('previous_thread', () => step(-1));
on('next_waiting', () => step(1, (thread) => thread.state === 'waiting'));
on('last_thread', () => { if (previousKey && store.threads.has(previousKey)) open(previousKey); });
on('next_bot', () => stepBot(1));
on('previous_bot', () => stepBot(-1));
on('all_bots', () => showBot(undefined));
for (let i = 1; i <= 9; i++) {
  on(`thread_${i}` as ActionName, () => {
    const thread = list.shown[i - 1];
    if (thread) open(thread.key);
  });
}
on('search', () => {
  document.body.classList.remove('no-sidebar');
  search.focus();
  search.select();
});
on('command_palette', () => overlay.palette(bindings));
on('show_shortcuts', () => overlay.shortcuts(bindings, shortcuts));
on('scroll_down', () => view.scroll('line', 1));
on('scroll_up', () => view.scroll('line', -1));
on('page_down', () => view.scroll('page', 1));
on('page_up', () => view.scroll('page', -1));
on('scroll_top', () => void view.toStart());
on('scroll_bottom', () => view.toEnd());
on('next_prompt', () => void view.toPrompt(1));
on('previous_prompt', () => void view.toPrompt(-1));
on('toggle_tools', () => view.toggleTools());
on('toggle_deleted', () => {
  list.showDeleted = !list.showDeleted;
  list.render();
});
on('toggle_sidebar', () => {
  const hidden = document.body.classList.toggle('no-sidebar');
  localStorage.setItem(SIDEBAR, hidden ? 'hidden' : '');
});
on('open_in_telegram', () => { if (!telegram.hidden) telegram.click(); });

search.addEventListener('input', () => {
  list.query = search.value;
  list.cursor = 0;
  list.render();
  byId('list').scrollTop = 0;
});

function searchKey(event: KeyboardEvent): boolean {
  if (event.key === 'Escape') endSearch();
  else if (event.key === 'ArrowDown') list.moveCursor(1);
  else if (event.key === 'ArrowUp') list.moveCursor(-1);
  else if (event.key === 'Enter') {
    const thread = list.shown[list.cursor];
    endSearch();
    if (thread) open(thread.key);
  } else return false;
  return true;
}

// Ahead of everything else in the page, so a key does one thing.
window.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  const inField = event.target instanceof HTMLInputElement;
  const plain = !event.ctrlKey && !event.altKey && !event.metaKey;
  if (overlay.isOpen ? overlay.key(event) : inField && plain && searchKey(event)) {
    event.preventDefault();
    return;
  }
  if (overlay.isOpen) return;
  if (inField && isTyping(event, event.getModifierState('AltGraph'))) return;
  for (const name of namesOf(event)) {
    const command = bindings.commands.get(name);
    if (!command) continue;
    event.preventDefault();
    run(command as ActionName);
    return;
  }
}, { capture: true });

document.addEventListener('click', (event) => {
  const action = (event.target as Element).closest<HTMLElement>('[data-action]')?.dataset.action;
  if (action) run(action as ActionName);
});

setInterval(() => list.render(), TIMES_MS);
document.body.classList.toggle('no-sidebar', localStorage.getItem(SIDEBAR) === 'hidden');
// The link with the key was opened here, or in another tab: start again with it.
window.addEventListener('hashchange', () => { if (location.hash.length > 1) location.reload(); });
window.addEventListener('storage', (event) => { if (event.key === TOKEN_KEY) location.reload(); });

await Promise.all([store.restore(), store.unlock()]);
store.connect();
