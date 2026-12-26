/**
 * Where a claude's pty runs: in the Claude host (host/claude-host.ts), which
 * keeps it going while this bot restarts, or in this process.
 *
 * The host is there when a launcher started this bot and the two speak the same
 * protocol. Otherwise, and once a host has crashed, claudes run in here and end
 * with the bot, as they do for a bot that runs on its own. The provider sees no
 * difference beyond `claudesOutliveRestart`.
 */

import * as net from 'net';
import { randomUUID } from 'crypto';
import { workerData } from 'worker_threads';
import { spawn } from 'node-pty';
import {
  HOST_PROTOCOL,
  readLines,
  sendLine,
  type BotMessage,
  type HostedPty,
  type HostMessage,
  type SpawnOptions,
} from '../host/protocol.js';
import { isClosing } from '../utils/closing.js';
import { handleIpcRequest, setIpcAddress, startIpcServer } from './ipc-server.js';
import { abandonRequest, forgetRequest, journalOf } from './open-requests.js';

interface Disposable { dispose(): void }

/** The part of node-pty's IPty the bot uses. */
export interface Pty {
  /** 0 for the moment it takes the host to start it. */
  readonly pid: number;
  write(data: string): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): Disposable;
  onExit(listener: (exit: { exitCode: number; signal?: number }) => void): Disposable;
}

/** A claude that was running before this bot started, with what the bot before it kept. */
export interface RunningClaude {
  pty: Pty;
  meta: unknown;
  screen: string;
}

const CONNECT_FOR_MS = 5_000;
const CONNECT_RETRY_MS = 100;
/** How long a connected host gets to answer; it has a screen per claude to write out. */
const WELCOME_MS = 10_000;

let connection: net.Socket | null = null;
let leaving = false;
let running: RunningClaude[] = [];
const hosted = new Map<string, HostPty>();
/** Requests from claudes that are being answered, to abort when the caller hangs up. */
const answering = new Map<string, AbortController>();

/** False when there is no host to tell. */
function post(message: BotMessage): boolean {
  if (!connection) return false;
  sendLine(connection, message);
  return true;
}

class HostPty implements Pty {
  pid = 0;
  private lastMeta = '';
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(exit: { exitCode: number; signal?: number }) => void>();

  /** What it wrote before anyone listened: a claude taken over waits for the bot to start up. */
  private unheard: string[] = [];
  private ended: { exitCode: number; signal?: number } | null = null;

  constructor(readonly id: string) {
    hosted.set(id, this);
  }

  write(data: string): void { post({ type: 'write', id: this.id, data }); }
  kill(signal?: string): void { post({ type: 'kill', id: this.id, signal }); }

  onData(listener: (data: string) => void): Disposable {
    this.dataListeners.add(listener);
    for (const data of this.unheard.splice(0)) listener(data);
    return { dispose: () => { this.dataListeners.delete(listener); } };
  }

  onExit(listener: (exit: { exitCode: number; signal?: number }) => void): Disposable {
    this.exitListeners.add(listener);
    const { ended } = this;
    if (ended) queueMicrotask(() => listener(ended));
    return { dispose: () => { this.exitListeners.delete(listener); } };
  }

  keep(meta: unknown): void {
    const text = JSON.stringify(meta);
    if (text === this.lastMeta) return;
    this.lastMeta = text;
    post({ type: 'meta', id: this.id, meta });
  }

  emitData(data: string): void {
    if (this.dataListeners.size === 0) this.unheard.push(data);
    for (const listener of [...this.dataListeners]) listener(data);
  }

  emitExit(exit: { exitCode: number; signal?: number }): void {
    if (!hosted.delete(this.id)) return;
    this.ended = exit;
    for (const listener of [...this.exitListeners]) listener(exit);
  }
}

function onHostMessage(message: HostMessage): void {
  switch (message.type) {
    case 'spawned': {
      const pty = hosted.get(message.id);
      if (pty) pty.pid = message.pid;
      break;
    }
    case 'data':
      hosted.get(message.id)?.emitData(message.data);
      break;
    case 'exit':
      if (message.error) console.error(`[ClaudeHost] claude didn't start: ${message.error}`);
      hosted.get(message.id)?.emitExit({ exitCode: message.exitCode, signal: message.signal });
      break;
    case 'request': {
      // The host keeps what isn't answered, for the next bot.
      if (isClosing()) break;
      const { request, path, headers, body } = message;
      const hangUp = new AbortController();
      answering.set(request, hangUp);
      void handleIpcRequest(path, headers, body, hangUp.signal, journalOf(request, path)).then((reply) => {
        answering.delete(request);
        const answered = post({ type: 'response', request, status: reply.status, body: JSON.stringify(reply.body) });
        if (reply.unclaimed) abandonRequest(request);
        // The next bot gets it again when the answer didn't reach the host.
        else if (answered || hangUp.signal.aborted) forgetRequest(request);
      });
      break;
    }
    case 'abort':
      answering.get(message.request)?.abort();
      answering.delete(message.request);
      break;
  }
}

function takeOver(ptys: HostedPty[]): void {
  running = ptys.map(({ id, pid, meta, screen }) => {
    const pty = new HostPty(id);
    pty.pid = pid;
    return { pty, meta, screen };
  });
}

/** The host is gone, and every claude in it. This bot's next ones run in here. */
function onHostGone(): void {
  connection = null;
  if (leaving) return;
  console.error('[ClaudeHost] lost the Claude host — claudes run in the bot itself until it restarts');
  for (const hangUp of answering.values()) hangUp.abort();
  answering.clear();
  void startIpcServer().catch((err) => console.error('[ClaudeHost] no hook server:', err));
  for (const pty of [...hosted.values()]) pty.emitExit({ exitCode: -1 });
}

function openSocket(file: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(file);
    socket.once('connect', () => { socket.off('error', reject); resolve(socket); });
    socket.once('error', reject);
  });
}

async function reach(file: string): Promise<net.Socket | null> {
  const deadline = Date.now() + CONNECT_FOR_MS;
  for (;;) {
    try {
      return await openSocket(file);
    } catch {
      // It may still be starting: the launcher starts it along with the bots.
      if (Date.now() >= deadline) return null;
      await new Promise((r) => setTimeout(r, CONNECT_RETRY_MS));
    }
  }
}

/**
 * Connect to the launcher's Claude host. False when there is none to use, and
 * the bot runs its own claudes. Once true, `runningClaudes` has those that were
 * already going, and `takeRequests` has to follow.
 */
export async function connectClaudeHost(
  botId: string,
  file: unknown = (workerData as { claudeHostSocket?: unknown } | null)?.claudeHostSocket,
): Promise<boolean> {
  if (typeof file !== 'string') return false;
  const socket = await reach(file);
  if (!socket) {
    console.warn('[ClaudeHost] not reachable — claudes run in the bot itself and end when it restarts');
    return false;
  }
  leaving = false;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (connected: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!connected) {
        console.warn('[ClaudeHost] not usable — claudes run in the bot itself and end when it restarts');
        socket.destroy();
      }
      resolve(connected);
    };
    const timer = setTimeout(() => settle(false), WELCOME_MS);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      if (connection === socket) onHostGone();
      else settle(false);
    });
    readLines<HostMessage>(socket, (message) => {
      if (message.type === 'welcome') {
        if (settled) return;
        connection = socket;
        setIpcAddress(message.port, message.token);
        takeOver(message.ptys);
        settle(true);
      } else if (message.type === 'refused') {
        console.warn(`[ClaudeHost] speaks protocol ${message.protocol}, this build ${HOST_PROTOCOL}: restart the launcher to match them`);
        settle(false);
      } else if (connection === socket) {
        onHostMessage(message);
      }
    });
    sendLine(socket, { type: 'hello', protocol: HOST_PROTOCOL, bot: botId });
  });
}

/**
 * Whether the claudes keep running when this bot restarts. That still goes once it
 * has left them to the next one, which then goes on with what this one had going.
 */
export function claudesOutliveRestart(): boolean {
  return connection !== null || leaving;
}

/** The claudes that were running when this bot connected. Once: whoever asks takes them over. */
export function runningClaudes(): RunningClaude[] {
  const taken = running;
  running = [];
  return taken;
}

/** Everything a claude's hooks could ask about is in place: let their requests come. */
export function takeRequests(): void {
  post({ type: 'ready' });
}

/** Have the host keep `meta` with this claude, for the bot after this one. Nothing to do for one in this process. */
export function keepWithClaude(pty: Pty, meta: unknown): void {
  if (pty instanceof HostPty) pty.keep(meta);
}

/** Leave the host with the claudes running, once everything said to it has been sent. */
export async function leaveClaudeHost(): Promise<void> {
  const socket = connection;
  if (!socket) return;
  leaving = true;
  connection = null;
  await new Promise<void>((resolve) => {
    socket.once('close', () => resolve());
    socket.end();
  });
}

export function spawnPty(file: string, args: string[], options: SpawnOptions): Pty {
  if (!connection) return spawn(file, args, options);
  const pty = new HostPty(randomUUID());
  post({ type: 'spawn', id: pty.id, file, args, options });
  return pty;
}
