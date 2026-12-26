// The bot under test: built from the working tree into BASE/build, run with its
// own config in BASE/config. Nothing here touches the repo's dist/ (the live
// bots import from it) or its .env.
//
// State is per bot id in ~/.telecoder, as for every bot on this account, so the
// test bot's threads and preferences sit beside the live bots' without mixing.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync, createWriteStream, existsSync } from 'node:fs';
import path from 'node:path';
import { BUILD, CONFIG, CRASH, E2E_DIR, PROJECTS, REPO, SANDBOX, SESSION, USER_ID } from './paths.mjs';

// What the bot needs at run time; the rest of the repo (site, tests, videos)
// stays out of the copy.
const LEAVE_OUT = /^(e2e|demo-videos|site|docs|tests|prototypes|coverage)\//;

/**
 * Copy the working tree (tracked and untracked files git doesn't ignore, so
 * uncommitted changes are what gets tested) and compile it. Returns how long it took.
 */
export function buildBot({ log = console.log } = {}) {
  const started = Date.now();
  const files = execFileSync('git', ['-C', REPO, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'utf8' })
    .split('\0').filter((f) => f && !LEAVE_OUT.test(f) && existsSync(path.join(REPO, f)));
  rmSync(BUILD, { recursive: true, force: true });
  mkdirSync(BUILD, { recursive: true });
  execFileSync('rsync', ['-a', '--from0', '--files-from=-', REPO + '/', BUILD + '/'], { input: files.join('\0') });
  symlinkSync(path.join(REPO, 'node_modules'), path.join(BUILD, 'node_modules'));
  // The stamp names the commit; in the copy git still answers for the repo.
  execFileSync('node', ['scripts/stamp-build.mjs'], { cwd: BUILD, stdio: 'ignore', env: { ...process.env, GIT_DIR: path.join(REPO, '.git'), GIT_WORK_TREE: BUILD } });
  try {
    execFileSync(path.join(REPO, 'node_modules/.bin/tsc'), ['-p', 'tsconfig.json'], { cwd: BUILD, encoding: 'utf8' });
  } catch (err) {
    throw new Error('The build failed:\n' + (err.stdout || err.message).slice(0, 4000));
  }
  log(`built ${files.length} files in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return Date.now() - started;
}

/** A fresh sandbox project: a small git repo, and one permission rule that asks. */
export function resetSandbox() {
  rmSync(SANDBOX, { recursive: true, force: true });
  mkdirSync(path.join(SANDBOX, '.claude'), { recursive: true });
  writeFileSync(path.join(SANDBOX, 'README.md'), '# Sandbox\n\nA scratch project for TeleCoder\'s end-to-end tests.\n');
  writeFileSync(path.join(SANDBOX, 'CLAUDE.md'),
    'This is a test project. Do exactly what each message asks, briefly, without extra steps or questions.\n');
  // `touch` always asks, whatever mode the session is in: the approval scenario relies on it.
  writeFileSync(path.join(SANDBOX, '.claude', 'settings.json'),
    JSON.stringify({ permissions: { ask: ['Bash(touch:*)'] } }, null, 2) + '\n');
  const git = (...args) => execFileSync('git', ['-C', SANDBOX, ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=Sandbox', '-c', 'user.email=sandbox@example.invalid', 'add', '-A');
  git('-c', 'user.name=Sandbox', '-c', 'user.email=sandbox@example.invalid', 'commit', '-q', '-m', 'Start');
}

/**
 * Claude processes the test bot started, should any outlive it: those whose
 * working directory is under PROJECTS. Matched by cwd, never by command line,
 * which the live bots' claudes share.
 */
export function killStragglers() {
  for (const pid of readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
    try {
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      if (!(cwd === PROJECTS || cwd.startsWith(PROJECTS + '/'))) continue;
      // The binary may be `claude` or a versioned path under .../claude/versions/.
      if (!/claude/.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0])) continue;
      process.kill(Number(pid), 'SIGTERM');
    } catch { /* gone, or not ours */ }
  }
}

/** The .env the test bot reads. Values the scenarios may change go in `extra`. */
function writeConfig(extra = {}) {
  const token = readFileSync(path.join(SESSION, 'bot-token'), 'utf8').trim();
  const env = {
    TELEGRAM_BOT_TOKEN: token,
    ALLOWED_USER_IDS: String(USER_ID),
    WORKSPACE_DIR: PROJECTS,
    HOME_PROJECT: SANDBOX,
    BOT_NAME: 'TeleCoder Test',
    // The account's own Claude Code setup (CLAUDE.md, skills, MCP servers)
    // stays out, so a run doesn't depend on what is in ~/.claude today.
    CLAUDE_USER_SETUP: 'off',
    TRANSCRIBE_ENABLED: 'false',
    // The automatic floor is a quarter of RAM (~1.9 GB here), which this
    // machine is often under with the live bots running. A run starts one
    // Claude at a time; 1 GB still stops it short of real exhaustion.
    MEMORY_GUARD_MIN_AVAILABLE_MB: '1024',
    // And when memory is short, the bot's own claudes idle for 5 s are ended
    // first (they resume from their transcripts), so a scenario's second
    // thread finds room its first one held.
    MEMORY_GUARD_REAP_IDLE_MS: '5000',
    ...extra,
  };
  mkdirSync(CONFIG, { recursive: true });
  writeFileSync(path.join(CONFIG, '.env'),
    Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
}

const INSTANCES = path.join(CONFIG, 'instances.json');

/**
 * Start the built bot and wait until it polls. Returns { stop, logPath, logText, ... }.
 * `model` is the Claude model for its sessions (Haiku unless a scenario needs more).
 *
 * With `launcher`, it runs as the one entry of an instances.json under the
 * multi-bot launcher (dist/launcher.js), which starts and stops bots as that
 * file changes. The launcher may only ever run the test bot and the bots a
 * scenario names with `allow(username)`: any other is killed with the
 * launcher, and `refused()` says why. With `crashes` too, `crash()` crashes it.
 */
export async function startBot({ logPath, model = 'claude-haiku-5-5', extraEnv = {}, timeout = 90_000, launcher = false, crashes = false } = {}) {
  writeConfig(extraEnv);
  rmSync(INSTANCES, { force: true });
  rmSync(CRASH, { force: true });
  const expected = readFileSync(path.join(SESSION, 'bot-username'), 'utf8').trim();
  // Before anything starts: the token the bot will read is the test bot's.
  const token = readFileSync(path.join(CONFIG, '.env'), 'utf8').match(/^TELEGRAM_BOT_TOKEN=(.*)$/m)?.[1];
  const me = await fetch(`https://api.telegram.org/bot${token}/getMe`).then((r) => r.json()).catch(() => null);
  if (me?.result?.username !== expected) {
    throw new Error(`Refusing to start: the test config's token is not @${expected}'s (getMe: ${me?.result?.username ?? me?.description ?? 'no answer'})`);
  }
  // Drop updates left from an earlier run, so the bot starts on this run's messages only.
  const pending = await fetch(`https://api.telegram.org/bot${token}/getUpdates?offset=-1&timeout=0`).then((r) => r.json()).catch(() => null);
  const lastId = pending?.result?.at(-1)?.update_id;
  if (lastId) await fetch(`https://api.telegram.org/bot${token}/getUpdates?offset=${lastId + 1}&timeout=0`).catch(() => {});
  // Only what a process needs to run, never the rest of this environment. The
  // runner is often started from inside a live TeleCoder bot, whose
  // TELEGRAM_BOT_TOKEN and other settings are exported there and would win
  // over the test .env: on 2026-12-05 that started the live bot's token here.
  const KEEP = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'SSH_AUTH_SOCK'];
  const env = Object.fromEntries(KEEP.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  Object.assign(env, { TELECODER_HOME: CONFIG, ANTHROPIC_MODEL: model, DISABLE_AUTOUPDATER: '1', NODE_ENV: 'test' });
  if (launcher) {
    writeFileSync(INSTANCES, JSON.stringify({ instances: [{ name: 'TeleCoder Test', token }] }, null, 2) + '\n', { mode: 0o600 });
  }
  const out = createWriteStream(logPath);
  const entry = path.join(BUILD, launcher ? 'dist/launcher.js' : 'dist/index.js');
  // The launcher's worker threads take this over from it.
  const nodeArgs = crashes ? ['--import', path.join(E2E_DIR, 'lib/crash-on-demand.mjs')] : [];
  let child;
  // Bots allowed to start, and the reason the run was stopped, if it was.
  const allowed = new Set([expected]);
  let refusal = null;
  let text = '';
  const refuse = (why) => {
    refusal ??= new Error(`Refusing to run: ${why}`);
    child.kill('SIGKILL');
  };
  // Checked on every chunk of output, for as long as the bot runs: any other
  // bot than the allowed ones is killed before it polls a second time, and
  // every bot must let in the test account only. Whole lines only: a name
  // split across two chunks is checked once the rest arrives.
  const onData = (d) => {
    text += d;
    out.write(d);
    for (const [, name] of text.matchAll(/Bot started as @(\w+)\r?\n/g)) {
      if (!allowed.has(name)) refuse(`a bot started as @${name}, not the test bot @${expected}${allowed.size > 1 ? ` or ${[...allowed].slice(1).map((u) => '@' + u).join(', ')}` : ''}`);
    }
    for (const [, ids] of text.matchAll(/Allowed users: (.*?)\r?\n/g)) {
      if (ids !== String(USER_ID)) refuse(`a bot's allowed users are not the test account: ${ids}`);
    }
  };
  let exited = null;
  const launch = () => {
    exited = null;
    child = spawn('node', [...nodeArgs, entry], { cwd: BUILD, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code, signal) => { exited = { code, signal }; });
  };
  launch();

  const end = Date.now() + timeout;
  for (;;) {
    if (refusal) throw refusal;
    if (new RegExp(`Bot started as @${expected}\\r?\\n`).test(text)) break;
    if (exited) throw new Error(`The bot exited (${exited.code ?? exited.signal}) before it started:\n${text.slice(-3000)}`);
    if (Date.now() > end) { child.kill('SIGTERM'); throw new Error(`The bot didn't start within ${timeout / 1000}s:\n${text.slice(-3000)}`); }
    await new Promise((r) => setTimeout(r, 300));
  }

  /** Stop it, and everything it runs. `startAgain` brings it back. */
  const goAway = async () => {
    if (exited) return;
    // The launcher asks its workers to stop and ends them itself after 5 s.
    child.kill('SIGTERM');
    for (let i = 0; i < 50 && !exited; i++) await new Promise((r) => setTimeout(r, 200));
    if (!exited) child.kill('SIGKILL');
    killStragglers();
  };
  const stop = async () => {
    await goAway();
    out.end();
    // After the launcher is gone, which would otherwise take it as an edit.
    rmSync(INSTANCES, { force: true });
  };
  /** Wait for the `n`th match of `pattern` in the output, from the start. */
  const waitForLog = async (pattern, what, { n = 1, timeout: ms = 60_000 } = {}) => {
    const until = Date.now() + ms;
    for (;;) {
      const found = [...text.matchAll(pattern)][n - 1];
      if (found) return found;
      if (exited || Date.now() > until) throw new Error(`No ${what} in the bot's log`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  /** Have the bot crash, and wait until it's gone. The launcher starts it again after a second, or more if it goes on crashing. */
  const crash = async () => {
    const gone = /exited unexpectedly/g;
    const n = [...text.matchAll(gone)].length + 1;
    writeFileSync(CRASH, '');
    await waitForLog(gone, 'crash', { n });
  };
  return {
    stop, logPath, logText: () => text, waitForLog, crash, goAway, exited: () => exited,
    /** Start it again once it has exited, as pm2 or systemd would. */
    startAgain: launch,
    /** Let the launcher run this bot too (one a scenario made). */
    allow: (username) => allowed.add(username),
    /** Why the run was stopped for a bot it shouldn't run, or null. */
    refused: () => refusal,
  };
}
