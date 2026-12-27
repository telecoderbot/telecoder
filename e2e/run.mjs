// Runs the end-to-end scenarios: builds the working tree, then for each
// scenario starts the test bot fresh and has the test account talk to it.
//
//   node run.mjs                  every scenario
//   node run.mjs approval files   the scenarios whose file names contain these words
//   node run.mjs --no-build ...   reuse the last build
//   node run.mjs --model claude-sonnet-5-5 ...
//
// Prints PASS/FAIL per scenario. Each run's transcript and bot log land in
// BASE/runs/<timestamp>/ (see lib/paths.mjs).
import { readdirSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildBot, resetSandbox, startBot, killStragglers } from './lib/bot.mjs';
import { clearThreads, connectUser, EnvironmentError } from './lib/user.mjs';
import { E2E_DIR, RUNS, SANDBOX, SESSION } from './lib/paths.mjs';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const noBuild = args.includes('--no-build') && args.splice(args.indexOf('--no-build'), 1);
const model = flag('--model') ?? 'claude-haiku-5-5';
const filters = args;

const botUsername = readFileSync(path.join(SESSION, 'bot-username'), 'utf8').trim();
const botId = readFileSync(path.join(SESSION, 'bot-token'), 'utf8').split(':')[0].trim();

const scenarioDir = path.join(E2E_DIR, 'scenarios');
const files = readdirSync(scenarioDir).filter((f) => f.endsWith('.mjs')).sort()
  .filter((f) => !filters.length || filters.some((w) => f.includes(w)));
if (!files.length) { console.error('No scenario matches', filters.join(' ')); process.exit(2); }

const runDir = path.join(RUNS, new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(runDir, { recursive: true });

/** Forget everything the test bot remembers: its own state files only, by bot id. */
function wipeBotState() {
  const dir = path.join(os.homedir(), '.telecoder');
  for (const f of readdirSync(dir)) {
    if (f.endsWith(`-${botId}.json`)) rmSync(path.join(dir, f), { force: true });
  }
}

if (!noBuild) buildBot();

// Earlier runs' threads go now rather than when a run ends, so the last run's
// can still be looked at in Telegram. Leftovers are no reason not to test.
try {
  const cleared = await clearThreads({ bot: botUsername, botId });
  if (cleared) console.log(`Deleted ${cleared} thread${cleared === 1 ? '' : 's'} of earlier runs`);
} catch (err) {
  console.warn(`Couldn't delete the threads of earlier runs: ${err.message}`);
}

const results = [];
for (const file of files) {
  const { default: scenario } = await import(path.join(scenarioDir, file));
  const name = file.replace(/\.mjs$/, '');
  const transcript = path.join(runDir, `${name}.transcript.txt`);
  const log = (line) => appendFileSync(transcript, `${new Date().toISOString().slice(11, 19)} ${line}\n`);
  const started = Date.now();
  let bot, user, error = null;
  try {
    wipeBotState();
    resetSandbox();
    bot = await startBot({ logPath: path.join(runDir, `${name}.bot.log`), model: scenario.model ?? model, extraEnv: scenario.env, launcher: scenario.launcher, crashes: scenario.crashes });
    user = await connectUser({ bot: botUsername, log });
    // Claude Code asks once per folder; the sandbox's path never changes.
    user.autoTap(/^Yes, I trust this folder$/);
    // Claude Code's "Teach auto mode about your environment?" nudge, which
    // comes once the account has had five auto-mode denials. It is the
    // account's (~/.claude.json, shared with the live bots), so a run only
    // puts it off and never answers it for good.
    user.autoTap(/^\d\. Not now$/);
    await scenario.run({ user, bot, sandbox: SANDBOX, log, runDir, name });
  } catch (err) {
    error = err;
    log(`✗ ${err.stack || err.message}`);
  } finally {
    await user?.close().catch(() => {});
    await bot?.stop().catch(() => {});
    killStragglers();
  }
  const secs = ((Date.now() - started) / 1000).toFixed(0);
  const status = !error ? 'PASS' : error instanceof EnvironmentError ? 'SKIP' : 'FAIL';
  results.push({ name, status, ok: !error, secs, error: error?.message });
  console.log(`${status}  ${name}  (${secs}s)${error ? `\n      ${error.message.split('\n')[0]}` : ''}`);
}

writeFileSync(path.join(runDir, 'results.json'), JSON.stringify(results, null, 2) + '\n');
const count = (s) => results.filter((r) => r.status === s).length;
console.log(`\n${count('PASS')} passed, ${count('FAIL')} failed, ${count('SKIP')} skipped — transcripts and bot logs in ${runDir}`);
process.exit(count('FAIL') ? 1 : count('SKIP') ? 3 : 0);
