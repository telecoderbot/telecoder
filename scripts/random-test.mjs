/**
 * Random runs of the whole bot, to find what the other tests don't think of.
 *
 *   npm run test:random            # a round of about 200 runs, some ten minutes
 *   npm run test:random -- 81000   # the same round again, by the number it printed
 *
 * In each run a made-up user sends messages, files, commands and taps at random,
 * while the bot restarts and crashes at random moments and Telegram is slow or
 * refuses things. Then the run checks that Claude got every message once and in
 * order, that nothing in the chat was left open, and that no secret got anywhere
 * (tests/random/random-runs.ts). Telegram and Claude are stood in for, so it needs
 * neither, and it costs nothing.
 *
 * A report is not always a bug: the made-up user can be wrong about what should
 * happen. Timing differs from run to run, so a seed doesn't always do the same.
 * To see what happened in a single one, set RANDOM_STORY=1 and RANDOM_ONLY=<mix>:<seed>.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** How many vitest processes run side by side, each with up to 700 MB. */
const STREAMS = Number(process.env.RANDOM_STREAMS ?? 4);
const SEEDS_PER_PROCESS = 6;
const EVERYTHING = 'text,text,two,long,forwards,photo,voice,album,edit,editcaption,cancel,steer,steerlong,refocus,suggestion,later,aside,button,btw,collect,collect,spinoff,command,group';

/** What a run is made of, and how many runs a round has of it. Chances are per thing the user does. */
const MIXES = {
  everything: { runs: 72, ITEMS: 20, ASKS: 0.1, SECRETS: 0.1, FAILS: 0.05, SLOW: 60, KINDS: EVERYTHING },
  questions: { runs: 54, ITEMS: 14, ASKS: 0.5, SECRETS: 0.03, FAILS: 0.3, SLOW: 60, KINDS: 'text,long,forwards,photo,voice,voice,steerlong,btw,group' },
  secrets: { runs: 12, SECRETS: 0.3, KINDS: 'text,text,command,forwards,photo,steer,cancel,voice,later,long' },
  collect: { runs: 12, KINDS: 'collect,collect,collect,text,two,long,forwards,photo,album,voice,edit,editcaption,cancel,suggestion,command,steer' },
  buttons: { runs: 12, KINDS: 'text,two,photo,voice,album,editcaption,forwards,cancel,cancel,steer,button,button,button,later,aside,aside,btw,suggestion,suggestion,spinoff' },
  restarts: { runs: 12, RESTARTS: 0.45, ITEMS: 12, KINDS: 'text,text,two,long,forwards,photo,voice,album,edit,editcaption,cancel,steer,steerlong,refocus,suggestion,later,aside,button,spinoff,command,group' },
  'own-turns': { runs: 12, OWN: 0.15, KINDS: 'text,text,two,long,forwards,photo,voice,cancel,steer,edit,suggestion,later,button' },
  refusals: { runs: 12, FAILS: 0.1, SLOW: 80, KINDS: 'text,two,long,forwards,photo,album,voice,edit,editcaption,cancel,steer,button,button,later,aside,suggestion,command,refocus' },
  group: { runs: 12, RESTARTS: 0.25, KINDS: 'gnoise,gforwards,gforwards,glong,galbum,gedit,group,text,photo,long' },
};

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-random-'));

/** Run some seeds of a mix. What vitest said when they didn't all get to the end. */
function run(mix, from, count) {
  const { runs: _, ...settings } = MIXES[mix];
  const env = { ...process.env, RANDOM_FROM: String(from), RANDOM_N: String(count), RANDOM_OUT: path.join(out, `${mix}-${from}.txt`), NODE_OPTIONS: '--max-old-space-size=700' };
  for (const [name, value] of Object.entries(settings)) env[`RANDOM_${name}`] = String(value);
  return new Promise((resolve) => {
    const child = spawn('npx', ['vitest', 'run', '--config', 'vitest.random.config.ts', '--maxWorkers=1'], { cwd: ROOT, env });
    let said = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { said = (said + data).slice(-4000); });
    const tooLong = setTimeout(() => child.kill('SIGKILL'), 5 * 60_000);
    child.on('close', () => { clearTimeout(tooLong); resolve(said); });
  });
}

async function main() {
  const only = /^([\w-]+):(\d+)$/.exec(process.env.RANDOM_ONLY ?? '');
  if (process.env.RANDOM_ONLY && !(only && MIXES[only[1]])) throw new Error(`RANDOM_ONLY is <mix>:<seed>, with one of ${Object.keys(MIXES).join(', ')}`);
  const base = Number(process.argv[2] ?? 1000 * (1 + Math.floor(Math.random() * 100_000)));
  if (!Number.isInteger(base)) throw new Error(`Not a number to start from: ${process.argv[2]}`);

  const jobs = [];
  if (only) jobs.push([only[1], Number(only[2]), 1]);
  else {
    let seed = base;
    for (const [mix, { runs }] of Object.entries(MIXES)) {
      for (let left = runs; left > 0; left -= SEEDS_PER_PROCESS) {
        const count = Math.min(left, SEEDS_PER_PROCESS);
        jobs.push([mix, seed, count]);
        seed += count;
      }
    }
    console.log(`Round ${base}: ${jobs.reduce((n, [, , count]) => n + count, 0)} runs, ${STREAMS} at a time`);
  }

  let ok = 0;
  let bad = 0;
  await Promise.all(Array.from({ length: STREAMS }, async () => {
    for (let job; (job = jobs.shift());) {
      const [mix, from, count] = job;
      const said = await run(mix, from, count);
      const file = path.join(out, `${mix}-${from}.txt`);
      const report = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const good = report.match(/^ok/gm)?.length ?? 0;
      const reports = report.match(/^BAD/gm)?.length ?? 0;
      ok += good;
      bad += count - good;
      if (good < count || only) console.log(`\n${mix}, seeds ${from}-${from + count - 1}\n${report || said}`);
      if (good + reports < count) console.log(`${mix}: ${count - good - reports} never got to the end\n${said}`);
    }
  }));
  console.log(`\n${ok} fine, ${bad} to look at${bad ? `. Reports are in ${out}` : ''}`);
  if (bad === 0) fs.rmSync(out, { recursive: true, force: true });
  process.exit(bad ? 1 : 0);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
