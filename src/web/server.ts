/**
 * The server behind the web app (`telecoder web`): the threads of every bot on
 * this machine, read-only.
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
 * It writes nothing itself. What the user types or presses goes to the bot whose thread it
 * is (send.ts), which treats it as a message from Telegram. So whoever has the
 * key can have Claude do things, and not only read.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { z } from 'zod';
import { getWatchDir } from '../claude/pty-watch.js';
import { getStateDir } from '../utils/json-store.js';
import { sanitizeError } from '../utils/sanitize.js';
import { BotStatusReader } from './bot-status.js';
import type {
  BotsMessage, HandledMessage, HelloMessage, ItemsMessage, SendAnswer, StartAnswer, TapAnswer, TelegramAnswer, ThreadInfo, ThreadsMessage,
} from './protocol.js';
import { BotAwayError, MessageRefusedError, putInTelegram, sendToBot, startInBot, tapInBot } from './send.js';
import { readShortcuts } from './shortcuts-file.js';
import { tokenCheck } from './token.js';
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
const MAX_MESSAGE_CHARS = 50_000;
/** A browser this far behind is let go; it connects again by itself. */
const MAX_BACKLOG_BYTES = 32 * 1024 * 1024;

const HEADERS = {
  'Content-Security-Policy': [
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'", "img-src 'self'",
    "manifest-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-cache',
};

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
const telegramSchema = z.object({ key: z.string() });
const olderSchema = z.object({
  key: z.string(),
  conversation: z.string(),
  before: z.number().int().nonnegative(),
  limit: z.number().int().positive().max(MAX_OLDER_ITEMS),
});

interface Client {
  id: string;
  response: http.ServerResponse;
  /** The thread it has open. */
  following?: { key: string; conversation?: string; stop: () => void; look?: () => void };
}

export interface WebServerOptions {
  /** Where the compiled app is: `app/` with its modules and `static/`. */
  appDir: string;
  /** The key every request for data has to carry (token.ts). */
  token: string;
  /** Which build this is, for an open page to know when it is of another. */
  build?: string;
  stateDir?: string;
  watchDir?: string;
  /** The bots' names, by bot id. */
  botNames?: () => Map<string, string>;
  /** How long a bot's threads hold still before Haiku looks at them, for tests. */
  settleMs?: number;
}

export interface WebServer {
  server: http.Server;
  close: () => Promise<void>;
}

/** Whether a request's Host names this machine, as it does through a tunnel. */
export function isLocalHost(host: string | undefined): boolean {
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host ?? '');
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function readBody(request: http.IncomingMessage): Promise<unknown> {
  // Another site can't send this type without asking first, which nothing here answers.
  if (!/^application\/json\b/.test(request.headers['content-type'] ?? '')) throw new HttpError(415, 'JSON only');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch {
    throw new HttpError(400, 'Not JSON');
  }
}

export function createWebServer(options: WebServerOptions): WebServer {
  const stateDir = options.stateDir ?? getStateDir();
  const store = new ThreadStore(stateDir);
  const rightToken = tokenCheck(options.token);
  const clients = new Map<string, Client>();
  /** By file, the one used longest ago first. */
  const transcripts = new Map<string, Transcript>();
  let threads = new Map<string, StoredThread>();
  /** Each thread as the apps were last told, to tell them only what changed. */
  let told = new Map<string, string>();
  let toldShortcuts = '';
  let toldBots = '';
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

  /** Look at everything again and tell the apps what is different. */
  function update(): void {
    store.refresh();
    threads = store.list(status.statuses, options.botNames?.() ?? new Map());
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
      setInterval(update, THREADS_POLL_MS),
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
    const usage = () => (transcript?.usage ? { usage: transcript.usage } : {});
    const end = (): ItemsMessage => {
      const from = Math.max(0, feed.length - TAIL_ITEMS);
      return { key, conversation: id, from, items: feed.items(from), ...usage(), reset: true, ...(transcript?.missing ? { missing: true as const } : {}) };
    };
    // From here on nothing is awaited, so no item falls between the answer and what follows it.
    if (client && following && client.following === following && clients.get(client.id) === client) {
      const tell = (from: number) => send(client, 'items', feed.length - from > MAX_CHANGED_ITEMS
        ? end() : { key, conversation: id, from, items: feed.items(from), ...usage() } satisfies ItemsMessage);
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
      return { key, conversation: id, from, items: feed.items(from), ...usage() };
    }
    return end();
  }

  function feedOf(key: string, transcript: Transcript | undefined): ThreadFeed {
    const { botId } = threadOr404(key).info;
    return new ThreadFeed(transcript, store.saidIn(botId, key.slice(botId.length + 1)));
  }

  // ── Requests ───────────────────────────────────────────────────────────

  function events(request: http.IncomingMessage, response: http.ServerResponse, id: string): void {
    response.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    // Before this one is told of changes: it gets the whole list.
    update();
    const client: Client = { id, response };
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
    send(client, 'threads', { all: [...threads.values()].map((thread) => thread.info) } satisfies ThreadsMessage);
    send(client, 'shortcuts', readShortcuts(stateDir));
    send(client, 'bots', botsMessage());
  }

  function json(response: http.ServerResponse, data: unknown): void {
    response.writeHead(200, { ...HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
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

  async function handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (!isLocalHost(request.headers.host)) throw new HttpError(403, 'Open this on localhost');
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith('/api/')) {
      if (request.method !== 'GET') throw new HttpError(405, 'GET only');
      await page(response, url.pathname);
      return;
    }
    const site = request.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin') throw new HttpError(403, 'Only for the app itself');
    // A stream of events can't send a header, so that one request has it in its address.
    const given = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
      ?? (url.pathname === '/api/events' ? url.searchParams.get('token') : undefined);
    if (!rightToken(given)) throw new HttpError(401, 'Open the link that "telecoder web" printed');

    if (request.method === 'GET' && url.pathname === '/api/check') {
      response.writeHead(204, { ...HEADERS, 'Cache-Control': 'no-store' });
      response.end();
    } else if (request.method === 'GET' && url.pathname === '/api/events') {
      const id = url.searchParams.get('client') ?? '';
      if (!/^[\w-]{8,64}$/.test(id)) throw new HttpError(400, 'No client id');
      events(request, response, id);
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
      const asked = telegramSchema.safeParse(await readBody(request));
      if (!asked.success) throw new HttpError(400, 'Not a thread');
      const link = await withBot(asked.data.key, putInTelegram);
      update();
      json(response, { link } satisfies TelegramAnswer);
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
      json(response, { key, conversation, from, items: feedOf(key, transcript).items(from, before) } satisfies ItemsMessage);
    } else {
      throw new HttpError(404, 'Not found');
    }
  }

  const server = http.createServer((request, response) => {
    handle(request, response).catch((err: unknown) => {
      if (!(err instanceof HttpError)) logError(err);
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(err instanceof HttpError ? err.status : 500, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      response.end(err instanceof HttpError ? err.message : 'Something went wrong; the terminal has the details');
    });
  });

  return {
    server,
    close: async () => {
      for (const client of clients.values()) client.response.destroy();
      clients.clear();
      setLooking(false);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
