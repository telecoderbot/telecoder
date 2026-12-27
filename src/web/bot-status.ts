/**
 * What the running bots' threads are doing, from each bot's watch socket
 * (claude/pty-watch.ts). A bot that restarts is found again by itself.
 *
 * It also has the bots look at which finished threads have loose ends. That
 * starts a claude, so it's one bot at a time, and not before a bot's threads
 * have held still for a moment.
 */

import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import type { ThreadDetails, ThreadStatus } from '../claude/pty-watch.js';

const LOOK_MS = 2000;
const SETTLE_MS = 5000;
/** A bot that couldn't judge its threads isn't asked again for this long. */
const JUDGE_AGAIN_MS = 10 * 60_000;
const JUDGE_REST_MS = 60_000;
const JUDGE_TIMEOUT_MS = 90_000;
/** A status is a few lines. More than this without a newline is something else. */
const MAX_LINE = 4 * 1024 * 1024;

export interface BotStatus {
  username: string;
  threads: Map<string, ThreadStatus>;
  /** Of the threads that are open in an app, by session key. */
  details: Record<string, ThreadDetails>;
  /** How many finished threads nobody has looked at. */
  unjudged: number;
  changedAt: number;
}

export class BotStatusReader {
  /** By bot id. */
  readonly statuses = new Map<string, BotStatus & { socket: net.Socket }>();
  private readonly sockets = new Map<string, net.Socket>();
  /** Bots that answered that they don't know the question: they run an older build. */
  private readonly silent = new Set<string>();
  /** The threads that are open in an app, by bot id. */
  private open = new Map<string, string[]>();
  private timer: NodeJS.Timeout | undefined;
  /** The bot that is judging its threads now. */
  private judging: { botId: string; until: number } | undefined;
  /** By bot id: not to be asked to judge before then. */
  private readonly judgeAfter = new Map<string, number>();

  constructor(private readonly dir: string, private readonly onChange: () => void, private readonly settleMs = SETTLE_MS) {}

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
    this.judging = undefined;
  }

  /** Say which threads are open in an app, as `<bot id>/<session key>`: the bots tell more of those. */
  setOpen(keys: Iterable<string>): void {
    const open = new Map<string, string[]>();
    for (const key of new Set(keys)) {
      const slash = key.indexOf('/');
      open.set(key.slice(0, slash), [...open.get(key.slice(0, slash)) ?? [], key.slice(slash + 1)].sort());
    }
    const before = this.open;
    this.open = open;
    for (const [botId, { socket }] of this.statuses) {
      if (JSON.stringify(open.get(botId)) !== JSON.stringify(before.get(botId))) this.ask(socket, botId);
    }
  }

  private ask(socket: net.Socket, botId?: string): void {
    socket.write(`${JSON.stringify({ op: 'status', open: this.open.get(botId ?? '') ?? [] })}\n`);
  }

  /** The socket of a bot that runs, if it runs a build that says how its threads are doing. */
  socketOf(botId: string): string | undefined {
    const socket = this.statuses.get(botId)?.socket;
    const name = [...this.sockets].find(([, one]) => one === socket)?.[0];
    return socket && name ? path.join(this.dir, name) : undefined;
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
    this.judgeNext();
  }

  private judgeNext(now = Date.now()): void {
    if (this.judging && now < this.judging.until) return;
    this.judging = undefined;
    for (const [botId, { unjudged, changedAt, socket }] of this.statuses) {
      if (unjudged === 0 || now - changedAt < this.settleMs || now < (this.judgeAfter.get(botId) ?? 0)) continue;
      this.judging = { botId, until: now + JUDGE_TIMEOUT_MS };
      this.judgeAfter.set(botId, now + JUDGE_AGAIN_MS);
      socket.write('{"op":"judge"}\n');
      return;
    }
  }

  private follow(name: string): void {
    const socket = net.createConnection(path.join(this.dir, name));
    const bot = name.slice(0, -'.sock'.length);
    this.sockets.set(name, socket);
    let botId: string | undefined;
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => this.ask(socket));
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      if (this.judging?.botId === botId) this.judging = undefined;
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
        let message: { type?: string; bot?: string; botId?: string; threads?: ThreadStatus[]; details?: BotStatus['details']; unjudged?: number; ok?: boolean };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.type === 'status' && message.botId) {
          const first = botId === undefined;
          botId = message.botId;
          this.statuses.set(botId, {
            username: message.bot ?? bot,
            threads: new Map((message.threads ?? []).map((thread) => [thread.key, thread])),
            details: message.details ?? {},
            unjudged: message.unjudged ?? 0,
            changedAt: Date.now(),
            socket,
          });
          // Whose bot this is was only known from its first answer.
          if (first && this.open.has(botId)) this.ask(socket, botId);
          this.onChange();
        } else if (message.type === 'judged') {
          if (this.judging?.botId === botId) this.judging = undefined;
          // All of them have a verdict: the next one that finishes needn't wait.
          // Otherwise one finished meanwhile, or Haiku skipped one.
          if (botId && message.ok) {
            if (this.statuses.get(botId)?.unjudged === 0) this.judgeAfter.delete(botId);
            else this.judgeAfter.set(botId, Date.now() + JUDGE_REST_MS);
          }
        } else if (message.type === 'error') {
          this.silent.add(bot);
          this.onChange();
        }
      }
      if (buffered.length > MAX_LINE) socket.destroy();
    });
  }
}
