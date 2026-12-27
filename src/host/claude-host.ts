/**
 * The Claude host: the process every bot's claudes run in, so that a bot can
 * restart without ending them.
 *
 * It is small on purpose. Whatever is in here only changes when the launcher
 * restarts, and that ends every claude. So it knows nothing about Telegram,
 * turns or what is on a screen. It does three things for the bots, which
 * connect over a Unix socket (protocol.ts):
 *
 *  - It owns the ptys: starts claudes, passes keys and output through, and
 *    keeps each one's screen for a bot that comes back.
 *  - It owns the address the claudes' hooks and MCP servers call. Port and
 *    token are fixed when a claude starts, so they can't be the bot's, which
 *    would take them along when it restarts. A call that comes while its bot is
 *    away is held until the bot is back: the permission gate would otherwise
 *    refuse every tool meanwhile.
 *  - It keeps what a bot wants to remember about each claude (`meta`), unread.
 *
 * The launcher starts it and it ends with the launcher (host-process.ts). A bot
 * that stays away for ORPHAN_MS has its claudes ended.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { spawn, type IPty } from 'node-pty';
import headless from '@xterm/headless';
import { screenSnapshot } from '../claude/screen-render.js';
import { guardLogOutput } from '../utils/log-output.js';
import {
  HOST_PROTOCOL,
  readLines,
  sendLine,
  type BotMessage,
  type HostMessage,
  type HostedPty,
  type LauncherMessage,
} from './protocol.js';

/** Longer than the launcher ever waits between two tries at starting a bot (5 minutes, in a Telegram outage). */
const ORPHAN_MS = 15 * 60_000;
/** How long a claude gets to exit after a hangup before it is killed outright. */
const KILL_AFTER_MS = 30_000;
/** The same when the host itself is stopping, which something is waiting for. */
const STOP_WAIT_MS = 5_000;

const TOKEN_HEADER = 'x-telecoder-token';
const PASSED_HEADERS = ['x-telecoder-session-id'];

interface Pty {
  id: string;
  term: IPty;
  xterm: headless.Terminal;
  meta: unknown;
  /** Asked to exit: not offered to a bot that connects. */
  ending: boolean;
  /** Output since a snapshot was asked for, until the bot has been sent it. */
  pending: string[] | null;
}

interface HeldRequest {
  id: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  /** Null once the caller hung up. */
  res: http.ServerResponse | null;
}

interface Bot {
  id: string;
  token: string;
  socket: net.Socket | null;
  /** The bot takes requests: it said so after taking over its claudes. */
  ready: boolean;
  /** The bot has the screens, so output goes to it as it comes. */
  live: boolean;
  ptys: Map<string, Pty>;
  /** Requests not answered yet, oldest first. Those a bot left unanswered go to its successor. */
  requests: Map<string, HeldRequest>;
  orphanTimer: NodeJS.Timeout | null;
}

const bots = new Map<string, Bot>();
let port = 0;
let stopping = false;

const log = (text: string): void => console.log(`[ClaudeHost] ${text}`);

function send(bot: Bot, message: HostMessage): void {
  if (bot.socket) sendLine(bot.socket, message);
}

// ---------------------------------------------------------------------------
// Ptys
// ---------------------------------------------------------------------------

function startPty(bot: Bot, message: Extract<BotMessage, { type: 'spawn' }>): void {
  const { id, file, args, options } = message;
  let term: IPty;
  try {
    if (stopping) throw new Error('the Claude host is stopping');
    term = spawn(file, args, options);
  } catch (err) {
    send(bot, { type: 'exit', id, exitCode: -1, error: err instanceof Error ? err.message : String(err) });
    return;
  }
  const xterm = new headless.Terminal({ cols: options.cols, rows: options.rows, scrollback: 0, allowProposedApi: true });
  const pty: Pty = { id, term, xterm, meta: null, ending: false, pending: null };
  bot.ptys.set(id, pty);
  send(bot, { type: 'spawned', id, pid: term.pid });

  term.onData((data) => {
    xterm.write(data);
    if (pty.pending) pty.pending.push(data);
    else if (bot.live) send(bot, { type: 'data', id, data });
  });
  term.onExit(({ exitCode, signal }) => {
    bot.ptys.delete(id);
    send(bot, { type: 'exit', id, exitCode, signal });
  });
}

function endPty(bot: Bot, pty: Pty, signal?: string): void {
  try { pty.term.kill(signal); } catch { /* already gone */ }
  if (pty.ending) return;
  pty.ending = true;
  setTimeout(() => {
    if (!bot.ptys.has(pty.id)) return;
    log(`claude (pid ${pty.term.pid}) still running ${KILL_AFTER_MS / 1000}s after hangup, killing it`);
    try { pty.term.kill('SIGKILL'); } catch { /* already gone */ }
  }, KILL_AFTER_MS).unref();
}

function endAll(bot: Bot, why: string): void {
  if (bot.ptys.size > 0) log(`ending ${bot.ptys.size} claude(s) of bot ${bot.id}: ${why}`);
  for (const pty of bot.ptys.values()) endPty(bot, pty);
}

// ---------------------------------------------------------------------------
// Bots
// ---------------------------------------------------------------------------

function onConnection(socket: net.Socket): void {
  let bot: Bot | null = null;
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    if (bot && bot.socket === socket) botLeft(bot);
  });
  readLines<BotMessage>(socket, (message) => {
    if (message.type === 'hello') {
      if (bot) return;
      if (message.protocol !== HOST_PROTOCOL) {
        // It will run its claudes itself. Those it left here would sit on the
        // same conversations.
        const known = bots.get(message.bot);
        if (known) endAll(known, `it speaks protocol ${message.protocol}, this host ${HOST_PROTOCOL}`);
        sendLine(socket, { type: 'refused', protocol: HOST_PROTOCOL });
        socket.end();
        return;
      }
      bot = botArrived(message.bot, socket);
      return;
    }
    // A predecessor that hasn't quite gone has no say any more.
    if (!bot || bot.socket !== socket) return;
    onBotMessage(bot, message);
  });
}

function botArrived(id: string, socket: net.Socket): Bot {
  let bot = bots.get(id);
  if (!bot) {
    bot = {
      id,
      token: randomBytes(32).toString('hex'),
      socket: null,
      ready: false,
      live: false,
      ptys: new Map(),
      requests: new Map(),
      orphanTimer: null,
    };
    bots.set(id, bot);
  }
  bot.socket?.destroy();
  bot.socket = socket;
  bot.ready = false;
  bot.live = false;
  if (bot.orphanTimer) clearTimeout(bot.orphanTimer);
  bot.orphanTimer = null;
  void welcome(bot, socket);
  return bot;
}

async function welcome(bot: Bot, socket: net.Socket): Promise<void> {
  const ptys = [...bot.ptys.values()].filter((pty) => !pty.ending);
  const hosted: HostedPty[] = await Promise.all(ptys.map((pty) => new Promise<HostedPty>((resolve) => {
    pty.pending = [];
    // xterm parses what it is given a little later. An empty write's callback
    // runs once everything before it is on the screen, so the snapshot holds
    // exactly the output up to here, and `pending` everything after.
    pty.xterm.write('', () => {
      resolve({ id: pty.id, pid: pty.term.pid, meta: pty.meta, screen: screenSnapshot(pty.xterm) });
    });
  })));
  // Superseded by another connection, which asked for snapshots of its own.
  if (bot.socket !== socket) return;
  send(bot, { type: 'welcome', protocol: HOST_PROTOCOL, port, token: bot.token, ptys: hosted });
  for (const pty of ptys) {
    for (const data of pty.pending ?? []) send(bot, { type: 'data', id: pty.id, data });
    pty.pending = null;
    if (!bot.ptys.has(pty.id)) send(bot, { type: 'exit', id: pty.id, exitCode: 0 });
  }
  bot.live = true;
  log(`bot ${bot.id} connected${hosted.length ? `, ${hosted.length} claude(s) still running` : ''}`);
}

function botLeft(bot: Bot): void {
  bot.socket = null;
  bot.ready = false;
  bot.live = false;
  if (stopping) return;
  if (bot.ptys.size > 0) log(`bot ${bot.id} disconnected, keeping its ${bot.ptys.size} claude(s)`);
  bot.orphanTimer = setTimeout(() => forgetBot(bot, `it has been away for ${ORPHAN_MS / 60_000} minutes`), ORPHAN_MS);
  bot.orphanTimer.unref();
}

/** End what is left of a bot that isn't there. Its entry stays until the last claude is gone. */
function forgetBot(bot: Bot, why: string): void {
  if (bot.socket) return;
  endAll(bot, why);
  for (const request of bot.requests.values()) request.res?.destroy();
  bot.requests.clear();
}

function onBotMessage(bot: Bot, message: BotMessage): void {
  if (message.type === 'spawn') {
    startPty(bot, message);
  } else if (message.type === 'ready') {
    bot.ready = true;
    for (const request of bot.requests.values()) forward(bot, request);
  } else if (message.type === 'response') {
    const request = bot.requests.get(message.request);
    if (!request) return;
    bot.requests.delete(request.id);
    answer(request.res, message.status, message.body);
  } else if (message.type === 'write' || message.type === 'kill' || message.type === 'meta') {
    const pty = bot.ptys.get(message.id);
    if (!pty) return;
    if (message.type === 'meta') pty.meta = message.meta;
    else if (message.type === 'kill') endPty(bot, pty, message.signal);
    else {
      try { pty.term.write(message.data); } catch { /* exiting */ }
    }
  }
}

// ---------------------------------------------------------------------------
// The claudes' hooks and MCP servers
// ---------------------------------------------------------------------------

function answer(res: http.ServerResponse | null, status: number, body: string): void {
  if (!res || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

function forward(bot: Bot, { id, path: route, headers, body }: HeldRequest): void {
  send(bot, { type: 'request', request: id, path: route, headers, body });
}

function botForToken(presented: unknown): Bot | undefined {
  if (typeof presented !== 'string') return undefined;
  const given = Buffer.from(presented);
  return [...bots.values()].find((bot) => {
    const expected = Buffer.from(bot.token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/**
 * Whether a request still matters once its caller has hung up. A hook that only
 * reports does: its curl gives up after a few seconds, and what it reported (a
 * background task's id, a wake-up) happened all the same. The permission gate
 * and a tool's answer have nobody left to go to.
 */
function outlivesCaller(route: string): boolean {
  return route.startsWith('/hook/') && route !== '/hook/preToolUse';
}

const server = http.createServer((req, res) => {
  const bot = botForToken(req.headers[TOKEN_HEADER]);
  if (!bot) {
    req.resume();
    answer(res, 401, JSON.stringify({ error: 'unauthorized' }));
    return;
  }
  if (req.method !== 'POST') {
    req.resume();
    answer(res, 405, JSON.stringify({ error: 'method not allowed' }));
    return;
  }
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const headers: Record<string, string> = {};
    for (const name of PASSED_HEADERS) {
      const value = req.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    const request: HeldRequest = {
      id: randomUUID(),
      path: (req.url || '/').split('?')[0],
      headers,
      body: Buffer.concat(chunks).toString('utf8'),
      res,
    };
    bot.requests.set(request.id, request);
    res.on('close', () => {
      if (res.writableFinished || !bot.requests.has(request.id)) return;
      request.res = null;
      if (outlivesCaller(request.path)) return;
      bot.requests.delete(request.id);
      if (bot.ready) send(bot, { type: 'abort', request: request.id });
    });
    if (bot.ready) forward(bot, request);
  });
});
// A question to the user holds its request open for as long as it takes.
server.requestTimeout = 0;
server.headersTimeout = 0;

// ---------------------------------------------------------------------------
// Start and stop
// ---------------------------------------------------------------------------

async function stop(why: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  const all = [...bots.values()];
  const running = () => all.flatMap((bot) => [...bot.ptys.values()]);
  if (running().length > 0) log(`${why}: ending ${running().length} claude(s)`);
  for (const bot of all) for (const pty of bot.ptys.values()) endPty(bot, pty);
  const deadline = Date.now() + STOP_WAIT_MS;
  while (running().length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  for (const pty of running()) {
    log(`claude (pid ${pty.term.pid}) still running ${STOP_WAIT_MS / 1000}s after hangup, killing it`);
    try { pty.term.kill('SIGKILL'); } catch { /* already gone */ }
  }
  try { fs.unlinkSync(socketPath); } catch { /* never listened, or gone */ }
  process.exit(0);
}

guardLogOutput(console);

const socketPath = process.argv[2];
if (!socketPath || !process.send) {
  console.error('claude-host is started by the TeleCoder launcher');
  process.exit(1);
}

process.on('message', (message: LauncherMessage) => {
  if (message?.type === 'stop') void stop('stopping');
  else if (message?.type === 'release') {
    const bot = bots.get(message.bot);
    // Its worker has exited, but the socket's close may still be on its way.
    if (bot) setTimeout(() => forgetBot(bot, 'the launcher no longer runs it'), 1_000).unref();
  }
});
// The launcher is gone, however it went.
process.on('disconnect', () => void stop('the launcher is gone'));
// pm2, systemd and Ctrl+C signal the launcher's whole process tree. The
// launcher stops this process once its bots are down; going first would look
// to them as if every claude had crashed.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => {});
process.on('uncaughtException', (err) => {
  console.error('[ClaudeHost] uncaught exception:', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[ClaudeHost] unhandled rejection:', err);
});

fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
fs.chmodSync(path.dirname(socketPath), 0o700);
try { fs.unlinkSync(socketPath); } catch { /* not there */ }

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('no address for the hook server');
  port = address.port;
  net.createServer(onConnection).listen(socketPath, () => {
    fs.chmodSync(socketPath, 0o600);
    log(`ready (pid ${process.pid}, hooks on 127.0.0.1:${port})`);
  });
});
