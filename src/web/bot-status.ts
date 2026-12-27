/**
 * What the running bots' threads are doing, from each bot's watch socket
 * (claude/pty-watch.ts). A bot that restarts is found again by itself.
 */

import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import type { ThreadStatus } from '../claude/pty-watch.js';

const LOOK_MS = 2000;
/** A status is a few lines. More than this without a newline is something else. */
const MAX_LINE = 4 * 1024 * 1024;

export interface BotStatus {
  username: string;
  threads: Map<string, ThreadStatus>;
}

export class BotStatusReader {
  /** By bot id. */
  readonly statuses = new Map<string, BotStatus>();
  private readonly sockets = new Map<string, net.Socket>();
  /** Bots that answered that they don't know the question: they run an older build. */
  private readonly silent = new Set<string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly dir: string, private readonly onChange: () => void) {}

  start(): void {
    this.look();
    this.timer = setInterval(() => this.look(), LOOK_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    for (const socket of this.sockets.values()) socket.destroy();
    this.sockets.clear();
    this.statuses.clear();
    this.silent.clear();
  }

  /** The bots that run but can't say what their threads are doing. */
  silentBots(): string[] {
    return [...this.silent].sort();
  }

  private look(): void {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir).filter((name) => name.endsWith('.sock'));
    } catch { /* no bot has run yet */ }
    for (const name of names) if (!this.sockets.has(name)) this.follow(name);
  }

  private follow(name: string): void {
    const socket = net.createConnection(path.join(this.dir, name));
    const bot = name.slice(0, -'.sock'.length);
    this.sockets.set(name, socket);
    let botId: string | undefined;
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write('{"op":"status"}\n'));
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      if (this.sockets.get(name) !== socket) return;
      this.sockets.delete(name);
      const known = this.silent.delete(bot);
      if ((botId && this.statuses.delete(botId)) || known) this.onChange();
    });
    socket.on('data', (data: string) => {
      buffered += data;
      let newline: number;
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        let message: { type?: string; bot?: string; botId?: string; threads?: ThreadStatus[] };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.type === 'status' && message.botId) {
          botId = message.botId;
          this.statuses.set(botId, {
            username: message.bot ?? bot,
            threads: new Map((message.threads ?? []).map((thread) => [thread.key, thread])),
          });
          this.onChange();
        } else if (message.type === 'error') {
          this.silent.add(bot);
          this.onChange();
        }
      }
      if (buffered.length > MAX_LINE) socket.destroy();
    });
  }
}
