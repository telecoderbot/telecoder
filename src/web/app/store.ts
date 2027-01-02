/**
 * What the app knows: the threads, and the end of each conversation.
 *
 * Kept in memory and in the browser's database, so a thread opens from here
 * at once and what was added since arrives after. The threads used last are
 * fetched ahead for the same reason.
 */

import type {
  BotsMessage, CommandsAnswer, CommandsRequest, DevicesAnswer, HandledMessage, HelloMessage, IconsMessage, ItemsMessage, LoginHeader, OlderRequest, OpenRequest, PutOffRequest, SendAnswer, SendRequest, ShortcutsMessage, StartAnswer, TapAnswer,
  RestoreRequest, TapRequest, TelegramAnswer, TelegramRequest, ThreadInfo, ThreadsMessage,
} from '../protocol.js';
import { Pending } from './pending.js';
import { applyItems, prependItems, type Conversation } from './conversation.js';
import { projectOfNew } from './new-thread.js';
import { isWorking } from './search.js';

/** Raise when Item or its HTML changes: what browsers kept is dropped then. */
const CACHE_VERSION = 3;
const KEPT_ITEMS = 120;
const FETCH_AHEAD = 40;
const FETCHES_AT_ONCE = 3;
const SETTLE_MS = 1000;
/** A bot that restarts is back within this. Until then a message keeps trying. */
const RETRY_FOR_MS = 90_000;
const RETRY_EVERY_MS = 2000;

interface Listeners {
  threads: () => void;
  /** The open thread's conversation changed. */
  items: (key: string) => void;
  /** What you sent in a thread and isn't in its conversation yet changed. */
  pending: (key: string) => void;
  shortcuts: (message: ShortcutsMessage) => void;
  /** `locked`: the server wants a key this browser doesn't have. `signed-out`: it wants a login. */
  connection: (state: 'up' | 'down' | 'locked' | 'signed-out') => void;
  bots: (message: BotsMessage) => void;
  /** A thread that wasn't there yet is, and has a key of its own. */
  started: (from: string, key: string) => void;
  /** The server runs another build than the one this page is of. */
  rebuilt: () => void;
}

interface Saved {
  conversation: Conversation;
  lastActivity: number;
}

/** What there is in a thread that you haven't started yet. */
const NOTHING: Conversation = { id: '', from: 0, items: [] };

const clientId = crypto.randomUUID();

/** Where the browser keeps the key to the app, which every request for data carries. */
export const TOKEN_KEY = 'telecoder:token';
const TOKEN = /^[\w-]{32,}$/;
let token = localStorage.getItem(TOKEN_KEY) ?? '';

const LOGIN_HEADER: LoginHeader = 'X-Login';

const withKey = (key = token): Record<string, string> => (key ? { Authorization: `Bearer ${key}` } : {});

/** Whether the server lets this browser in, with a key or signed in. Undefined when it can't be asked. */
function access(key: string): Promise<{ fits: boolean; login: boolean } | undefined> {
  return fetch('/api/check', { headers: withKey(key) })
    .then((response) => ({ fits: response.status !== 401, login: response.headers.has(LOGIN_HEADER) }), () => undefined);
}

class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...withKey() }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new RequestError(response.status, await response.text());
  return response.json() as Promise<T>;
}

const asPromise = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

function openDatabase(): Promise<IDBDatabase> {
  const request = indexedDB.open('telecoder', CACHE_VERSION);
  request.onupgradeneeded = () => {
    for (const name of [...request.result.objectStoreNames]) request.result.deleteObjectStore(name);
    request.result.createObjectStore('conversations');
    request.result.createObjectStore('lists');
  };
  return asPromise(request);
}

export class Store {
  threads = new Map<string, ThreadInfo>();
  /** The projects' pictures, by directory. */
  icons: IconsMessage = {};
  readonly pending = new Pending((key) => this.tell.pending(key));
  private readonly conversations = new Map<string, Conversation>();
  /** The thread's lastActivity when its conversation was last brought up to date. */
  private readonly fetchedAt = new Map<string, number>();
  private readonly toSave = new Set<string>();
  private database: IDBDatabase | undefined;
  private openKey: string | undefined;
  /** What arrives for a thread while it is being opened: it goes on top of the answer. */
  private held: ItemsMessage[] | undefined;
  private listSettles: ReturnType<typeof setTimeout> | undefined;
  private saveSettles: ReturnType<typeof setTimeout> | undefined;
  private build: string | undefined;
  private fetching = 0;
  private toFetch: string[] = [];
  /** By the key of a thread that is being started: the thread to start it like, and its own key once it has one. */
  private readonly starting = new Map<string, { like: string; key: Promise<string | undefined> }>();

  constructor(private readonly tell: Listeners) {}

  conversation(key: string): Conversation | undefined {
    return projectOfNew(key) === undefined ? this.conversations.get(key) : NOTHING;
  }

  /** What the browser kept from the last time, to have something to show right away. */
  async restore(): Promise<void> {
    try {
      this.database = await openDatabase();
      const reading = this.database.transaction(['conversations', 'lists']);
      const list = await asPromise(reading.objectStore('lists').get('threads')) as ThreadInfo[] | undefined;
      const icons = await asPromise(reading.objectStore('lists').get('icons')) as IconsMessage | undefined;
      const kept = reading.objectStore('conversations');
      const [keys, values] = await Promise.all([asPromise(kept.getAllKeys()), asPromise(kept.getAll() as IDBRequest<Saved[]>)]);
      keys.forEach((key, i) => {
        this.conversations.set(String(key), values[i]!.conversation);
        this.fetchedAt.set(String(key), values[i]!.lastActivity);
      });
      if (this.threads.size === 0 && list) {
        this.icons = icons ?? {};
        // Nobody knows any more what they were doing.
        this.threads = new Map(list.map((thread) => [thread.key, { ...thread, state: 'idle', detail: undefined, meanwhile: undefined, putOff: undefined, questions: undefined, details: undefined }]));
        this.tell.threads();
      }
    } catch (err) {
      console.warn('Nothing is kept between visits:', err);
    }
  }

  /**
   * Take the key from the link `telecoder web` printed, when the page was
   * opened with it, and take it out of the address bar.
   */
  async unlock(): Promise<void> {
    const given = location.hash.slice(1);
    if (!TOKEN.test(given)) return;
    history.replaceState(null, '', location.pathname + location.search);
    // Any page can link here with a key of its own making, so one that works isn't given up for one that doesn't.
    if (given === token) return;
    const found = await access(given);
    // At an address on the internet there is a login instead, and the key has no business there.
    if (found?.login || (token && !found?.fits)) return;
    token = given;
    localStorage.setItem(TOKEN_KEY, given);
  }

  connect(): void {
    const events = new EventSource(`/api/events?client=${clientId}${token ? `&token=${encodeURIComponent(token)}` : ''}`);
    events.onopen = () => {
      this.tell.connection('up');
      if (this.openKey) void this.open(this.openKey);
    };
    events.onerror = () => {
      this.tell.connection('down');
      // The browser tries again by itself, unless the server answered with an error.
      if (events.readyState !== EventSource.CLOSED) return;
      // With the wrong key the answer stays the same: that waits for the link, not for a next try.
      void access(token).then((found) => {
        if (found?.fits === false) this.tell.connection(found.login ? 'signed-out' : 'locked');
        else setTimeout(() => this.connect(), 2000);
      });
    };
    const listen = <T>(name: string, handle: (message: T) => void) => {
      events.addEventListener(name, (event) => handle(JSON.parse((event as MessageEvent<string>).data) as T));
    };
    listen<HelloMessage>('hello', ({ build }) => {
      if (this.build !== undefined && build !== this.build) this.tell.rebuilt();
      this.build = build ?? '';
    });
    listen<ThreadsMessage>('threads', (message) => this.takeThreads(message));
    // The threads come right behind them, or are there.
    listen<IconsMessage>('icons', (icons) => {
      this.icons = icons;
      if (this.threads.size > 0) this.tell.threads();
    });
    listen<ItemsMessage>('items', (message) => this.takeItems(message));
    listen<HandledMessage>('handled', ({ id }) => this.pending.handled(id));
    listen<ShortcutsMessage>('shortcuts', this.tell.shortcuts);
    listen<BotsMessage>('bots', this.tell.bots);
  }

  private takeThreads({ all, changed = [], removed = [] }: ThreadsMessage): void {
    if (all) {
      this.threads = new Map(all.map((thread) => [thread.key, thread]));
      for (const key of this.conversations.keys()) if (!this.threads.has(key)) removed.push(key);
    }
    for (const thread of changed) this.threads.set(thread.key, thread);
    for (const key of removed) {
      this.threads.delete(key);
      this.conversations.delete(key);
      this.toSave.add(key);
    }
    this.tell.threads();
    clearTimeout(this.listSettles);
    this.listSettles = setTimeout(() => {
      this.fetchAhead();
      this.save();
    }, all ? 0 : SETTLE_MS);
  }

  private takeItems(message: ItemsMessage): void {
    if (this.held && message.key === this.openKey) {
      this.held.push(message);
      return;
    }
    const applied = applyItems(this.conversations.get(message.key), message);
    if (applied === 'gap') {
      if (message.key === this.openKey) void this.open(message.key, true);
      return;
    }
    this.keep(message.key, applied);
    if (message.key === this.openKey) this.tell.items(message.key);
  }

  private keep(key: string, conversation: Conversation): void {
    this.conversations.set(key, conversation);
    this.pending.arrived(key, conversation);
    this.fetchedAt.set(key, this.threads.get(key)?.lastActivity ?? 0);
    this.toSave.add(key);
    clearTimeout(this.saveSettles);
    this.saveSettles = setTimeout(() => this.save(), SETTLE_MS);
  }

  private request(key: string, anew = false): OpenRequest {
    const have = anew ? undefined : this.conversations.get(key);
    const last = have?.items.at(-1);
    return have && last ? { key, conversation: have.id, last: have.from + have.items.length - 1, lastId: last.id } : { key };
  }

  /** Bring a thread up to date and keep it so until another one opens. */
  async open(key: string, anew = false): Promise<void> {
    this.openKey = key;
    const held: ItemsMessage[] = [];
    this.held = held;
    let answer: ItemsMessage | undefined;
    try {
      answer = await post<ItemsMessage>('/api/open', { ...this.request(key, anew), client: clientId });
    } catch (err) {
      console.warn('Could not open the thread:', err);
    }
    // Another thread was opened meanwhile, or this one again: that call sees to it.
    if (this.held !== held) return;
    this.held = undefined;
    for (const message of answer ? [answer, ...held] : held) this.takeItems(message);
    this.fetchAhead();
  }

  /** Send what the user typed. It shows in the thread at once, and stays there until the conversation has it. */
  send(key: string, text: string): void {
    const id = this.pending.add(key, text, this.conversations.get(key), isWorking(this.threads.get(key)));
    void this.deliver({ id, key, text, client: clientId });
  }

  /** Start a thread with its first message, one like the thread `like`. More of them go to the same one. */
  start(newKey: string, like: string, text: string): void {
    const id = this.pending.add(newKey, text, undefined, false);
    void this.startWith(newKey, like, id, text);
  }

  private async startWith(newKey: string, like: string, id: string, text: string): Promise<void> {
    const before = this.starting.get(newKey);
    if (before) {
      const key = await before.key;
      if (key === undefined) {
        this.pending.failed(id, 'The thread didn\'t start');
        return;
      }
      this.pending.move(id, key);
      await this.deliver({ id, key, text, client: clientId });
      return;
    }
    const answer = this.deliver<StartAnswer>({ id, key: like, text, client: clientId }, '/api/start');
    this.starting.set(newKey, { like, key: answer.then((there) => there?.thread.key) });
    const there = await answer;
    if (there) {
      const { key } = there.thread;
      if (!this.threads.has(key)) this.threads.set(key, there.thread);
      this.pending.move(id, key);
      this.tell.started(newKey, key);
    }
    this.starting.delete(newKey);
  }

  /** Put off what a thread asks, or bring it back. It shows at once, and is undone when the server can't be told. */
  async putOff(key: string, putOff: boolean): Promise<void> {
    const before = this.threads.get(key);
    if (!before) return;
    const now = { ...before, putOff: putOff || undefined } as ThreadInfo;
    this.threads.set(key, now);
    this.tell.threads();
    try {
      await post('/api/put-off', { key, putOff } satisfies PutOffRequest);
    } catch (err) {
      if (this.threads.get(key) === now) {
        this.threads.set(key, before);
        this.tell.threads();
      }
      throw err;
    }
  }

  /** Give a thread a place in Telegram. Resolves to the link to it. */
  async putInTelegram(key: string): Promise<string> {
    return (await post<TelegramAnswer>('/api/telegram', { key } satisfies TelegramRequest)).link;
  }

  /** Bring a deleted thread back. */
  async restoreThread(key: string): Promise<void> {
    await post('/api/restore', { key } satisfies RestoreRequest);
  }

  /** The slash commands that work in a thread. */
  commands(key: string): Promise<CommandsAnswer> {
    return post<CommandsAnswer>('/api/commands', { key } satisfies CommandsRequest);
  }

  devices(): Promise<DevicesAnswer> {
    return fetch('/api/devices', { headers: withKey() }).then(async (response) => {
      if (!response.ok) throw new RequestError(response.status, await response.text());
      return response.json() as Promise<DevicesAnswer>;
    });
  }

  async removeDevice(id: string): Promise<void> {
    await post('/api/devices/remove', { id });
  }

  /** Close the way in for this browser. */
  async signOut(): Promise<void> {
    await post('/api/sign-out', {});
    token = '';
    localStorage.removeItem(TOKEN_KEY);
  }

  /** Drop the threads and conversations this browser kept. Resolves to whether there were any. */
  async forget(): Promise<boolean> {
    const { database } = this;
    const had = this.threads.size > 0;
    // Nothing gets written after this.
    this.database = undefined;
    if (database) {
      const clearing = database.transaction(['conversations', 'lists'], 'readwrite');
      clearing.objectStore('conversations').clear();
      clearing.objectStore('lists').clear();
      await new Promise<void>((resolve) => { clearing.oncomplete = clearing.onerror = clearing.onabort = () => resolve(); });
    }
    return had;
  }

  /** Nothing the server has is open. */
  leave(): void {
    this.openKey = undefined;
    this.held = undefined;
  }

  /** Press a button of a question, or of something the bot said. Resolves with what the bot says to it, if anything. */
  async tap(key: string, question: number, data: string): Promise<string | undefined> {
    return (await post<TapAnswer>('/api/tap', { key, question, data } satisfies TapRequest)).text;
  }

  /** Send one again that didn't get there. */
  sendAgain(id: string, like?: string): void {
    const message = this.pending.retry(id);
    if (message && projectOfNew(message.key) !== undefined) {
      if (like) void this.startWith(message.key, like, id, message.text);
      else this.pending.failed(id, 'There is no thread left to start it like');
    } else if (message) void this.deliver({ id, key: message.key, text: message.text, client: clientId });
  }

  /** Resolves with the answer, or nothing when it failed. */
  private async deliver<T extends SendAnswer>(request: SendRequest, path = '/api/send'): Promise<T | undefined> {
    for (const until = Date.now() + RETRY_FOR_MS; ;) {
      try {
        const answer = await post<T>(path, request);
        this.pending.sent(request.id, answer.as);
        return answer;
      } catch (err) {
        const away = !(err instanceof RequestError) || err.status === 503;
        if (!away || Date.now() > until) {
          this.pending.failed(request.id, err instanceof RequestError ? err.message : 'No connection');
          return undefined;
        }
        this.pending.delayed(request.id);
        await new Promise((resolve) => setTimeout(resolve, RETRY_EVERY_MS));
      }
    }
  }

  /** Get items from before the first one here. */
  async older(key: string, limit: number): Promise<void> {
    const have = this.conversations.get(key);
    if (!have || have.from === 0) return;
    const asked: OlderRequest = { key, conversation: have.id, before: have.from, limit };
    const message = await post<ItemsMessage>('/api/older', asked);
    const now = this.conversations.get(key);
    if (now) this.conversations.set(key, prependItems(now, message));
  }

  /** Get the threads used last, ahead of being opened. The one being opened goes first: open() calls this after. */
  private fetchAhead(): void {
    if (this.held) return;
    this.toFetch = [...this.threads.values()]
      .filter((thread) => !thread.deleted && thread.key !== this.openKey)
      .sort((a, b) => b.lastActivity - a.lastActivity)
      .slice(0, FETCH_AHEAD)
      .filter((thread) => this.fetchedAt.get(thread.key) !== thread.lastActivity)
      .map((thread) => thread.key);
    while (this.fetching < FETCHES_AT_ONCE && this.toFetch.length > 0) void this.fetchNext();
  }

  private async fetchNext(): Promise<void> {
    const key = this.toFetch.shift();
    if (!key) return;
    this.fetching++;
    const lastActivity = this.threads.get(key)?.lastActivity ?? 0;
    try {
      const message = await post<ItemsMessage>('/api/open', this.request(key));
      const applied = applyItems(this.conversations.get(key), message);
      // The thread that is open by now gets its own, which can't be older.
      if (applied !== 'gap' && key !== this.openKey) {
        this.keep(key, applied);
        this.fetchedAt.set(key, lastActivity);
      }
    } catch { /* it is fetched when it is opened */ }
    this.fetching--;
    void this.fetchNext();
  }

  private save(): void {
    if (!this.database) return;
    try {
      const writing = this.database.transaction(['conversations', 'lists'], 'readwrite');
      const kept = writing.objectStore('conversations');
      for (const key of this.toSave) {
        const conversation = this.conversations.get(key);
        // A deleted thread was opened to look something up: no need to keep it.
        if (!conversation || this.threads.get(key)?.deleted) {
          kept.delete(key);
          continue;
        }
        const from = Math.max(conversation.from, conversation.from + conversation.items.length - KEPT_ITEMS);
        const saved: Saved = {
          conversation: { id: conversation.id, from, items: conversation.items.slice(from - conversation.from) },
          lastActivity: this.fetchedAt.get(key) ?? 0,
        };
        kept.put(saved, key);
      }
      this.toSave.clear();
      writing.objectStore('lists').put([...this.threads.values()], 'threads');
      writing.objectStore('lists').put(this.icons, 'icons');
    } catch (err) {
      console.warn('Could not keep the threads for the next visit:', err);
    }
  }
}
