/** The TeleCoder web app: puts the list, the open thread and the keys together. */

import type { ShortcutsMessage } from '../protocol.js';
import { devicesPanel, setLoginPanel, signInPanel } from './access.js';
import { ACTIONS, DEFAULT_KEYS, on, run, type ActionName } from './actions.js';
import { setUpAutoscroll } from './autoscroll.js';
import { byId, setText } from './dom.js';
import { Composer } from './composer.js';
import { Drafts, DRAFTS } from './drafts.js';
import { bind, isForBox, isTyping, namesOf, showKeys } from './keys.js';
import { describeNew, newThreadIn, projectOfNew, threadLike, type NewThread } from './new-thread.js';
import { Overlay } from './overlay.js';
import { Store, TOKEN_KEY } from './store.js';
import { Questions } from './questions.js';
import { SlashCommands } from './slash-commands.js';
import { StatusBar, statusLine } from './status-bar.js';
import { ProjectRail } from './project-rail.js';
import { projectsOf, type Project } from './projects.js';
import { describeState, isStopped, isWorking, wantYou } from './search.js';
import { ThreadList } from './thread-list.js';
import { ThreadView } from './thread-view.js';

const OPEN_THREAD = 'telecoder:open';
const SIDEBAR = 'telecoder:sidebar';
/** The thread last open in each project. */
const LAST_THREADS = 'telecoder:last-threads';
const TIMES_MS = 30_000;
const PROBLEM_MS = 15_000;
/** A server that starts again on a new build is back within this. */
const BACK_WITHIN_MS = 5000;
/** After a rebuild the page loads anew, once you haven't typed for this long. */
const QUIET_MS = 3000;

const search = byId<HTMLInputElement>('search');
const box = byId<HTMLTextAreaElement>('message');
const telegram = byId<HTMLAnchorElement>('telegram');
const useSuggestion = byId<HTMLButtonElement>('use-suggestion');

let offline: ReturnType<typeof setTimeout> | undefined;
let typedAt = 0;
let bindings = bind(DEFAULT_KEYS, []);
let shortcuts: ShortcutsMessage | undefined;
let previousKey: string | undefined;
let projects: Project[] = [];
/** The thread last open in each project that isn't a new one. */
const startedThreads = new Map<string, string>();
/** The thread you sent /threaddelete in, and where to go once it's gone. Asking whether you're sure puts it on top of the list, so this is from before. */
let deleting: { key: string; nearby: string[] } | undefined;
const lastThreads = readSetting<Record<string, string>>(LAST_THREADS, {});

function readSetting<T>(name: string, otherwise: T): T {
  try {
    return JSON.parse(localStorage.getItem(name) ?? '') as T;
  } catch {
    return otherwise;
  }
}

function keysFor(name: ActionName): string | undefined {
  const keys = [...bindings.commands].find(([, command]) => command === name)?.[0];
  return keys && showKeys(keys);
}

/** What the buttons beside the thread do, and the keys for it. */
function nameJumps(): void {
  for (const button of document.querySelectorAll<HTMLElement>('#jumps button')) {
    const name = button.dataset.action as ActionName;
    const keys = keysFor(name);
    button.title = keys ? `${ACTIONS[name].title} (${keys})` : ACTIONS[name].title;
  }
}

/** Put the key for it on the button that takes the suggested prompt. */
function nameUse(): void {
  const keys = keysFor('use_suggestion');
  useSuggestion.title = ACTIONS.use_suggestion.title;
  const shown = useSuggestion.querySelector('kbd')!;
  setText(shown, keys ?? '');
  shown.hidden = !keys;
}
nameJumps();
nameUse();

const store = new Store({
  threads: () => {
    list.render();
    renderAround();
    leaveDeleted();
    if (!list.openKey) openFirst();
  },
  items: (key) => {
    view.update(key);
    renderStatus();
  },
  pending: (key) => {
    view.updateTail(key);
    if (projectOfNew(key) !== undefined) list.render();
  },
  shortcuts: (message) => {
    shortcuts = message;
    bindings = bind(DEFAULT_KEYS, message.shortcuts);
    questions.redraw();
    nameJumps();
    nameUse();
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
    else if (state === 'signed-out') void showSignIn();
    else if (state === 'locked') notice('offline', 'This browser has no key to the app, or an old one. Open the link that "telecoder web" printed.');
    else offline = setTimeout(() => notice('offline', 'Not connected. Is the SSH tunnel up, and "telecoder web" running?'), BACK_WITHIN_MS);
  },
  started: (from, key) => {
    composer.move(from, key);
    if (previousKey === from) previousKey = key;
    for (const [path, last] of Object.entries(lastThreads)) if (last === from) rememberLast(path, key);
    // The server's list may not have it yet.
    if (list.openKey === from) open(key);
    else list.render();
  },
  rebuilt: reloadWhenQuiet,
  bots: ({ silent }) => notice('silent', silent.length === 0 ? undefined
    : `No live status from ${silent.length === 1 ? `@${silent[0]}` : `${silent.length} bots`}: they run an older build. /botrebuild updates them.`),
});
const drafts = new Drafts();
const list = new ThreadList(byId('list'), {
  threads: () => store.threads.values(), newThreads, hasDraft: (key) => drafts.has(key),
}, open, discard, (key) => void restoreThread(key));
const view = new ThreadView(byId('pane'), {
  conversation: (key) => store.conversation(key),
  older: (key, limit) => store.older(key, limit),
  pending: (key) => store.pending.of(key),
  isWorking: (key) => isWorking(store.threads.get(key)),
  toActOn: (key) => {
    const { quote, state } = store.threads.get(key) ?? {};
    return quote ? { quote, asks: state === 'asks' } : undefined;
  },
  press: (key, message, data) => store.tap(key, message, data),
}, { start: byId('to-start'), previous: byId('to-previous'), next: byId('to-next'), end: byId('to-end'), position: byId('position') });
const composer = new Composer(box, byId<HTMLButtonElement>('send'), useSuggestion, drafts, (key, text) => {
  if (projectOfNew(key) === undefined) {
    deleting = /^\/threaddelete\b/i.test(text.trim()) ? { key, nearby: list.nearby() } : undefined;
    store.send(key, text);
  } else {
    const like = threadLike(store.threads.values(), key);
    if (like) store.start(key, like.key, text);
    else composer.giveBack(text);
  }
  // You want to see it, wherever you were reading.
  view.toEnd();
}, () => {
  slashCommands.update();
  // It goes by what you type.
  if (projectOfNew(list.openKey) !== undefined) list.render();
});
const slashCommands = new SlashCommands(byId('slash-commands'), box, () => {
  const key = list.openKey ?? '';
  const thread = store.threads.get(key) ?? threadLike(store.threads.values(), key);
  return thread && { place: `${thread.botId} ${thread.projectPath}`, get: () => store.commands(thread.key) };
});
const questions = new Questions(byId('questions'), (key, question, data) => store.tap(key, question, data), (n) => keysFor(`answer_${n}` as ActionName));
const statusBar = new StatusBar(byId('status'));
const rail = new ProjectRail(byId('projects'), showProject);
const overlay = new Overlay(() => composer.focus());

/** This browser isn't let in, or not any more: what it kept of the threads goes first, off the screen too. */
async function showSignIn(): Promise<void> {
  if (overlay.isOpen && document.querySelector('.panel.access:not(.devices)')) return;
  if (await store.forget()) location.reload();
  else overlay.panel(signInPanel(() => location.reload()), { stays: true });
}

/** The code of a set-login link the page was opened with, taken out of the address bar. */
function takeSetLogin(): string | undefined {
  const code = /^#set-login=([\w-]+)$/.exec(location.hash)?.[1];
  if (code) history.replaceState(null, '', location.pathname + location.search);
  return code;
}

function showDevices(): void {
  overlay.panel(devicesPanel({
    list: () => store.devices(),
    remove: (id) => store.removeDevice(id),
    signOut: () => void store.signOut().then(async () => {
      composer.forget();
      await store.forget();
      location.reload();
    }).catch(() => notice('problem', 'Not signed out: no connection')),
  }));
}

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

/** The project of a thread, also of one that is new. */
const projectOf = (key: string | undefined) => projectOfNew(key) ?? store.threads.get(key ?? '')?.projectPath;

/** Whether a new thread has something in it. One without goes when you leave it. */
const hasContent = (key: string) => drafts.has(key) || store.pending.of(key).length > 0;

const isThere = (key: string) => store.threads.has(key) || (projectOfNew(key) !== undefined && hasContent(key));

/** The threads you are about to start, the one you made last on top. */
function newThreads(): NewThread[] {
  const keys = new Set([...drafts.keys(), ...store.pending.keys(), list.openKey ?? ''].filter((key) => projectOfNew(key) !== undefined));
  return [...keys].map((key) => describeNew(key, store.threads.values(), drafts.get(key), store.pending.of(key)))
    .sort((a, b) => b.lastActivity - a.lastActivity);
}

function rememberLast(path: string, key: string): void {
  lastThreads[path] = key;
  localStorage.setItem(LAST_THREADS, JSON.stringify(lastThreads));
}

function open(key: string): void {
  if (key !== list.openKey) {
    performance.mark('switch');
    const left = list.openKey;
    if (left && isThere(left)) previousKey = left;
    const leftNew = projectOfNew(left);
    if (left && leftNew !== undefined && hasContent(left)) rememberLast(leftNew, left);
    list.openKey = key;
    view.show(key);
    const fresh = projectOfNew(key);
    const path = projectOf(key);
    if (path) list.project = path;
    list.render();
    renderAround();
    localStorage.setItem(OPEN_THREAD, key);
    if (path && fresh === undefined) {
      rememberLast(path, key);
      startedThreads.set(path, key);
    }
    if (fresh === undefined) void store.open(key);
    else store.leave();
    // Until the browser has drawn it: a frame's callback runs ahead of drawing, a task after it comes behind.
    requestAnimationFrame(() => setTimeout(() => performance.measure('switch', 'switch')));
  }
  composer.focus();
  byId('list').querySelector('.open')?.scrollIntoView({ block: 'nearest' });
  rail.showChosen();
}

/** The thread that was open the last time, or else the top one. */
function openFirst(): void {
  const last = localStorage.getItem(OPEN_THREAD) ?? '';
  const key = store.threads.has(last) || threadLike(store.threads.values(), last) ? last : list.shown[0]?.key;
  if (key) open(key);
}

/** Everything that says something about the open thread or the list as a whole. */
function renderAround(): void {
  const thread = list.openKey ? store.threads.get(list.openKey) : undefined;
  const newIn = projectOfNew(list.openKey);
  const like = newIn === undefined ? undefined : threadLike(store.threads.values(), list.openKey!);
  setText(byId('title'), thread?.name ?? (newIn === undefined ? '' : 'New thread'));
  if (thread) {
    composer.show(thread.key, { closed: thread.deleted ? 'This thread was deleted' : undefined, suggestion: thread.details?.suggestion });
    view.updateTail(thread.key);
  } else if (newIn !== undefined) {
    composer.show(list.openKey!, { closed: like ? undefined : 'No thread is left in this project' });
  }
  questions.show(thread);
  renderStatus();
  projects = projectsOf(list.listed());
  rail.render(projects, list.project, store.icons);
  const project = projects.find((other) => other.path === list.project);
  setText(byId('project'), project?.name ?? '');
  setText(byId('project-path'), project?.path ?? '');

  setText(byId('where'), thread ? [thread.projectPath, thread.bot, thread.deleted ? 'deleted' : thread.onlyHere ? 'not in Telegram' : ''].filter(Boolean).join(' · ')
    : [newIn, like?.bot].filter(Boolean).join(' · '));
  const state = byId('state');
  setText(state, thread ? describeState(thread) : '');
  state.className = (thread?.putOff ? '' : thread?.state) ?? '';
  const putOff = byId('put-off');
  putOff.hidden = thread?.state !== 'waiting' && thread?.state !== 'asks';
  setText(putOff, thread?.putOff ? 'Bring back' : 'Not now');
  byId('restore').hidden = !thread?.deleted;
  telegram.hidden = !thread?.link && !(thread?.onlyHere && !thread.deleted);
  if (thread?.link) telegram.href = thread.link;
  // It is put there first.
  else telegram.removeAttribute('href');

  const waiting = [...store.threads.values()].filter(isStopped).length;
  const title = `${waiting > 0 ? `(${waiting}) ` : ''}${thread ? `${thread.name} · ` : ''}TeleCoder`;
  if (document.title !== title) document.title = title;
}

/** Start on a new thread, in the project that is chosen or else the one of the open thread. */
function newThread(): void {
  const key = list.openKey;
  const path = list.project ?? projectOf(key);
  if (!path) return;
  // One with nothing in it is as good as another.
  if (key && projectOfNew(key) === path && !hasContent(key)) composer.focus();
  else open(newThreadIn(path, store.threads.values(), key));
}

/** Go from a new thread back to the one you were in. What you typed stays, as a draft. */
function leaveNew(): void {
  const path = projectOfNew(list.openKey);
  if (path === undefined) return;
  const before = store.threads.get(startedThreads.get(path) ?? '');
  const next = before && !before.deleted ? before : list.shown.find((thread) => store.threads.has(thread.key));
  if (next) open(next.key);
}

/** Go on to the next thread once the open one is deleted, if you did that here. */
function leaveDeleted(): void {
  if (!deleting || (store.threads.has(deleting.key) && !store.threads.get(deleting.key)!.deleted)) return;
  const { key, nearby } = deleting;
  deleting = undefined;
  if (list.openKey !== key) return;
  const next = nearby.find((other) => isThere(other) && !store.threads.get(other)?.deleted);
  if (next) open(next);
}

/** Drop a new thread, with what you typed in it. */
function discard(key: string): void {
  const messages = store.pending.of(key);
  if (messages.some(({ state }) => state !== 'failed')) return;
  for (const { id } of messages) store.pending.drop(id);
  drafts.set(key, '');
  drafts.save();
  if (key === list.openKey) {
    composer.refresh();
    leaveNew();
  }
  list.render();
}

let placing = false;
let restoring = false;

/** Put the open thread in Telegram, and go there. */
async function putInTelegram(): Promise<void> {
  const key = list.openKey;
  if (!key || placing) return;
  placing = true;
  notice('problem', undefined);
  telegram.classList.add('busy');
  try {
    const link = await store.putInTelegram(key);
    if (list.openKey === key) window.open(link, '_blank', 'noopener,noreferrer');
  } catch (err) {
    notice('problem', `Not in Telegram: ${err instanceof Error ? err.message : 'no connection'}`);
    setTimeout(() => notice('problem', undefined), PROBLEM_MS);
  } finally {
    placing = false;
    telegram.classList.remove('busy');
  }
}

/** Bring a deleted thread back, and go to it. */
async function restoreThread(key: string): Promise<void> {
  if (restoring || !store.threads.get(key)?.deleted) return;
  restoring = true;
  const from = list.openKey;
  const button = byId('restore');
  notice('problem', undefined);
  button.classList.add('busy');
  try {
    await store.restoreThread(key);
    // Unless you went on to something else meanwhile.
    if (list.openKey === from) open(key);
  } catch (err) {
    notice('problem', `Not restored: ${err instanceof Error && err.message ? err.message : 'no connection'}`);
    setTimeout(() => notice('problem', undefined), PROBLEM_MS);
  } finally {
    restoring = false;
    button.classList.remove('busy');
  }
}

/** Go to a project, to the thread that was open there the last time. */
function showProject(path: string): void {
  list.project = path;
  list.query = search.value = '';
  list.render();
  if (projectOf(list.openKey) !== path) {
    const last = list.shown.find((thread) => thread.key === lastThreads[path]) ?? list.shown[0];
    if (last) open(last.key);
  }
  renderAround();
  rail.showChosen();
}

function stepProject(by: 1 | -1): void {
  const at = projects.findIndex((project) => project.path === list.project);
  const next = projects[at === -1 ? (by === 1 ? 0 : projects.length - 1) : (at + by + projects.length) % projects.length];
  if (next) showProject(next.path);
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

/** Stop counting what the open thread asks as something to do, or count it again. */
async function putOff(): Promise<void> {
  const thread = list.openKey ? store.threads.get(list.openKey) : undefined;
  if (thread?.state !== 'waiting' && thread?.state !== 'asks') return;
  try {
    await store.putOff(thread.key, !thread.putOff);
  } catch (err) {
    notice('problem', `That didn't work: ${err instanceof Error && err.message ? err.message : 'no connection'}`);
    setTimeout(() => notice('problem', undefined), PROBLEM_MS);
  }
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
on('put_off', () => void putOff());
on('new_thread', newThread);
on('leave_new_thread', leaveNew);
on('last_thread', () => { if (previousKey && isThere(previousKey)) open(previousKey); });
on('next_project', () => stepProject(1));
on('previous_project', () => stepProject(-1));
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
on('use_suggestion', () => composer.useSuggestion());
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
  if (list.showDeleted) list.showSection();
});
on('restore_thread', () => { if (list.openKey) void restoreThread(list.openKey); });
on('toggle_sidebar', () => {
  const hidden = document.body.classList.toggle('no-sidebar');
  localStorage.setItem(SIDEBAR, hidden ? 'hidden' : '');
});
on('devices', showDevices);
on('open_in_telegram', () => { if (!telegram.hidden) telegram.click(); });
telegram.addEventListener('click', () => { if (!telegram.hasAttribute('href')) void putInTelegram(); });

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

setUpAutoscroll();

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
  if (inBox && slashCommands.key(event)) {
    event.preventDefault();
    return;
  }
  const altGraph = event.getModifierState('AltGraph');
  if (inField && isTyping(event, altGraph)) return;
  const names = namesOf(event);
  // These keys are the box's own while there is nothing to take.
  const takes = composer.offers && names.some((name) => bindings.commands.get(name) === 'use_suggestion');
  if (inBox && !takes && isForBox(event, composer.isEmpty, altGraph)) return;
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
  for (const name of names) {
    const command = bindings.commands.get(name);
    if (!command || (command === 'use_suggestion' && !takes)) continue;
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
  // You are reading, and on a touch screen the keyboard would come up over it.
  if ((event as PointerEvent).pointerType === 'touch' && (event.target as Element).closest('#jumps')) return;
  // Back to typing, unless you clicked to select something, or in a field.
  if (!overlay.isOpen && document.getSelection()?.isCollapsed !== false) composer.focus();
});
// The browser puts the focus back where it was, which can be nowhere.
window.addEventListener('focus', () => { if (!overlay.isOpen) composer.focus(); });

function actOnPending(action: string, id: string): void {
  if (action === 'again') {
    store.sendAgain(id, threadLike(store.threads.values(), list.openKey ?? '')?.key);
    return;
  }
  const message = store.pending.drop(id);
  if (!message) return;
  if (action === 'edit') composer.giveBack(message.text);
  view.updateTail(message.key);
}

setInterval(() => {
  list.render();
  view.updateTimes();
}, TIMES_MS);
document.body.classList.toggle('no-sidebar', localStorage.getItem(SIDEBAR) === 'hidden');
// The link with the key was opened here, or in another tab: start again with it.
window.addEventListener('hashchange', () => { if (location.hash.length > 1) location.reload(); });
window.addEventListener('storage', (event) => {
  if (event.key === TOKEN_KEY) location.reload();
  if (event.key !== DRAFTS) return;
  drafts.refresh();
  composer.refresh();
  list.render();
});

const setLoginCode = takeSetLogin();
if (setLoginCode) overlay.panel(setLoginPanel(setLoginCode, () => location.reload()), { stays: true });
else {
  await Promise.all([store.restore(), store.unlock()]);
  store.connect();
}
