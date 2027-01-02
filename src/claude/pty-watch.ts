/**
 * Lets `telecoder watch` look at a running claude's screen.
 *
 * Each chat's claude draws its screen into a terminal that exists
 * only in this process. This module serves those screens, read-only, over a
 * Unix socket: a watcher gets the screen as it is now and then everything
 * claude writes after it. Nothing a watcher sends reaches that terminal.
 *
 * The socket is `~/.telecoder/watch/<bot username>.sock`, one per bot (several
 * bots can share a process, as worker threads), in a directory only the owner
 * can enter. So only the user the bot runs as can watch, which is the user who
 * can already read every transcript.
 *
 * Protocol: one JSON object per line.
 *   → {"op":"list"}            ← {"type":"sessions","bot":…,"sessions":[…]}
 *   → {"op":"watch","key":…}   ← {"type":"screen","key","cols","rows","data"}
 *                              ← {"type":"data","data"} …
 *                              ← {"type":"end"}            (claude exited)
 *                              ← {"type":"error","message"}
 *   → {"op":"status"}          ← {"type":"status","bot","botId","threads":[…],"unjudged"}, and again on every change
 *   → {"op":"judge"}           ← {"type":"judged","ok"}, once Haiku has read the finished threads
 *
 *   → {"op":"send","id","key","text"}
 *                              ← {"type":"sent","id","as"} or {"type":"refused","id","message","later"}
 *                              ← {"type":"handled","id"}, once the turn it started is over
 *   → {"op":"tap","id","key","message","data"}
 *                              ← {"type":"tapped","id","text"} or {"type":"refused",…}
 *   → {"op":"commands","id","key"}
 *                              ← {"type":"commands","id","commands":[…],"partial"} or {"type":"refused",…}
 *
 * From `status` on they are for `telecoder web`: how each thread is doing, with the
 * questions it asks, what the user types there, which goes the way of a message
 * from Telegram (bot/web-messages.ts), and the buttons they press
 * (bot/web-taps.ts), and the slash commands there are to type (bot/web-commands.ts). `status` can name the threads that somebody has open, with
 * "open":[keys], and gets "details" of those.
 */

import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import type headless from '@xterm/headless';
import type { MessageEntity } from 'grammy/types';
import { getStateDir } from '../utils/json-store.js';
import type { DescribedCommand } from './described-commands.js';
import { screenSnapshot } from './screen-render.js';

export const WATCH_DIR_NAME = 'watch';

/** A watcher this far behind is dropped rather than buffered for without end. */
const MAX_BACKLOG_BYTES = 8 * 1024 * 1024;

/** The longest request is a message, as long as the web server lets one be. */
const MAX_REQUEST_CHARS = 512 * 1024;

/** How often the threads' status is looked at while somebody follows it. */
const STATUS_POLL_MS = 500;
/** How many threads one follower can have open. */
const MAX_OPEN = 50;

export interface WatchSessionInfo {
  /** The bot's session key: chat id, or chat id and thread id. */
  key: string;
  cwd: string;
  cols: number;
  rows: number;
  startedAt: number;
  lastActiveAt: number;
}

/** Something Claude asks with buttons, as its message in Telegram has it. */
export interface ThreadQuestion {
  /** Of that message. */
  id: number;
  text: string;
  entities?: MessageEntity[];
  rows: { text: string; data: string }[][];
  /** The plan it asks to approve, in Markdown. */
  plan?: string;
}

/** What only the bot knows of a thread that somebody has open. */
export interface ThreadDetails {
  /** What the user picked for it, if anything. */
  effort?: string;
  model?: string;
  /** It goes through Claude Code Router, so the model's name is only what that was asked for. */
  ccr?: true;
  /** What runs in the background: agents and commands, monitors, and processes of the terminal. */
  tasks?: number;
  monitors?: number;
  shells?: number;
  /** The next prompt Claude Code suggests. */
  suggestion?: string;
}

/** How a thread is doing. One that isn't listed is idle, and nobody has looked at whether it is finished. */
export interface ThreadStatus {
  /** The bot's session key. */
  key: string;
  state: 'waiting' | 'working' | 'asks' | 'open' | 'done';
  detail?: string;
  /** What still goes on while it is the user's turn, for `waiting` and `asks`. */
  meanwhile?: 'working' | 'background task';
  /** When the wait started. */
  since?: number;
  /** For a finished one: the words of the last reply that the user is to act on, if any, as Haiku quotes them. */
  quote?: string;
  questions?: ThreadQuestion[];
}

export interface StatusSource {
  botId: string;
  /** `unjudged` counts the finished threads that `judge` would look at. */
  read: () => { threads: ThreadStatus[]; unjudged: number };
  judge: () => Promise<boolean>;
  details?: (key: string) => ThreadDetails;
}

/** Something the user typed in the web app. `id` is the app's own, the same when it sends one again. */
export interface WebMessage {
  id: string;
  key: string;
  text: string;
}

export interface WebMessageTaken {
  /** What it is: something for Claude, the answer to an open question, or a command of the bot's, answered in Telegram. */
  as: 'prompt' | 'answer' | 'command';
  handled: Promise<void>;
}

/** A button pressed in the web app. */
export interface WebTap {
  key: string;
  /** The question's message in Telegram. */
  message: number;
  data: string;
}

export interface WebTapDone {
  /** What the button says to that. */
  text?: string;
  handled: Promise<void>;
}

/** Turns a press down by throwing what to tell the user. */
export type WebTapTaker = (tap: WebTap) => Promise<WebTapDone>;

/** Thrown for a message that can go in a moment, when there is a bot again. */
export class NotNowError extends Error {}

/** Turns a message down by throwing what to tell the user. */
export type WebMessageTaker = (message: WebMessage) => Promise<WebMessageTaken>;

/** The slash commands that work in a thread. */
export interface CommandList {
  commands: DescribedCommand[];
  /** Claude Code's aren't all there: it didn't say in time. */
  partial?: true;
}

export type CommandLister = (key: string) => Promise<CommandList>;

/** Threads that start in the web app, what puts one in Telegram, and what brings back a deleted one. */
export interface WebThreads {
  /** Start one like the thread `key` is, with this message. Resolves with the key of the new one. */
  start: (message: WebMessage) => Promise<WebMessageTaken & { key: string }>;
  /** Resolves to a link to the thread. */
  putInTelegram: (key: string) => Promise<string>;
  /** Bring a deleted thread back. Rejects with what to tell the user. */
  restore: (key: string) => Promise<void>;
}

interface Watcher {
  socket: net.Socket;
  /** Output that arrived before the snapshot was taken; null once live. */
  pending: string[] | null;
}

interface Watched {
  info: WatchSessionInfo;
  xterm: headless.Terminal;
  watchers: Set<Watcher>;
}

const watched = new Map<string, Watched>();
const byTerm = new WeakMap<headless.Terminal, Watched>();
let server: net.Server | null = null;
let socketPath: string | null = null;
let botName = '';
let statusSource: StatusSource | null = null;
let messageTaker: WebMessageTaker | null = null;
let tapTaker: WebTapTaker | null = null;
let webThreads: WebThreads | null = null;
let commandLister: CommandLister | null = null;
let putOffListener: ((key: string) => void) | null = null;
/** Who follows the status, what each was last told, and which threads they have open. */
const statusFollowers = new Map<net.Socket, { told: string; open: string[] }>();
let statusTimer: NodeJS.Timeout | null = null;

export function getWatchDir(): string {
  return path.join(getStateDir(), WATCH_DIR_NAME);
}

function send(socket: net.Socket, message: Record<string, unknown>): void {
  if (socket.destroyed) return;
  if (socket.writableLength > MAX_BACKLOG_BYTES) {
    socket.destroy();
    return;
  }
  socket.write(`${JSON.stringify(message)}\n`);
}

/** A claude has started: its screen can be watched from now on. */
export function watchRegister(key: string, cwd: string, xterm: headless.Terminal): void {
  watchUnregister(key);
  const now = Date.now();
  const entry: Watched = {
    info: { key, cwd, cols: xterm.cols, rows: xterm.rows, startedAt: now, lastActiveAt: now },
    xterm,
    watchers: new Set(),
  };
  watched.set(key, entry);
  byTerm.set(xterm, entry);
}

/**
 * Output from the claude that draws into `xterm`. Call it right after the same
 * chunk went into that xterm, so a snapshot and the chunks after it line up.
 */
export function watchData(xterm: headless.Terminal, chunk: string): void {
  // Not found for a claude replaced at its key (/clear) that still writes as it exits.
  const entry = byTerm.get(xterm);
  if (!entry) return;
  entry.info.lastActiveAt = Date.now();
  for (const watcher of entry.watchers) {
    if (watcher.pending) watcher.pending.push(chunk);
    else send(watcher.socket, { type: 'data', data: chunk });
  }
}

/** `key`'s claude is gone. With `xterm`, only if it is still that one. */
export function watchUnregister(key: string, xterm?: headless.Terminal): void {
  const entry = watched.get(key);
  if (!entry || (xterm && entry.xterm !== xterm)) return;
  watched.delete(key);
  byTerm.delete(entry.xterm);
  for (const watcher of entry.watchers) send(watcher.socket, { type: 'end' });
  entry.watchers.clear();
}

function subscribe(socket: net.Socket, key: string): Watcher | null {
  const entry = watched.get(key);
  if (!entry) {
    send(socket, { type: 'error', message: 'No such session.' });
    return null;
  }
  const watcher: Watcher = { socket, pending: [] };
  entry.watchers.add(watcher);
  // xterm parses what it is given a little later. An empty write's callback
  // runs once everything given before it is on the screen, so the snapshot
  // holds exactly the output up to here, and `pending` everything after.
  entry.xterm.write('', () => {
    if (!entry.watchers.has(watcher)) return;
    send(socket, {
      type: 'screen',
      key,
      cols: entry.xterm.cols,
      rows: entry.xterm.rows,
      data: screenSnapshot(entry.xterm),
    });
    for (const chunk of watcher.pending ?? []) send(socket, { type: 'data', data: chunk });
    watcher.pending = null;
  });
  return watcher;
}

function unsubscribe(watcher: Watcher | null): void {
  if (!watcher) return;
  for (const entry of watched.values()) entry.watchers.delete(watcher);
}

/** Where the threads' status comes from. Without it, `status` is an unknown request. */
export function setStatusSource(source: StatusSource | null): void {
  statusSource = source;
}

/** Who gets what is typed in the web app. Until it is set, the bot is starting and takes nothing. */
export function setMessageTaker(taker: WebMessageTaker | null): void {
  messageTaker = taker;
}

/** Who gets the buttons pressed in the web app. */
export function setTapTaker(taker: WebTapTaker | null): void {
  tapTaker = taker;
}

/** Who sees to threads that start in the web app. */
export function setWebThreads(threads: WebThreads | null): void {
  webThreads = threads;
}

/** Who knows which slash commands there are. */
export function setCommandLister(lister: CommandLister | null): void {
  commandLister = lister;
}

/** Who wants to know that the user put off what a thread waits on, or brought it back (put-off.ts). */
export function setPutOffListener(listener: ((key: string) => void) | null): void {
  putOffListener = listener;
}

async function listCommands(socket: net.Socket, id: string, key: string): Promise<void> {
  try {
    if (!commandLister) throw new NotNowError('The bot is starting.');
    send(socket, { type: 'commands', id, ...await commandLister(key) });
  } catch (err) {
    send(socket, { type: 'refused', id, message: err instanceof Error ? err.message : 'It went wrong.', later: err instanceof NotNowError });
  }
}

async function putInTelegram(socket: net.Socket, id: string, key: string): Promise<void> {
  try {
    if (!webThreads) throw new NotNowError('The bot is starting.');
    send(socket, { type: 'placed', id, url: await webThreads.putInTelegram(key) });
  } catch (err) {
    send(socket, { type: 'refused', id, message: err instanceof Error ? err.message : 'It went wrong.', later: err instanceof NotNowError });
  }
}

async function restore(socket: net.Socket, id: string, key: string): Promise<void> {
  try {
    if (!webThreads) throw new NotNowError('The bot is starting.');
    await webThreads.restore(key);
    send(socket, { type: 'restored', id });
  } catch (err) {
    send(socket, { type: 'refused', id, message: err instanceof Error ? err.message : 'It went wrong.', later: err instanceof NotNowError });
  }
}

async function takeTap(socket: net.Socket, id: string, tap: WebTap): Promise<void> {
  if (!tapTaker) {
    send(socket, { type: 'refused', id, message: 'The bot is starting.', later: true });
    return;
  }
  try {
    const { text, handled } = await tapTaker(tap);
    send(socket, { type: 'tapped', id, text });
    tellStatus();
    await handled;
    tellStatus();
  } catch (err) {
    send(socket, { type: 'refused', id, message: err instanceof Error ? err.message : 'It went wrong.', later: err instanceof NotNowError });
  }
}

async function takeMessage(socket: net.Socket, { id, key, text }: WebMessage, taker: WebThreads['start'] | WebMessageTaker | null | undefined): Promise<void> {
  if (!taker) {
    send(socket, { type: 'refused', id, message: 'The bot is starting.', later: true });
    return;
  }
  try {
    const taken = await taker({ id, key, text });
    const { as, handled } = taken;
    send(socket, { type: 'sent', id, as, ...('key' in taken ? { key: taken.key } : {}) });
    await handled;
    send(socket, { type: 'handled', id });
  } catch (err) {
    send(socket, { type: 'refused', id, message: err instanceof Error ? err.message : 'It went wrong.', later: err instanceof NotNowError });
  }
}

function tellStatus(): void {
  if (!statusSource) return;
  let status: ReturnType<StatusSource['read']>;
  try {
    status = statusSource.read();
  } catch (err) {
    console.debug('[Watch] Could not read the threads\' status:', err instanceof Error ? err.message : err);
    return;
  }
  const details = new Map<string, ThreadDetails | undefined>();
  for (const [socket, follower] of statusFollowers) {
    for (const key of follower.open) if (!details.has(key)) details.set(key, detailsOf(key));
    const mine = follower.open.length > 0 ? { details: Object.fromEntries(follower.open.map((key) => [key, details.get(key)])) } : {};
    const now = JSON.stringify({ ...status, ...mine });
    if (follower.told === now) continue;
    follower.told = now;
    send(socket, { type: 'status', bot: botName, botId: statusSource.botId, ...status, ...mine });
  }
}

function detailsOf(key: string): ThreadDetails | undefined {
  try {
    return statusSource?.details?.(key);
  } catch (err) {
    console.debug('[Watch] Could not read what a thread is on:', err instanceof Error ? err.message : err);
    return undefined;
  }
}

/** Looked at on a timer, and only while followed: what makes up a status is kept in half a dozen places. */
function followStatus(socket: net.Socket, open: string[]): void {
  statusFollowers.set(socket, { told: '', open });
  tellStatus();
  if (statusTimer) return;
  statusTimer = setInterval(tellStatus, STATUS_POLL_MS);
  statusTimer.unref();
}

/** One at a time: whoever asks while Haiku is reading gets that answer. */
let judging: Promise<boolean> | null = null;

async function judge(socket: net.Socket): Promise<void> {
  judging ??= statusSource!.judge().catch(() => false).finally(() => { judging = null; });
  const ok = await judging;
  tellStatus();
  send(socket, { type: 'judged', ok });
}

function unfollowStatus(socket: net.Socket): void {
  statusFollowers.delete(socket);
  if (statusFollowers.size > 0 || !statusTimer) return;
  clearInterval(statusTimer);
  statusTimer = null;
}

function onConnection(socket: net.Socket): void {
  let buffered = '';
  let watcher: Watcher | null = null;
  socket.setEncoding('utf8');
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    unsubscribe(watcher);
    unfollowStatus(socket);
  });
  socket.on('data', (data: string) => {
    buffered += data;
    if (buffered.length > MAX_REQUEST_CHARS) {
      socket.destroy();
      return;
    }
    let newline: number;
    while ((newline = buffered.indexOf('\n')) !== -1) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      let request: { op?: unknown; key?: unknown; id?: unknown; text?: unknown; message?: unknown; data?: unknown; open?: unknown };
      try {
        request = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      if (request?.op === 'list') {
        send(socket, { type: 'sessions', bot: botName, sessions: [...watched.values()].map((e) => e.info) });
      } else if (request?.op === 'watch' && typeof request.key === 'string') {
        unsubscribe(watcher);
        watcher = subscribe(socket, request.key);
      } else if (request?.op === 'status' && statusSource) {
        followStatus(socket, Array.isArray(request.open) ? request.open.filter((key) => typeof key === 'string').slice(0, MAX_OPEN) : []);
      } else if (request?.op === 'judge' && statusSource) {
        void judge(socket);
      } else if ((request?.op === 'send' || request?.op === 'start') && typeof request.id === 'string' && typeof request.key === 'string' && typeof request.text === 'string') {
        void takeMessage(socket, { id: request.id, key: request.key, text: request.text }, request.op === 'send' ? messageTaker : webThreads?.start);
      } else if (request?.op === 'telegram' && typeof request.id === 'string' && typeof request.key === 'string') {
        void putInTelegram(socket, request.id, request.key);
      } else if (request?.op === 'restore' && typeof request.id === 'string' && typeof request.key === 'string') {
        void restore(socket, request.id, request.key);
      } else if (request?.op === 'commands' && typeof request.id === 'string' && typeof request.key === 'string') {
        void listCommands(socket, request.id, request.key);
      } else if (request?.op === 'put-off' && typeof request.key === 'string') {
        putOffListener?.(request.key);
        send(socket, { type: 'noted' });
      } else if (request?.op === 'tap' && typeof request.id === 'string' && typeof request.key === 'string'
        && typeof request.message === 'number' && typeof request.data === 'string') {
        void takeTap(socket, request.id, { key: request.key, message: request.message, data: request.data });
      } else {
        send(socket, { type: 'error', message: 'Unknown request.' });
      }
    }
  });
}

/**
 * Start serving this process's claude screens. `name` is the bot's username,
 * shown to a watcher choosing between several bots.
 */
export async function startWatchServer(name: string, dir: string = getWatchDir()): Promise<string | null> {
  if (server) return socketPath;
  botName = name;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, `${name.replace(/[^A-Za-z0-9_-]/g, '_') || 'bot'}.sock`);
  // One left by an earlier run of this bot: nothing listens on it any more.
  try { fs.unlinkSync(file); } catch { /* not there */ }

  const created = net.createServer(onConnection);
  await new Promise<void>((resolve, reject) => {
    created.once('error', reject);
    created.listen(file, () => {
      created.off('error', reject);
      resolve();
    });
  });
  fs.chmodSync(file, 0o600);
  // The socket must not keep a stopping bot alive.
  created.unref();
  server = created;
  socketPath = file;
  return file;
}

export function stopWatchServer(): void {
  for (const key of [...watched.keys()]) watchUnregister(key);
  for (const socket of [...statusFollowers.keys()]) {
    unfollowStatus(socket);
    socket.destroy();
  }
  server?.close();
  server = null;
  if (socketPath) {
    try { fs.unlinkSync(socketPath); } catch { /* already gone */ }
  }
  socketPath = null;
}
