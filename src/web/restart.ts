/**
 * A running `telecoder web` keeps up with the code: after `npm run build`, as
 * /botrebuild does one, it starts again on the new build. Otherwise the browser
 * gets the new pages, which are files, from a server that doesn't know what they
 * ask for.
 *
 * It takes the new program in place of itself, as a shell's `exec` does. So the
 * terminal, the SSH session or the service it runs under notices nothing.
 */

import { execFile } from 'child_process';

const LOOK_MS = 2000;
const TRY_MS = 30_000;

export interface BuildWatch {
  /** The build on disk, once it is whole. Undefined while there is none, as during a build. */
  current: () => string | undefined;
  /** Whether that one starts. */
  works: () => Promise<boolean>;
  everyMs?: number;
}

/** Calls `onReady` once, when there is another build than now, and it works. Returns the call that stops looking. */
export function watchForBuild({ current, works, everyMs = LOOK_MS }: BuildWatch, onReady: () => void): () => void {
  // None now means that this runs on what a build left halfway, so the next whole one counts.
  const started = current();
  let broken: string | undefined;
  let trying = false;
  let stopped = false;
  const timer = setInterval(() => {
    const found = current();
    if (trying || !found || found === started || found === broken) return;
    trying = true;
    void works().catch(() => false).then((ok) => {
      trying = false;
      // Built once more in the meantime: that one gets its own look.
      if (stopped || current() !== found) return;
      if (!ok) {
        broken = found;
        return;
      }
      stop();
      onReady();
    });
  }, everyMs);
  timer.unref();
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  return stop;
}

/** The command line this process was started with. */
const ownCommand = () => [...process.execArgv, ...process.argv.slice(1)];

/** Whether the program on disk loads at all: a rebuild can leave one that doesn't. */
export function programStarts(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(process.execPath, [...ownCommand(), '--help'], { timeout: TRY_MS }, (err) => resolve(!err));
  });
}

/** Node can from 22.15 on, except on Windows. */
export const canBecomeNewBuild = () => typeof process.execve === 'function' && process.platform !== 'win32';

/** Go on as the program on disk, with `env` on top of what this one has. */
export function becomeNewBuild(env: Record<string, string>): never {
  return process.execve!(process.execPath, [process.execPath, ...ownCommand()], { ...process.env, ...env });
}
