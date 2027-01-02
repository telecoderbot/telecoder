/**
 * The server behind the web app (`telecoder web`): the threads of every bot on
 * this machine.
 *
 * It listens on a Unix socket that only the user it runs as can open, and
 * never on a port. Whoever can open the app reads every conversation, so on a
 * server with other users a port on localhost would show them all of it. An
 * SSH tunnel takes a browser elsewhere to the socket.
 *
 * On that browser's side the tunnel is a port on localhost, which any website
 * open there can try to reach. So the Host has to be localhost (a site that
 * points its own name at 127.0.0.1 is turned away), the data goes only to the
 * app's own pages, and a content security policy keeps what a transcript
 * holds from running.
 *
 * Other programs and users of that computer can reach the port as well, and
 * they send what headers they like. So the data also takes a key (token.ts),
 * which only the link `telecoder web` prints and the browser that opened it
 * have.
 *
 * A file that a bot sent opens in a tab of its own, which can't send that key. Its address
 * can't be guessed either, and only whoever has the data knows it (files.ts).
 *
 * It can have an address on the internet as well (public-address.ts), through a web
 * server such as Caddy, which gets a socket of its own. What comes in there never gets
 * in with the key, whatever its headers say: only with the password and a code from
 * an authenticator app (login.ts), or the cookie that signing in with them gives.
 *
 * It writes no thread itself. What the user types or presses goes to the bot whose thread it
 * is (send.ts), which treats it as a message from Telegram. So whoever gets
 * in can have Claude do things, and not only read.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { encode } from 'uqr';
import { z } from 'zod';
import { getWatchDir } from '../claude/pty-watch.js';
import { getStateDir } from '../utils/json-store.js';
import { sanitizeError } from '../utils/sanitize.js';
import { BotStatusReader } from './bot-status.js';
import { Attempts, whereFrom } from './attempts.js';
import { Login, MAX_DEVICE_NAME, MAX_PASSWORD, MIN_PASSWORD } from './login.js';
import type { PublicAddress } from './public-address.js';
import type {
  BotsMessage, CommandsAnswer, DevicesAnswer, HandledMessage, HelloMessage, IconsMessage, ItemsMessage, LoginHeader, NewLoginAnswer, SendAnswer, StartAnswer, TapAnswer,
  TelegramAnswer, ThreadInfo, ThreadsMessage,
} from './protocol.js';
import { BotAwayError, commandsOfBot, MessageRefusedError, putInTelegram, restoreInBot, sendToBot, startInBot, tapInBot, tellPutOff } from './send.js';
import { FILE_PATH, serveFile } from './files.js';
import { HEADERS } from './headers.js';
import { PutOff } from './put-off.js';
import { readShortcuts } from './shortcuts-file.js';
import { tokenCheck } from './token.js';
import { SECRET, newTotpSecret, totpUri } from './totp.js';
import { ThreadFeed } from './thread-feed.js';
import { ThreadStore, type StoredThread } from './threads.js';
import { Transcript } from './transcript.js';

/** How often the state files are looked at, while anyone has the app open. */
const THREADS_POLL_MS = 500;
/** How often the open threads' logs are. */
const TRANSCRIPT_POLL_MS = 150;
const KEEPALIVE_MS = 20_000;
/** Items a thread opens with when the app has none of it yet. */
export const TAIL_ITEMS = 120;
const MAX_OLDER_ITEMS = 5000;
/** When more than this changed at once, the app gets the end anew. */
const MAX_CHANGED_ITEMS = 500;
/** Conversations kept parsed for the next time they are opened. */
const MAX_TRANSCRIPTS = 60;
const MAX_BODY_BYTES = 256 * 1024;
/** Of a request from somebody who isn't in yet. */
const MAX_SIGN_IN_BYTES = 16 * 1024;
const MAX_MESSAGE_CHARS = 50_000;
/** A browser this far behind is let go; it connects again by itself. */
const MAX_BACKLOG_BYTES = 32 * 1024 * 1024;

/** On top of those, at the address on the internet. */
const LOGIN_HEADER: LoginHeader = 'X-Login';
const PUBLIC_HEADERS = {
  [LOGIN_HEADER]: 'yes',
  'Strict-Transport-Security': 'max-age=63072000',
  'X-Robots-Tag': 'noindex, nofollow',
};

/** The name makes the browser keep it to this one address, sent over HTTPS only. */
const SESSION_COOKIE = '__Host-telecoder';
/** The longest that browsers keep one. When it's over is up to login.ts. */
const COOKIE_SECONDS = 400 * 24 * 60 * 60;
/** Wrong tries from one place, and how long it's over then. */
const MAX_WRONG = 5;
const WRONG_FOR_MS = 15 * 60_000;
/** Checking a password takes a while on purpose. One goes at a time, and this many wait. */
const MAX_WAITING = 10;

const PAGES: Record<string, { file: string; type: string }> = {
  '/': { file: 'static/index.html', type: 'text/html; charset=utf-8' },
  '/app.css': { file: 'static/app.css', type: 'text/css; charset=utf-8' },
  '/icon.svg': { file: 'static/icon.svg', type: 'image/svg+xml' },
  '/manifest.webmanifest': { file: 'static/manifest.webmanifest', type: 'application/manifest+json' },
};

const openSchema = z.object({
  key: z.string(),
  client: z.string().max(64).optional(),
  conversation: z.string().optional(),
  last: z.number().int().nonnegative().optional(),
  lastId: z.string().optional(),
});
const sendSchema = z.object({
  id: z.string().regex(/^[\w-]{8,64}$/),
  key: z.string(),
  text: z.string().max(MAX_MESSAGE_CHARS).refine((text) => text.trim() !== ''),
  client: z.string().optional(),
});
const tapSchema = z.object({ key: z.string(), question: z.number().int(), data: z.string().max(64) });
const threadSchema = z.object({ key: z.string() });
const putOffSchema = z.object({ key: z.string(), putOff: z.boolean() });
const loginSchema = z.object({
  password: z.string().max(MAX_PASSWORD),
  // As the apps show it, with a space in the middle.
  digits: z.string().max(20).transform((digits) => digits.replace(/\s/g, '')),
  name: z.string().max(MAX_DEVICE_NAME),
});
const newLoginSchema = z.object({ code: z.string().max(100) });
const setLoginSchema = loginSchema.extend({ code: z.string().max(100), secret: z.string().regex(SECRET) });
const removeSchema = z.object({ id: z.string().max(100) });
const olderSchema = z.object({
  key: z.string(),
  conversation: z.string(),
  before: z.number().int().nonnegative(),
  limit: z.number().int().positive().max(MAX_OLDER_ITEMS),
});

interface Client {
  id: string;
  response: http.ServerResponse;
  /** Whether it is still let in: a device can be removed while it has the app open. */
  letIn: () => boolean;
  /** The thread it has open. */
  following?: { key: string; conversation?: string; stop: () => void; look?: () => void };
}

export interface WebServerOptions {
  /** Where the compiled app is: `app/` with its modules and `static/`. */
  appDir: string;
  /** The key every request for data has to carry (token.ts). */
  token: string;
  /** Where the app is on the internet, if it is. */
  address?: PublicAddress;
  /** Which build this is, for an open page to know when it is of another. */
  build?: string;
  stateDir?: string;
  watchDir?: string;
  /** The bots' names, by bot id. */
  botNames?: () => Map<string, string>;
  /** The bots whose threads to show, by bot id. Undefined for all there are. */
  shownBots?: () => Set<string> | undefined;
  /** The directories of the projects that bots are for, by bot id. */
  botHomes?: () => Map<string, string>;
  /** How long a bot's threads hold still before Haiku looks at them, for tests. */
  settleMs?: number;
}

export interface WebServer {
  /** For the SSH tunnel. */
  server: http.Server;
  /** For the web server that has the address on the internet. */
  publicServer?: http.Server;
  close: () => Promise<void>;
}

/** The link to choose a password at. A browser sends what is behind the # to nobody. */
export const setLoginLink = (address: PublicAddress, code: string) => `${address.origin}/#set-login=${code}`;

/** Whether a request's Host names this machine, as it does through a tunnel. */
export function isLocalHost(host: string | undefined): boolean {
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host ?? '');
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function readBody(request: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  // Another site can't send this type without asking first, which nothing here answers.
  if (!/^application\/json\b/.test(request.headers['content-type'] ?? '')) throw new HttpError(415, 'JSON only');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'Too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch {
    throw new HttpError(400, 'Not JSON');
  }
}

function cookieOf(request: http.IncomingMessage, name: string): string | undefined {
  const found = request.headers.cookie?.split(';').map((pair) => pair.trim()).find((pair) => pair.startsWith(`${name}=`));
  return found?.slice(name.length + 1);
}

const sessionCookie = (secret: string, seconds = COOKIE_SECONDS) => `${SESSION_COOKIE}=${secret}; Path=/; Max-Age=${seconds}; Secure; HttpOnly; SameSite=Strict`;

export function createWebServer(options: WebServerOptions): WebServer {
  const { address } = options;
  const stateDir = options.stateDir ?? getStateDir();
  const store = new ThreadStore(stateDir);
  const putOff = new PutOff(stateDir);
  const rightToken = tokenCheck(options.token);
  const login = new Login(stateDir);
  const wrong = new Attempts(MAX_WRONG, WRONG_FOR_MS);
  let checking: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  const clients = new Map<string, Client>();
  /** By file, the one used longest ago first. */
  const transcripts = new Map<string, Transcript>();
  let threads = new Map<string, StoredThread>();
  /** Each thread as the apps were last told, to tell them only what changed. */
  let told = new Map<string, string>();
  let toldShortcuts = '';
  let toldBots = '';
  let toldIcons = '{}';
  let timers: NodeJS.Timeout[] = [];

  const status = new BotStatusReader(options.watchDir ?? getWatchDir(), () => update(), options.settleMs);

  // ── Telling the apps ───────────────────────────────────────────────────

  function send(client: Client, event: string, data: unknown): void {
    if (client.response.writableLength > MAX_BACKLOG_BYTES) {
      client.response.destroy();
      return;
    }
    client.response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function broadcast(event: string, data: unknown): void {
    for (const client of clients.values()) send(client, event, data);
  }

  const botsMessage = (): BotsMessage => ({ silent: status.silentBots() });

  const icons = (): IconsMessage => store.icons(options.botHomes?.() ?? new Map());

  /** Look at everything again and tell the apps what is different. */
  function update(): void {
    store.refresh();
    threads = store.list(status.statuses, options.botNames?.() ?? new Map(), options.botHomes?.(), options.shownBots?.());
    for (const thread of threads.values()) if (putOff.has(thread)) thread.info.putOff = true;
    const now = new Map([...threads].map(([key, thread]) => [key, JSON.stringify(thread.info)]));
    const changed: ThreadInfo[] = [];
    for (const [key, json] of now) if (told.get(key) !== json) changed.push(threads.get(key)!.info);
    const removed = [...told.keys()].filter((key) => !now.has(key));
    told = now;
    if (changed.length > 0 || removed.length > 0) broadcast('threads', { changed, removed } satisfies ThreadsMessage);

    const bots = JSON.stringify(botsMessage());
    if (bots !== toldBots) {
      toldBots = bots;
      broadcast('bots', botsMessage());
    }
    const nowIcons = JSON.stringify(icons());
    if (nowIcons !== toldIcons) {
      toldIcons = nowIcons;
      broadcast('icons', icons());
    }
    const shortcuts = readShortcuts(stateDir);
    if (JSON.stringify(shortcuts) !== toldShortcuts) {
      toldShortcuts = JSON.stringify(shortcuts);
      broadcast('shortcuts', shortcuts);
    }
    // A /clear or /resume put a thread that is open in another conversation.
    for (const client of clients.values()) {
      const { following } = client;
      if (following && threads.get(following.key)?.conversation?.id !== following.conversation) {
        void open(following.key, client).then((message) => send(client, 'items', message)).catch(() => {});
      }
    }
  }

  /** Only look while somebody does: with no app open this server does nothing at all. */
  function setLooking(on: boolean): void {
    if (on === timers.length > 0) return;
    if (!on) {
      timers.forEach(clearInterval);
      timers = [];
      status.stop();
      return;
    }
    status.start();
    timers = [
      setInterval(() => {
        for (const client of clients.values()) if (!client.letIn()) client.response.destroy();
        update();
      }, THREADS_POLL_MS),
      setInterval(() => {
        for (const transcript of transcripts.values()) {
          if (transcript.followed) transcript.refresh().catch(logError);
        }
        for (const { following } of clients.values()) following?.look?.();
      }, TRANSCRIPT_POLL_MS),
      setInterval(() => {
        for (const client of clients.values()) client.response.write(':\n\n');
      }, KEEPALIVE_MS),
    ];
  }

  const logError = (err: unknown) => console.error('[Web]', sanitizeError(err));

  // ── Conversations ──────────────────────────────────────────────────────

  function transcriptOf(file: string): Transcript {
    const transcript = transcripts.get(file) ?? new Transcript(file);
    transcripts.delete(file);
    transcripts.set(file, transcript);
    for (const [oldest, candidate] of transcripts) {
      if (transcripts.size <= MAX_TRANSCRIPTS) break;
      if (!candidate.followed && candidate !== transcript) transcripts.delete(oldest);
    }
    return transcript;
  }

  function threadOr404(key: string): StoredThread {
    if (threads.size === 0) update();
    const thread = threads.get(key);
    if (!thread) throw new HttpError(404, 'No such thread');
    return thread;
  }

  /** The bots tell more of the threads that somebody looks at. */
  function tellOpen(): void {
    status.setOpen([...clients.values()].flatMap(({ following }) => (following ? [following.key] : [])));
  }

  /** What the app lacks of a thread, and from then on, for a client, what is added to it. */
  async function open(
    key: string,
    client?: Client,
    has: { conversation?: string; last?: number; lastId?: string } = {},
  ): Promise<ItemsMessage> {
    const { conversation } = threadOr404(key);
    if (client) {
      client.following?.stop();
      client.following = { key, conversation: conversation?.id, stop: () => {} };
      tellOpen();
    }
    const following = client?.following;
    const transcript = conversation && transcriptOf(conversation.file);
    await transcript?.refresh();
    const feed = feedOf(key, transcript);
    const id = conversation?.id ?? '';
    const about = () => ({
      ...(transcript?.usage ? { usage: transcript.usage } : {}),
      // What was read before the log went is still here. And while the first turn runs, it just isn't there yet.
      ...(transcript?.missing && transcript.length === 0 && !['waiting', 'working'].includes(threads.get(key)?.info.state ?? '') ? { missing: true as const } : {}),
    });
    const end = (): ItemsMessage => {
      const from = Math.max(0, feed.length - TAIL_ITEMS);
      return { key, conversation: id, ...feed.part(from), ...about(), reset: true };
    };
    // From here on nothing is awaited, so no item falls between the answer and what follows it.
    if (client && following && client.following === following && clients.get(client.id) === client) {
      const tell = (from: number) => send(client, 'items', feed.length - from > MAX_CHANGED_ITEMS
        ? end() : { key, conversation: id, ...feed.part(from), ...about() } satisfies ItemsMessage);
      let toldUsage = transcript?.usage;
      if (transcript) {
        following.stop = transcript.onChange((changed) => {
          const from = feed.update({ from: changed }) ?? (transcript.usage === toldUsage ? undefined : feed.length);
          toldUsage = transcript.usage;
          if (from !== undefined) tell(from);
        });
      }
      let seen: string | undefined = store.feedStamp(threadOr404(key).info.botId);
      following.look = () => {
        const { botId } = threads.get(key)?.info ?? {};
        const stamp = botId && store.feedStamp(botId);
        if (!botId || stamp === seen) return;
        seen = stamp;
        const from = feed.update({ said: store.saidIn(botId, key.slice(botId.length + 1)) });
        if (from !== undefined) tell(from);
      };
    }
    if (has.conversation === id && has.last !== undefined && has.lastId && feed.idAt(has.last) === has.lastId) {
      // What the bot said can have changed since, unlike what is in the log.
      const from = Math.min(has.last, feed.firstSaid(Math.max(0, feed.length - TAIL_ITEMS)) ?? Infinity);
      return { key, conversation: id, ...feed.part(from), ...about() };
    }
    return end();
  }

  function feedOf(key: string, transcript: Transcript | undefined): ThreadFeed {
    const { botId } = threadOr404(key).info;
    return new ThreadFeed(transcript, store.saidIn(botId, key.slice(botId.length + 1)));
  }

  // ── Requests ───────────────────────────────────────────────────────────

  function events(request: http.IncomingMessage, response: http.ServerResponse, id: string, letIn: () => boolean): void {
    response.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    // Before this one is told of changes: it gets the whole list.
    update();
    const client: Client = { id, response, letIn };
    clients.get(id)?.response.destroy();
    clients.set(id, client);
    request.on('close', () => {
      client.following?.stop();
      if (clients.get(id) === client) clients.delete(id);
      tellOpen();
      setLooking(clients.size > 0);
    });
    setLooking(true);
    send(client, 'hello', { build: options.build } satisfies HelloMessage);
    send(client, 'icons', icons());
    send(client, 'threads', { all: [...threads.values()].map((thread) => thread.info) } satisfies ThreadsMessage);
    send(client, 'shortcuts', readShortcuts(stateDir));
    send(client, 'bots', botsMessage());
  }

  function json(response: http.ServerResponse, data: unknown, headers: Record<string, string> = {}): void {
    response.writeHead(200, { ...HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    response.end(JSON.stringify(data));
  }

  async function page(response: http.ServerResponse, pathname: string): Promise<void> {
    const module = /^\/app\/[a-z-]+\.js$/.test(pathname) ? { file: pathname.slice(1), type: 'text/javascript; charset=utf-8' } : undefined;
    const found = Object.hasOwn(PAGES, pathname) ? PAGES[pathname] : module;
    if (!found) throw new HttpError(404, 'Not found');
    let content: Buffer;
    try {
      content = await fs.promises.readFile(path.join(options.appDir, found.file));
    } catch {
      throw new HttpError(404, 'Not found');
    }
    response.writeHead(200, { ...HEADERS, 'Content-Type': found.type });
    response.end(content);
  }

  /** Have the bot of a thread do something with it, by the key that bot has for it. */
  async function withBot<T>(key: string, work: (socket: string, own: string) => Promise<T>): Promise<T> {
    const { info } = threadOr404(key);
    const socket = status.socketOf(info.botId);
    if (!socket) throw new HttpError(503, `${info.bot} isn't running, or runs an older build`);
    try {
      return await work(socket, key.slice(info.botId.length + 1));
    } catch (err) {
      if (err instanceof MessageRefusedError) throw new HttpError(409, err.message);
      if (err instanceof BotAwayError) throw new HttpError(503, `${info.bot} isn't answering`);
      throw err;
    }
  }

  // ── Signing in ─────────────────────────────────────────────────────────

  /** One at a time: each takes 64 MB for a moment. */
  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    if (waiting >= MAX_WAITING) throw new HttpError(429, 'Too many are signing in at once. Try again in a moment.');
    waiting++;
    const done = checking.then(work).finally(() => { waiting--; });
    checking = done.catch(() => {});
    return done;
  }

  /** What somebody who isn't in can ask, at the address on the internet. False when it is something else. */
  async function signIn(at: PublicAddress, request: http.IncomingMessage, response: http.ServerResponse, asked: string): Promise<boolean> {
    const read = async <T>(schema: z.ZodType<T>): Promise<T> => {
      const body = schema.safeParse(await readBody(request, MAX_SIGN_IN_BYTES));
      if (!body.success) throw new HttpError(400, 'Not a login');
      return body.data;
    };
    const letIn = (name: string) => {
      json(response, {}, { 'Set-Cookie': sessionCookie(login.signIn(name)) });
    };
    const checkLink = (code: string) => {
      if (!login.isLink(code)) throw new HttpError(403, 'This link was used already, or is too old. "telecoder web set-login" makes a new one.');
    };

    if (asked === 'POST /api/login') {
      const { password, digits, name } = await read(loginSchema);
      const from = whereFrom(request.headers['x-forwarded-for']);
      await inTurn(async () => {
        // In its turn, or a thousand at once would all still be allowed.
        if (!wrong.allows(from)) throw new HttpError(429, 'Too many wrong tries. Try again in 15 minutes.');
        if (!await login.check(password, digits)) {
          wrong.failed(from);
          console.warn(`[Web] Wrong password or code, from ${from}`);
          throw new HttpError(403, 'That password and code don\'t fit. A code works once: wait for the next one if you just used it.');
        }
        wrong.forget(from);
        console.log(`[Web] Signed in, from ${from}`);
      });
      letIn(name);
    } else if (asked === 'POST /api/login/new') {
      checkLink((await read(newLoginSchema)).code);
      const secret = newTotpSecret();
      const uri = totpUri(secret, at.host);
      json(response, {
        secret, uri, qr: encode(uri, { border: 2 }).data.map((row) => row.map((dark) => (dark ? '#' : ' ')).join('')),
      } satisfies NewLoginAnswer);
    } else if (asked === 'POST /api/login/set') {
      const { code, password, secret, digits, name } = await read(setLoginSchema);
      checkLink(code);
      if ([...password].length < MIN_PASSWORD) throw new HttpError(400, `Take a password of ${MIN_PASSWORD} characters or more.`);
      if (!await inTurn(() => login.set(code, password, secret, digits))) {
        checkLink(code);
        throw new HttpError(403, 'That isn\'t the code the authenticator app should show now. Is the time on your phone right?');
      }
      console.log('[Web] There is a new password and authenticator app. Everybody else is signed out.');
      letIn(name);
    } else return false;
    return true;
  }

  /** Whether a request may have data, and why it can stay. Throws when not. */
  function authorize(request: http.IncomingMessage, url: URL, at: PublicAddress | undefined): () => boolean {
    if (at) {
      const secret = cookieOf(request, SESSION_COOKIE);
      const letIn = () => login.signedIn(secret) !== undefined;
      if (!letIn()) throw new HttpError(401, 'Sign in first');
      return letIn;
    }
    // A stream of events can't send a header, so that one request has it in its address.
    const given = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
      ?? (url.pathname === '/api/events' ? url.searchParams.get('token') : undefined);
    if (!rightToken(given)) throw new HttpError(401, 'Open the link that "telecoder web" printed');
    return () => true;
  }

  /** `at` is set for what comes in at the address on the internet. */
  async function handle(request: http.IncomingMessage, response: http.ServerResponse, at?: PublicAddress): Promise<void> {
    if (at) {
      for (const [name, value] of Object.entries(PUBLIC_HEADERS)) response.setHeader(name, value);
      if (request.headers.host?.toLowerCase() !== at.host) throw new HttpError(403, `This is ${at.origin}`);
    } else if (!isLocalHost(request.headers.host)) throw new HttpError(403, 'Open this on localhost');
    const url = new URL(request.url ?? '/', 'http://localhost');
    const site = request.headers['sec-fetch-site'];
    if (!url.pathname.startsWith('/api/')) {
      if (request.method !== 'GET') throw new HttpError(405, 'GET only');
      const id = FILE_PATH.exec(url.pathname)?.[1];
      if (id) {
        // `none` is for an address that was typed in, or kept.
        if (site === undefined ? at !== undefined : !['same-origin', 'none'].includes(site)) throw new HttpError(403, 'Only for the app itself');
        if (at) authorize(request, url, at);
        store.refresh();
        const file = store.sentFile(id);
        if (!file || !await serveFile(request, response, file, url.searchParams.has('download'))) throw new HttpError(404, 'This file is no longer kept here');
        return;
      }
      await page(response, url.pathname);
      return;
    }
    // Every browser of these years says it. A cookie goes along with what other sites ask, so there it has to.
    if (site === undefined ? at !== undefined : site !== 'same-origin') throw new HttpError(403, 'Only for the app itself');
    if (at && await signIn(at, request, response, `${request.method} ${url.pathname}`)) return;
    const letIn = authorize(request, url, at);

    if (request.method === 'GET' && url.pathname === '/api/check') {
      response.writeHead(204, { ...HEADERS, 'Cache-Control': 'no-store' });
      response.end();
    } else if (request.method === 'GET' && url.pathname === '/api/events') {
      const id = url.searchParams.get('client') ?? '';
      if (!/^[\w-]{8,64}$/.test(id)) throw new HttpError(400, 'No client id');
      // Anew each time the app opens, or the browser drops it one day.
      const secret = at && cookieOf(request, SESSION_COOKIE);
      if (secret) response.setHeader('Set-Cookie', sessionCookie(secret));
      events(request, response, id, letIn);
    } else if (request.method === 'POST' && url.pathname === '/api/open') {
      const asked = openSchema.safeParse(await readBody(request));
      if (!asked.success) throw new HttpError(400, 'Not a request to open a thread');
      const client = asked.data.client === undefined ? undefined : clients.get(asked.data.client);
      json(response, await open(asked.data.key, client, asked.data));
    } else if (request.method === 'POST' && (url.pathname === '/api/send' || url.pathname === '/api/start')) {
      const asked = sendSchema.safeParse(await readBody(request));
      if (!asked.success) throw new HttpError(400, `A message can have ${MAX_MESSAGE_CHARS.toLocaleString('en')} characters at most`);
      const { id, key, text, client } = asked.data;
      const onHandled = () => {
        const following = client === undefined ? undefined : clients.get(client);
        if (following) send(following, 'handled', { id } satisfies HandledMessage);
      };
      if (url.pathname === '/api/send') {
        json(response, await withBot(key, (socket, own) => sendToBot(socket, { id, key: own, text }, onHandled)) satisfies SendAnswer);
        return;
      }
      const { as, key: started } = await withBot(key, (socket, own) => startInBot(socket, { id, key: own, text }, onHandled));
      // It is on disk by now, and the app opens it right away.
      update();
      const thread = threadOr404(`${threadOr404(key).info.botId}/${started}`).info;
      json(response, { as, thread } satisfies StartAnswer);
    } else if (request.method === 'POST' && url.pathname === '/api/telegram') {
      const asked = threadSchema.safeParse(await readBody(request));
      if (!asked.success) throw new HttpError(400, 'Not a thread');
      const link = await withBot(asked.data.key, putInTelegram);
      update();
      json(response, { link } satisfies TelegramAnswer);
    } else if (request.method === 'POST' && url.pathname === '/api/restore') {
      const asked = threadSchema.safeParse(await readBody(request));
      if (!asked.success) throw new HttpError(400, 'Not a thread');
      await withBot(asked.data.key, restoreInBot);
      update();
      json(response, {});
    } else if (request.method === 'POST' && url.pathname === '/api/put-off') {
      const asked = putOffSchema.safeParse(await readBody(request));
      if (!asked.success) throw new HttpError(400, 'Not a thread');
      if (!putOff.set(threadOr404(asked.data.key), asked.data.putOff, threads)) throw new HttpError(409, 'It asks nothing any more');
      // For the ❓ in Telegram. A bot that isn't there reads it when it starts.
      withBot(asked.data.key, tellPutOff).catch((err: unknown) => console.debug('[Web] Could not tell the bot:', sanitizeError(err)));
      update();
      json(response, {});
    } else if (request.method === 'POST' && url.pathname === '/api/commands') {
      const asked = threadSchema.safeParse(await readBody(request));
      if (!asked.success) throw new HttpError(400, 'Not a thread');
      json(response, await withBot(asked.data.key, commandsOfBot) satisfies CommandsAnswer);
    } else if (request.method === 'GET' && url.pathname === '/api/devices') {
      const here = at && login.signedIn(cookieOf(request, SESSION_COOKIE))?.id;
      json(response, {
        ...(address ? { address: address.origin } : {}),
        devices: login.list().map(({ id, name, signedInAt, usedAt }) => ({ id, name, signedInAt, usedAt, ...(id === here ? { here: true as const } : {}) })),
      } satisfies DevicesAnswer);
    } else if (request.method === 'POST' && url.pathname === '/api/devices/remove') {
      const asked = removeSchema.safeParse(await readBody(request));
      if (!asked.success) throw new HttpError(400, 'Not a device');
      const device = login.remove(asked.data.id);
      if (device) console.log(`[Web] Signed out from elsewhere: ${device.name}`);
      json(response, {});
    } else if (request.method === 'POST' && url.pathname === '/api/sign-out') {
      await readBody(request);
      const device = at && login.signedIn(cookieOf(request, SESSION_COOKIE));
      if (device) login.remove(device.id);
      json(response, {}, at ? { 'Set-Cookie': sessionCookie('', 0) } : {});
    } else if (request.method === 'POST' && url.pathname === '/api/tap') {
      const asked = tapSchema.safeParse(await readBody(request));
      if (!asked.success) throw new HttpError(400, 'Not a button');
      const { key, question, data } = asked.data;
      json(response, await withBot(key, (socket, own) => tapInBot(socket, { key: own, message: question, data })) satisfies TapAnswer);
    } else if (request.method === 'POST' && url.pathname === '/api/older') {
      const asked = olderSchema.safeParse(await readBody(request));
      if (!asked.success) throw new HttpError(400, 'Not a request for older items');
      const { key, conversation, before, limit } = asked.data;
      const current = threadOr404(key).conversation;
      if ((current?.id ?? '') !== conversation) throw new HttpError(409, 'The thread is in another conversation now');
      const transcript = current && transcriptOf(current.file);
      await transcript?.refresh();
      const from = Math.max(0, before - limit);
      json(response, { key, conversation, ...feedOf(key, transcript).part(from, before) } satisfies ItemsMessage);
    } else {
      throw new HttpError(404, 'Not found');
    }
  }

  const serve = (at?: PublicAddress) => http.createServer((request, response) => {
    handle(request, response, at).catch((err: unknown) => {
      if (!(err instanceof HttpError)) logError(err);
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(err instanceof HttpError ? err.status : 500, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      response.end(err instanceof HttpError ? err.message : 'Something went wrong; the terminal has the details');
    });
  });

  const server = serve();
  const publicServer = address && serve(address);

  return {
    server,
    publicServer,
    close: async () => {
      for (const client of clients.values()) client.response.destroy();
      clients.clear();
      setLooking(false);
      await Promise.all([server, publicServer].map((one) => {
        one?.closeAllConnections();
        return new Promise<void>((resolve) => { if (one) one.close(() => resolve()); else resolve(); });
      }));
    },
  };
}
