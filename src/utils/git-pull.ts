/**
 * Bring a checkout up to the branch it tracks, for /botrebuild's "pull first".
 *
 * Fast-forward only. The checkout may be the one Claude sessions are working
 * in, so a pull that would need a merge, or would overwrite a change nobody
 * committed, is refused by git and reported instead of resolved.
 *
 * A pull that changes package.json or package-lock.json runs `npm install`
 * after it, so the build that follows has the dependencies it now needs. Not
 * `npm ci`: that deletes node_modules first, from under the running bot.
 */

import { execFile } from 'child_process';
import { promptFreeEnv, trackedBranch } from './version-check.js';
import { redactSecrets } from './sanitize.js';

const PULL_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
/** How many of the pulled commits to name. */
const MAX_SUBJECTS = 10;

export type PullResult =
  /** Not on a branch, or one that tracks nothing: there is nothing to pull from. */
  | { kind: 'untracked' }
  | { kind: 'up-to-date'; ref: string }
  /** `subjects` holds the newest commits' subject lines, at most MAX_SUBJECTS of `count`. */
  | { kind: 'pulled'; ref: string; count: number; subjects: string[]; installed: boolean }
  | { kind: 'failed'; step: 'pull' | 'install'; ref: string; message: string };

type Run = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeout: number; env?: NodeJS.ProcessEnv },
) => Promise<{ ok: true; stdout: string } | { ok: false; message: string }>;

export const run: Run = (cmd, args, opts) =>
  new Promise((resolve) => {
    execFile(cmd, args, { ...opts, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        // A remote's URL can carry credentials, so the message is redacted on the way out.
        resolve({ ok: false, message: redactSecrets((stderr || error.message || 'unknown error').trim()) });
        return;
      }
      resolve({ ok: true, stdout: stdout.trim() });
    });
  });

export async function pullTrackedBranch(root: string, exec: Run = run): Promise<PullResult> {
  const tracked = await trackedBranch(root);
  if (!tracked) return { kind: 'untracked' };
  const { ref } = tracked;

  const git = (args: string[], timeout = 5_000, env?: NodeJS.ProcessEnv) =>
    exec('git', args, { cwd: root, timeout, env });

  const before = await git(['rev-parse', 'HEAD']);
  if (!before.ok) return { kind: 'failed', step: 'pull', ref, message: before.message };

  const env = await promptFreeEnv(root);
  const pulled = await git(['pull', '--ff-only', '--no-rebase'], PULL_TIMEOUT_MS, env);
  if (!pulled.ok) return { kind: 'failed', step: 'pull', ref, message: pulled.message };

  const after = await git(['rev-parse', 'HEAD']);
  if (!after.ok) return { kind: 'failed', step: 'pull', ref, message: after.message };
  if (after.stdout === before.stdout) return { kind: 'up-to-date', ref };

  const range = `${before.stdout}..${after.stdout}`;
  const [count, log, deps] = await Promise.all([
    git(['rev-list', '--count', range]),
    git(['log', '--format=%s', `-${MAX_SUBJECTS}`, range]),
    git(['diff', '--name-only', range, '--', 'package.json', 'package-lock.json']),
  ]);
  const subjects = log.ok && log.stdout ? log.stdout.split('\n') : [];
  const total = count.ok ? Number(count.stdout) : subjects.length;

  // Unknown counts as changed: an install too many costs time, one too few a build.
  if (!deps.ok || deps.stdout) {
    const installed = await exec('npm', ['install', '--no-audit', '--no-fund'], { cwd: root, timeout: INSTALL_TIMEOUT_MS });
    if (!installed.ok) return { kind: 'failed', step: 'install', ref, message: installed.message };
    return { kind: 'pulled', ref, count: total, subjects, installed: true };
  }
  return { kind: 'pulled', ref, count: total, subjects, installed: false };
}
