/**
 * What a bot and the Claude host (claude-host.ts) say to each other: one JSON
 * object per line over the host's Unix socket.
 *
 * The host outlives the bots, and the launcher that starts it outlives a
 * /botrebuild too, so a bot can meet a host built from older code. Raise
 * HOST_PROTOCOL for any change an older host would get wrong. A bot that meets
 * another version runs its claudes itself until the launcher is restarted
 * (claude/pty-backend.ts). `meta` isn't part of that: the host keeps it for the
 * bot without looking inside, and it carries a version of its own.
 */

import type { Socket } from 'net';

export const HOST_PROTOCOL = 1;

export interface SpawnOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string | undefined>;
}

/** A claude the host was still running when the bot connected. */
export interface HostedPty {
  id: string;
  pid: number;
  /** What the bot last told the host to keep about it. */
  meta: unknown;
  /** The screen, as text to write into an empty terminal of the same size. */
  screen: string;
}

export type BotMessage =
  | { type: 'hello'; protocol: number; bot: string }
  /** The bot has taken over what it wants of `welcome`'s claudes: held requests can come. */
  | { type: 'ready' }
  | { type: 'spawn'; id: string; file: string; args: string[]; options: SpawnOptions }
  | { type: 'write'; id: string; data: string }
  | { type: 'kill'; id: string; signal?: string }
  | { type: 'meta'; id: string; meta: unknown }
  | { type: 'response'; request: string; status: number; body: string };

export type HostMessage =
  | { type: 'welcome'; protocol: number; port: number; token: string; ptys: HostedPty[] }
  | { type: 'refused'; protocol: number }
  | { type: 'spawned'; id: string; pid: number }
  | { type: 'data'; id: string; data: string }
  | { type: 'exit'; id: string; exitCode: number; signal?: number; error?: string }
  /** A hook or an MCP tool of one of the bot's claudes calling (claude/ipc-server.ts). */
  | { type: 'request'; request: string; path: string; headers: Record<string, string>; body: string }
  /** The caller of a request hung up. */
  | { type: 'abort'; request: string };

/** What the launcher tells the host over its fork channel. */
export type LauncherMessage =
  /** End every claude and exit. */
  | { type: 'stop' }
  /** This bot isn't coming back: end its claudes. */
  | { type: 'release'; bot: string };

export function sendLine(socket: Socket, message: BotMessage | HostMessage): void {
  if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(message)}\n`);
}

/** Call `onMessage` for every line that arrives. A line that isn't JSON ends the connection. */
export function readLines<T>(socket: Socket, onMessage: (message: T) => void): void {
  let parts: string[] = [];
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    const lines = chunk.split('\n');
    parts.push(lines[0]);
    for (let i = 1; i < lines.length; i++) {
      const line = parts.join('');
      parts = [lines[i]];
      let message: T;
      try {
        message = JSON.parse(line) as T;
      } catch {
        socket.destroy();
        return;
      }
      onMessage(message);
    }
  });
}
