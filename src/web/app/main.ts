/** The TeleCoder web app: puts the list, the open thread and the keys together. */

import type { ShortcutsMessage } from '../protocol.js';
import { DEFAULT_KEYS, on, run, type ActionName } from './actions.js';
import { byId, setText } from './dom.js';
import { Composer } from './composer.js';
import { bind, isForBox, isTyping, namesOf, showKeys } from './keys.js';
import { Overlay } from './overlay.js';
import { Store, TOKEN_KEY } from './store.js';
import { Questions } from './questions.js';
import { StatusBar, statusLine } from './status-bar.js';
import { ProjectRail } from './project-rail.js';
import { moveProject, projectsOf, type Project } from './projects.js';
import { describeState, wantYou } from './search.js';
import { ThreadList } from './thread-list.js';
import { ThreadView } from './thread-view.js';

const OPEN_THREAD = 'telecoder:open';
const SIDEBAR = 'telecoder:sidebar';
const PROJECT = 'telecoder:project';
const PROJECT_ORDER = 'telecoder:project-order';
/** The thread last open in each project. */
const LAST_THREADS = 'telecoder:last-threads';
const TIMES_MS = 30_000;
/** A server that starts again on a new build is back within this. */
const BACK_WITHIN_MS = 5000;
/** After a rebuild the page loads anew, once you haven't typed for this long. */
const QUIET_MS = 3000;

const search = byId<HTMLInputElement>('search');
const box = byId<HTMLTextAreaElement>('message');
const telegram = byId<HTMLAnchorElement>('telegram');

let offline: ReturnType<typeof setTimeout> | undefined;
let typedAt = 0;
let bindings = bind(DEFAULT_KEYS, []);
let shortcuts: ShortcutsMessage | undefined;
let previousKey: string | undefined;
let projects: Project[] = [];
let projectOrder = readSetting<string[]>(PROJECT_ORDER, []);
const lastThreads = readSetting<Record<string, string>>(LAST_THREADS, {});

function readSetting<T>(name: string, otherwise: T): T {
  try {
    return JSON.parse(localStorage.getItem(name) ?? '') as T;
  } catch {
    return otherwise;
  }
}

const store = new Store({
  threads: () => {
    list.render();
    renderAround();
    if (!list.openKey) openFirst();
  },
  items: (key) => {
    view.update(key);
    renderStatus();
  },
  pending: (key) => view.updateTail(key),
  shortcuts: (message) => {
    shortcuts = message;
    bindings = bind(DEFAULT_KEYS, message.shortcuts);
    questions.redraw();
    renderAround();
    const problem = message.error ?? bindings.problems[0];
    notice('shortcuts-problem', problem && `Shortcuts file: ${problem}`);
  },
  connection: (state) => {
    // It tries again every few seconds, and says so each time.
    if (state === 'down' && offline) return;
    clearTimeout(offline);
    offline = undefined;
    if (state === 'up') notice('offline', undefined);
    else if (state === 'locked') notice('offline', 'This browser has no key to the app, or an old one. Open the link that "telecoder web" printed.');
    else offline = setTimeout(() => notice('offline', 'Not connected. Is the SSH tunnel up, and "telecoder web" running?'), BACK_WITHIN_MS);
  },
  rebuilt: reloadWhenQuiet,
  bots: ({ silent }) => notice('silent', silent.length === 0 ? undefined
    : `No live status from ${silent.length === 1 ? `@${silent[0]}` : `${silent.length} bots`}: they run an older build. /botrebuild updates them.`),
});
const list = new ThreadList(byId('list'), () => store.threads.values(), open);
const view = new ThreadView(byId('pane'), {
  conversation: (key) => store.conversation(key),
  older: (key, limit) => store.older(key, limit),
  pending: (key) => store.pending.of(key),
  isWorking: (key) => store.threads.get(key)?.state === 'working',
}, byId('to-end'));
const composer = new Composer(box, byId<HTMLButtonElement>('send'), (key, text) => {
  store.send(key, text);
  // You want to see it, wherever you were reading.
  view.toEnd();
});
const questions = new Questions(byId('questions'), (key, question, data) => store.tap(key, question, data), (n) => {
  const keys = [...bindings.commands].find(([, command]) => command === `answer_${n}`)?.[0];
  return keys && showKeys(keys);
});
const statusBar = new StatusBar(byId('status'));
const rail = new ProjectRail(byId('projects'), showProject);
const overlay = new Overlay(() => composer.focus());

function notice(id: string, text: string | undefined): void {
  const element = byId(id);
  setText(element, text ?? '');
  element.hidden = !text;
}

/** The page is of an older build than the server. What you typed stays; a message that isn't sent yet wouldn't. */
function reloadWhenQuiet(): void {
  const waiting = setInterval(() => {
    if (store.pending.sending || overlay.isOpen || Date.now() - typedAt < QUIET_MS) return;
    clearInterval(waiting);
    location.reload();
  }, 500);
}

function renderStatus(): void {
  const key = list.openKey;
  statusBar.show(statusLine(key ? store.threads.get(key) : undefined, key ? store.conversation(key)?.usage : undefined));
}

function open(key: string): void {
  if (key !== list.openKey) {
    performance.mark('switch');
    previousKey = list.openKey;
    list.openKey = key;
    view.show(key);
    const path = store.threads.get(key)?.projectPath;
    // With all projects in the list, it stays that way.
    if (path && list.project) list.project = path;
    list.render();
    renderAround();
    localStorage.setItem(OPEN_THREAD, key);
    if (path) {
      lastThreads[path] = key;
      localStorage.setItem(LAST_THREADS, JSON.stringify(lastThreads));
    }
    rememberProject();
    void store.open(key);
    // Until the browser has drawn it: a frame's callback runs ahead of drawing, a task after it comes behind.
    requestAnimationFrame(() => setTimeout(() => performance.measure('switch', 'switch')));
  }
  composer.focus();
  byId('list').querySelector('.open')?.scrollIntoView({ block: 'nearest' });
  rail.showChosen();
}

/** The thread that was open the last time, or else the top one. */
function openFirst(): void {
  const last = localStorage.getItem(OPEN_THREAD);
  const thread = store.threads.get(last ?? '') ?? list.shown[0];
  if (!thread) return;
  // The first time there is no choice yet: start in a project.
  list.project = localStorage.getItem(PROJECT) === '' ? undefined : thread.projectPath;
  open(thread.key);
}

/** Everything that says something about the open thread or the list as a whole. */
function renderAround(): void {
  const thread = list.openKey ? store.threads.get(list.openKey) : undefined;
  setText(byId('title'), thread?.name ?? '');
  if (thread) {
    composer.show(thread.key, thread.deleted ? 'This thread was deleted in Telegram' : undefined);
    view.updateTail(thread.key);
  }
  questions.show(thread);
  renderStatus();
  projects = projectsOf(list.listed(), projectOrder);
  rail.render(projects, list.project);
  const project = projects.find((other) => other.path === list.project);
  setText(byId('project'), project?.name ?? 'All projects');
  setText(byId('project-path'), project?.path ?? '');

  setText(byId('where'), thread ? [thread.projectPath, thread.bot, thread.deleted ? 'deleted in Telegram' : ''].filter(Boolean).join(' · ') : '');
  const state = byId('state');
  setText(state, thread ? describeState(thread) : '');
  state.className = thread?.state ?? '';
  telegram.hidden = !thread?.link;
  if (thread?.link) telegram.href = thread.link;

  const waiting = [...store.threads.values()].filter((other) => other.state === 'waiting').length;
  const title = `${waiting > 0 ? `(${waiting}) ` : ''}${thread ? `${thread.name} · ` : ''}TeleCoder`;
  if (document.title !== title) document.title = title;
}

function rememberProject(): void {
  localStorage.setItem(PROJECT, list.project ?? '');
}

/** Go to a project, to the thread that was open there the last time, or to the threads of them all. */
function showProject(path: string | undefined): void {
  list.project = path;
  list.query = search.value = '';
  list.render();
  if (path && store.threads.get(list.openKey ?? '')?.projectPath !== path) {
    const last = list.shown.find((thread) => thread.key === lastThreads[path]) ?? list.shown[0];
    if (last) open(last.key);
  }
  renderAround();
  rememberProject();
  rail.showChosen();
}

function stepProject(by: 1 | -1): void {
  const at = projects.findIndex((project) => project.path === list.project);
  const next = projects[at === -1 ? (by === 1 ? 0 : projects.length - 1) : (at + by + projects.length) % projects.length];
  if (next) showProject(next.path);
}

function shiftProject(by: 1 | -1): void {
  if (!list.project) return;
  projectOrder = moveProject(projects, list.project, by);
  localStorage.setItem(PROJECT_ORDER, JSON.stringify(projectOrder));
  renderAround();
  rail.showChosen();
}

function step(by: 1 | -1): void {
  const key = list.neighbour(by);
  if (key) open(key);
}

function nextWaiting(): void {
  const threads = wantYou(store.threads.values());
  const next = threads[(threads.findIndex((thread) => thread.key === list.openKey) + 1) % threads.length];
  if (next) open(next.key);
}

function endSearch(): void {
  search.value = '';
  list.query = '';
  search.blur();
  list.render();
  composer.focus();
}

on('next_thread', () => step(1));
on('previous_thread', () => step(-1));
on('next_waiting', nextWaiting);
on('last_thread', () => { if (previousKey && store.threads.has(previousKey)) open(previousKey); });
on('next_project', () => stepProject(1));
on('previous_project', () => stepProject(-1));
on('all_projects', () => showProject(undefined));
on('move_project_up', () => shiftProject(-1));
on('move_project_down', () => shiftProject(1));
for (let i = 1; i <= 9; i++) {
  on(`thread_${i}` as ActionName, () => {
    const thread = list.shown[i - 1];
    if (thread) open(thread.key);
  });
  on(`answer_${i}` as ActionName, () => questions.press(i));
  on(`project_${i}` as ActionName, () => {
    const project = projects[i - 1];
    if (project) showProject(project.path);
  });
}
on('search', () => {
  document.body.classList.remove('no-sidebar');
  search.focus();
  search.select();
});
on('command_palette', () => overlay.palette(bindings));
on('show_shortcuts', () => overlay.shortcuts(bindings, shortcuts));
on('send_message', () => composer.submit());
on('new_line', () => { if (document.activeElement === box) composer.newLine(); });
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
  renderAround();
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
  typedAt = Date.now();
  if (event.isComposing) return;
  const inField = event.target instanceof HTMLInputElement;
  const inBox = event.target === box;
  const plain = !event.ctrlKey && !event.altKey && !event.metaKey;
  if (overlay.isOpen ? overlay.key(event) : inField && plain && searchKey(event)) {
    event.preventDefault();
    return;
  }
  if (overlay.isOpen) return;
  const altGraph = event.getModifierState('AltGraph');
  if (inField && isTyping(event, altGraph)) return;
  if (inBox && isForBox(event, composer.isEmpty, altGraph)) return;
  if (!inField && !inBox) {
    // Enter and the like on a button is for the button.
    if (plain && /^(Enter| |Tab)$/.test(event.key) && event.target !== document.body) return;
    // Typing goes in the box wherever you clicked last, and so does what you paste.
    const paste = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'v';
    if (paste || (isTyping(event, altGraph) && [...event.key].length === 1)) {
      composer.focus();
      return;
    }
  }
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
  const pending = (event.target as Element).closest<HTMLElement>('[data-pending]')?.dataset;
  if (pending?.id) actOnPending(pending.pending!, pending.id);
  // Back to typing, unless you clicked to select something, or in a field.
  if (document.getSelection()?.isCollapsed !== false) composer.focus();
});
// The browser puts the focus back where it was, which can be nowhere.
window.addEventListener('focus', () => composer.focus());

function actOnPending(action: string, id: string): void {
  if (action === 'again') {
    store.sendAgain(id);
    return;
  }
  const message = store.pending.drop(id);
  if (!message) return;
  if (action === 'edit') composer.giveBack(message.text);
  view.updateTail(message.key);
}

setInterval(() => list.render(), TIMES_MS);
document.body.classList.toggle('no-sidebar', localStorage.getItem(SIDEBAR) === 'hidden');
// The link with the key was opened here, or in another tab: start again with it.
window.addEventListener('hashchange', () => { if (location.hash.length > 1) location.reload(); });
window.addEventListener('storage', (event) => { if (event.key === TOKEN_KEY) location.reload(); });

await Promise.all([store.restore(), store.unlock()]);
store.connect();
