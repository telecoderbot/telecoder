/**
 * /botrebuild's pull, against real repositories: a bare "origin", the
 * checkout the bot runs from, and a second clone that pushes new commits.
 * npm is stood in for; git is not.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pullTrackedBranch, run } from '../../src/utils/git-pull.js';

let dir: string;
let checkout: string;
let other: string;
let npmCalls: string[][];

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  }).trim();

/** Commit `file` with `content` in `repo`, and push it. */
function commitAndPush(repo: string, file: string, content: string, subject: string): void {
  fs.writeFileSync(path.join(repo, file), content);
  git(repo, 'add', file);
  git(repo, 'commit', '-q', '-m', subject);
  git(repo, 'push', '-q');
}

/** git for real; npm recorded, and failing when `npmFails`. */
function exec(npmFails = false): Parameters<typeof pullTrackedBranch>[1] {
  return async (cmd, args, opts) => {
    if (cmd === 'npm') {
      npmCalls.push(args);
      return npmFails ? { ok: false, message: 'npm ERR! boom' } : { ok: true, stdout: '' };
    }
    return run(cmd, args, opts);
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-pull-'));
  npmCalls = [];
  const origin = path.join(dir, 'origin.git');
  checkout = path.join(dir, 'checkout');
  other = path.join(dir, 'other');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '-q', origin, other);
  git(other, 'checkout', '-q', '-b', 'main');
  commitAndPush(other, 'package.json', '{}\n', 'first');
  git(other, 'push', '-q', '-u', 'origin', 'main');
  git(dir, 'clone', '-q', origin, checkout);
  // The global config is hidden from the git under test too.
  for (const repo of [checkout, other]) {
    git(repo, 'config', 'user.name', 't');
    git(repo, 'config', 'user.email', 't@example.com');
  }
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
});

afterEach(() => {
  delete process.env.GIT_CONFIG_GLOBAL;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('pulling the tracked branch', () => {
  it('says when there is nothing newer', async () => {
    expect(await pullTrackedBranch(checkout, exec())).toEqual({ kind: 'up-to-date', ref: 'origin/main' });
  });

  it('fast-forwards and names the commits, newest first', async () => {
    commitAndPush(other, 'a.txt', 'a', 'feat: a');
    commitAndPush(other, 'b.txt', 'b', 'fix: b');

    const result = await pullTrackedBranch(checkout, exec());

    expect(result).toEqual({ kind: 'pulled', ref: 'origin/main', count: 2, subjects: ['fix: b', 'feat: a'], installed: false });
    expect(fs.readFileSync(path.join(checkout, 'b.txt'), 'utf8')).toBe('b');
    expect(npmCalls).toEqual([]);
  });

  it('runs npm install when the dependencies changed', async () => {
    commitAndPush(other, 'package.json', '{"dependencies":{}}\n', 'chore: deps');

    const result = await pullTrackedBranch(checkout, exec());

    expect(result).toMatchObject({ kind: 'pulled', installed: true });
    expect(npmCalls).toEqual([['install', '--no-audit', '--no-fund']]);
  });

  it('reports a failed install as such', async () => {
    commitAndPush(other, 'package.json', '{"dependencies":{}}\n', 'chore: deps');

    expect(await pullTrackedBranch(checkout, exec(true))).toEqual({
      kind: 'failed', step: 'install', ref: 'origin/main', message: 'npm ERR! boom',
    });
  });

  it("won't merge: a checkout with its own commit is left as it was", async () => {
    commitAndPush(other, 'a.txt', 'theirs', 'theirs');
    fs.writeFileSync(path.join(checkout, 'mine.txt'), 'mine');
    git(checkout, 'add', 'mine.txt');
    git(checkout, 'commit', '-q', '-m', 'mine');
    const head = git(checkout, 'rev-parse', 'HEAD');

    const result = await pullTrackedBranch(checkout, exec());

    expect(result).toMatchObject({ kind: 'failed', step: 'pull', ref: 'origin/main' });
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('leaves uncommitted changes alone rather than overwrite them', async () => {
    commitAndPush(other, 'package.json', '{"theirs":1}\n', 'theirs');
    fs.writeFileSync(path.join(checkout, 'package.json'), '{"mine":1}\n');

    const result = await pullTrackedBranch(checkout, exec());

    expect(result).toMatchObject({ kind: 'failed', step: 'pull' });
    expect(fs.readFileSync(path.join(checkout, 'package.json'), 'utf8')).toBe('{"mine":1}\n');
  });

  it('has nothing to pull on a detached HEAD', async () => {
    git(checkout, 'checkout', '-q', '--detach');
    expect(await pullTrackedBranch(checkout, exec())).toEqual({ kind: 'untracked' });
  });
});
