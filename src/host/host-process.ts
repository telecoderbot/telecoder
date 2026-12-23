/**
 * The launcher's end of the Claude host (claude-host.ts): starts it, starts it
 * again if it crashes, and stops it when the launcher stops.
 *
 * The launcher is what a /botrebuild leaves running, so the host is its child.
 * CLAUDE_HOST=off leaves the host out; each bot then runs its own claudes, and
 * they end when it restarts.
 */

import { fork, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { LauncherMessage } from './protocol.js';

/** One delay per crash in a row; past the last one the bots run their claudes themselves. */
const RESPAWN_DELAYS_MS = [1_000, 5_000, 15_000, 60_000];
const STABLE_AFTER_MS = 5 * 60_000;
/** A little over what the host gives its claudes to exit. */
const STOP_TIMEOUT_MS = 7_000;

export interface ClaudeHostProcess {
  /** Where the bots reach it. */
  socketPath: string;
  /** This bot isn't coming back: end its claudes. */
  release(botId: string): void;
  /** End every claude, and resolve once the host has exited. */
  stop(): Promise<void>;
}

/** Remove the sockets of launchers that are gone. Several can share the directory. */
function sweepStaleSockets(dir: string): void {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const pid = Number(/^(\d+)\.sock$/.exec(name)?.[1]);
    if (!pid) continue;
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue;
      try { fs.unlinkSync(path.join(dir, name)); } catch { /* raced away */ }
    }
  }
}

export function startClaudeHost(entry: string, stateDir: string): ClaudeHostProcess {
  const dir = path.join(stateDir, 'host');
  sweepStaleSockets(dir);
  const socketPath = path.join(dir, `${process.pid}.sock`);
  let child: ChildProcess | null = null;
  let stopped = false;
  let crashes = 0;

  const start = (): void => {
    const startedAt = Date.now();
    const started = fork(entry, [socketPath], {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      execArgv: entry.endsWith('.ts') ? ['--import', 'tsx'] : [],
    });
    child = started;
    let gone = false;
    const onGone = (what: string): void => {
      if (gone) return;
      gone = true;
      if (child === started) child = null;
      if (stopped) return;
      crashes = Date.now() - startedAt > STABLE_AFTER_MS ? 1 : crashes + 1;
      const delay = RESPAWN_DELAYS_MS[crashes - 1];
      if (delay === undefined) {
        console.error(`[Launcher] the Claude host ${what}, ${crashes} times in a row — leaving it: each bot runs its own claudes, which end when it restarts`);
        return;
      }
      console.error(`[Launcher] the Claude host ${what} — starting it again in ${delay / 1000}s; bots use it again from their next restart`);
      setTimeout(() => { if (!stopped) start(); }, delay).unref();
    };
    started.on('error', (err) => onGone(`failed: ${err.message}`));
    started.on('exit', (code, signal) => onGone(`exited (${signal ?? `code ${code}`})`));
  };
  start();

  const send = (message: LauncherMessage): void => {
    if (child?.connected) child.send(message, () => { /* gone: its exit is handled above */ });
  };

  return {
    socketPath,
    release: (bot) => send({ type: 'release', bot }),
    stop: () => {
      stopped = true;
      const running = child;
      if (!running) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, STOP_TIMEOUT_MS);
        running.once('exit', () => { clearTimeout(timer); resolve(); });
        send({ type: 'stop' });
      });
    },
  };
}
