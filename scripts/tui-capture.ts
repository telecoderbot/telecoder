/**
 * Records what the installed Claude Code draws, for the TUI fixture tests.
 *
 *   npx tsx scripts/tui-capture.ts            # every scene
 *   npx tsx scripts/tui-capture.ts plan btw   # scenes whose names contain these words
 *
 * The bot reads Claude Code's screen, so a CLI release that moves a dialog or
 * rewords a footer changes what the bot sees without any change on its side.
 * This drives the real `claude` through the screens the bot reads (the input
 * box, the mode indicator, a permission prompt, a running command's ctrl+b
 * hint, a suggested prompt, plan approval, AskUserQuestion, /model, /btw, /tasks, and the dialogs with a text field), and saves the
 * pty's output for each as tests/claude/fixtures/tui/<scene>.ansi.gz.
 * tests/claude/tui-fixtures.test.ts replays them into a headless terminal and
 * runs the bot's own readers on them. After a CLI update: capture, run the
 * tests, fix what they show, then set TESTED_CLAUDE_VERSION
 * (src/claude/tested-cli-version.ts) to the version this printed.
 *
 * Each scene gets its own `claude` in a fresh scratch folder, spawned the way
 * the bot spawns one (120x40, the classic renderer, the normal editor, no
 * status line, no user settings) but without the bot's hooks and MCP server,
 * on Haiku to keep it cheap. Waits look for plain text on the screen, not for
 * what the bot's readers make of it: a reader broken by a new CLI must still
 * get its screen captured, and fail in the tests. A scene whose screen never
 * came still saves what was there, and the run exits 1.
 *
 * CLAUDE_BIN picks the binary, as for the bot; a path under
 * ~/.local/share/claude/versions/ captures an older or newer one side by side.
 */

import { spawn, type IPty } from 'node-pty';
import headless from '@xterm/headless';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const { Terminal } = headless;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'tests/claude/fixtures/tui');
// The bot's pty size (pty-provider.ts).
const COLS = 120;
const ROWS = 40;
const MODEL = process.env.TUI_CAPTURE_MODEL || 'haiku';
const WAIT_MS = 120_000;

const SHIFT_TAB = '\x1b[Z';
const ESC = '\x1b';
const CTRL_C = '\x03';

const claudeBin = process.env.CLAUDE_BIN || 'claude';

/** Everything a scene needs to drive one claude. */
interface Stage {
  /** The screen as plain text, rows joined by newlines. */
  screen(): string;
  /** Write keys to the pty. */
  keys(data: string): void;
  /** Type a prompt and submit it. */
  send(text: string): Promise<void>;
  /** Wait until `test` holds for the screen, answering permission prompts unless told not to. */
  until(what: string, test: (screen: string) => boolean, opts?: { approve?: boolean; timeoutMs?: number }): Promise<void>;
  /** Wait until the output has been still for `ms`. */
  settle(ms?: number): Promise<void>;
  /** Save the output so far as fixture `name`. */
  save(name: string): void;
}

interface Scene {
  name: string;
  run(stage: Stage): Promise<void>;
}

const PERMISSION_PROMPT = /Do you want to (proceed|make this edit|create)/;
const INPUT_READY = /^❯/m;
// Claude Code's spinner line while a turn runs.
const WORKING = /esc to interrupt/i;

/** The mode indicator's row: the last row that names a mode. */
function modeLine(screen: string): string {
  return screen.split('\n').reverse().find((l) => /(mode|accept edits|bypass permissions) on/.test(l)) ?? '';
}

/**
 * Press shift+tab until the indicator reads `phrase` ("plan mode on"). Each
 * press is waited on until the indicator changes, as the bot does: a second
 * press sent before the first shows goes one mode further.
 */
async function cycleTo(s: Stage, phrase: string): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const before = modeLine(s.screen());
    if (before.toLowerCase().includes(phrase)) return;
    s.keys(SHIFT_TAB);
    await s.until(`the mode after shift+tab (from "${before.trim()}")`, (t) => modeLine(t) !== before && modeLine(t) !== '', { approve: false, timeoutMs: 5000 });
    await s.settle(500);
  }
  throw new Error(`shift+tab never reached "${phrase}": ${modeLine(s.screen()).trim()}`);
}

const SCENES: Scene[] = [
  {
    name: 'idle',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t));
      await s.settle();
      s.save('idle');
    },
  },
  {
    name: 'modes',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t) && modeLine(t) !== '');
      await s.settle();
      // Each mode the cycle reaches, whichever one claude launched in.
      for (const [phrase, name] of [
        ['manual mode on', 'mode-manual'],
        ['accept edits on', 'mode-accept-edits'],
        ['plan mode on', 'mode-plan'],
        ['auto mode on', 'mode-auto'],
      ] as const) {
        await cycleTo(s, phrase);
        s.save(name);
      }
    },
  },
  {
    name: 'reply',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t));
      await s.send('Reply with exactly these words and nothing else: fixture reply ok');
      await s.until('the reply', (t) => /fixture reply ok/i.test(t.split('\n').filter((l) => !l.includes('Reply with')).join('\n')) && !WORKING.test(t));
      await s.settle(2000);
      s.save('reply');
    },
  },
  {
    name: 'suggestion',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t));
      // The box after a turn: the last row with its mark, and nothing in it until the suggestion comes.
      const suggested = (t: string) => !WORKING.test(t) && /^❯\s+\S/.test(t.split('\n').filter((l) => l.startsWith('❯')).at(-1) ?? '');
      await s.send('Write a small script fizz.py that prints fizzbuzz to 20. Do not run it.');
      await s.until('the first turn to end', (t) => /fizz\.py/.test(t) && /· done|for \d+s/.test(t) && !WORKING.test(t));
      await s.settle(2000);
      await s.send('Add a --limit argument to it. Do not run or test it yet.');
      await s.until('a suggestion', (t) => (t.match(/--limit/g)?.length ?? 0) > 2 && suggested(t));
      await s.settle();
      s.save('suggestion');
    },
  },
  {
    name: 'bash',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t) && modeLine(t) !== '');
      // In manual mode, so the command asks first (auto would just run it).
      await cycleTo(s, 'manual mode on');
      await s.send(
        'Use the Bash tool to run exactly this command, in the foreground, and nothing else: ' +
          'for i in $(seq 1 60); do echo tick $i; sleep 1; done',
      );
      await s.until('the permission prompt', (t) => PERMISSION_PROMPT.test(t), { approve: false });
      await s.settle();
      s.save('permission-bash');
      s.keys('\r');
      await s.until('the ctrl+b hint', (t) => /ctrl\+b/.test(t) && /tick \d/.test(t), { approve: false });
      await s.settle(500);
      s.save('running-bash');
      s.keys(ESC);
    },
  },
  {
    name: 'plan-approval',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t) && modeLine(t) !== '');
      await cycleTo(s, 'plan mode on');
      await s.send(
        'Plan this: create a file named hello.txt that contains the word hi. ' +
          'Keep the plan to two lines and present it for approval straight away, without exploring.',
      );
      await s.until('the plan approval', (t) => /Would you like to proceed/i.test(t), { approve: false });
      await s.settle();
      s.save('plan-approval');
    },
  },
  {
    name: 'ask-user-question',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t));
      await s.send(
        'Use the AskUserQuestion tool to ask me one question, "Tea or coffee?", ' +
          'with exactly two options, Tea and Coffee. Do nothing else.',
      );
      await s.until('the question', (t) => /Tea/.test(t) && /Coffee/.test(t) && /Enter to select|to navigate/i.test(t), { approve: false });
      await s.settle();
      s.save('ask-user-question');
    },
  },
  {
    name: 'model-picker',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t));
      await s.send('/model');
      await s.until('the model list', (t) => /Haiku/i.test(t) && /Esc to (cancel|exit)/i.test(t));
      await s.settle();
      s.save('model-picker');
    },
  },
  {
    name: 'btw',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t));
      await s.send('/btw what is two plus two? Answer with one word.');
      await s.until('the answer', (t) => /c to copy/.test(t));
      await s.settle();
      s.save('btw');
    },
  },
  {
    name: 'tasks',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t));
      await s.send(
        'Use the Bash tool with run_in_background set to true to run exactly: sleep 600. ' +
          'Then end your turn without waiting for it.',
      );
      await s.until('the turn to end', (t) => /background/i.test(t) && !WORKING.test(t) && INPUT_READY.test(t));
      await s.settle(2000);
      await s.send('/tasks');
      await s.until('the tasks overlay', (t) => /sleep 600/.test(t) && /Esc to (close|exit|cancel)|↑\/↓/i.test(t));
      await s.settle();
      s.save('tasks');
    },
  },
  // The dialogs with a text field, each before and after something is typed in it.
  {
    name: 'add-dir',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t));
      await s.send('/add-dir');
      await s.until('the dialog', (t) => /Add directory/i.test(t) && /Esc to cancel/i.test(t));
      await s.settle();
      s.save('add-dir');
      s.keys('/tmp');
      await s.settle();
      s.save('add-dir-typed');
    },
  },
  {
    name: 'export-name',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t));
      await s.send('Reply with exactly these words and nothing else: fixture reply ok');
      await s.until('the reply', (t) => /fixture reply ok/i.test(t.split('\n').filter((l) => !l.includes('Reply with')).join('\n')) && !WORKING.test(t));
      await s.settle();
      await s.send('/export');
      await s.until('where to export to', (t) => /Save to file/i.test(t));
      await s.settle();
      // The second row, below Copy to clipboard.
      s.keys('\x1b[B');
      await s.settle(500);
      s.keys('\r');
      await s.until('the file name', (t) => /filename|file name/i.test(t) && !/Copy to clipboard/i.test(t));
      await s.settle();
      s.save('export-name');
    },
  },
  {
    name: 'config-search',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t));
      await s.send('/config');
      await s.until('the settings', (t) => /Auto-compact/i.test(t));
      await s.settle();
      s.save('config');
      s.keys('verb');
      await s.settle();
      s.save('config-search');
    },
  },
  {
    name: 'permissions',
    async run(s) {
      await s.until('the input box', (t) => INPUT_READY.test(t));
      await s.send('/permissions');
      await s.until('the rules', (t) => /Add a new rule/i.test(t));
      await s.settle();
      s.save('permissions');
    },
  },
];

const saved: string[] = [];
const failed: string[] = [];

function cleanEnv(): Record<string, string> {
  const keep = ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'SHELL', 'TMPDIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];
  const env: Record<string, string> = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k]!;
  return {
    ...env,
    TERM: 'xterm-256color',
    // As the bot's ptys: the classic renderer, no feedback survey.
    CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1',
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
    // A capture must not update the binary it is capturing.
    DISABLE_AUTOUPDATER: '1',
  };
}

async function runScene(scene: Scene): Promise<void> {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), `tui-capture-${scene.name}-`));
  const settings = JSON.stringify({ editorMode: 'normal', statusLine: { type: 'command', command: '' } });
  const sessionId = randomUUID();
  const pty: IPty = spawn(
    claudeBin,
    ['--model', MODEL, '--session-id', sessionId, '--setting-sources', 'project,local', '--strict-mcp-config', '--settings', settings],
    { name: 'xterm-256color', cols: COLS, rows: ROWS, cwd: workdir, env: cleanEnv() },
  );
  const xterm = new Terminal({ cols: COLS, rows: ROWS, scrollback: 1000, allowProposedApi: true });
  let output = '';
  let lastData = Date.now();
  let exited = false;
  pty.onData((d) => {
    output += d;
    lastData = Date.now();
    xterm.write(d);
  });
  pty.onExit(() => { exited = true; });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const screen = () => {
    const buf = xterm.buffer.active;
    const rows: string[] = [];
    for (let i = buf.baseY; i < buf.baseY + xterm.rows; i++) rows.push(buf.getLine(i)?.translateToString(true) ?? '');
    return rows.join('\n');
  };
  // A fresh folder can get the trust dialog once.
  const trust = () => {
    if (/trust this folder|Do you trust the files/i.test(screen())) pty.write('\r');
  };

  const stage: Stage = {
    screen,
    keys: (data) => pty.write(data),
    async send(text) {
      pty.write(text);
      await sleep(400);
      pty.write('\r');
      await sleep(300);
    },
    async until(what, test, { approve = true, timeoutMs = WAIT_MS } = {}) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (exited) throw new Error(`claude exited while waiting for ${what}`);
        trust();
        const t = screen();
        if (test(t)) return;
        if (approve && PERMISSION_PROMPT.test(t)) pty.write('\r');
        await sleep(250);
      }
      throw new Error(`no ${what} within ${timeoutMs / 1000}s`);
    },
    async settle(ms = 1500) {
      // Output a key or a prompt sets off can take a moment to start.
      await sleep(300);
      const deadline = Date.now() + 20_000;
      while (Date.now() - lastData < ms && Date.now() < deadline) await sleep(100);
    },
    save(name) {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      fs.writeFileSync(path.join(OUT_DIR, `${name}.ansi.gz`), gzipSync(Buffer.from(output, 'utf8'), { level: 9 }));
      saved.push(name);
      console.log(`  saved ${name}`);
    },
  };

  try {
    await scene.run(stage);
  } catch (error) {
    failed.push(scene.name);
    const message = error instanceof Error ? error.message : String(error);
    console.error(`  FAILED: ${message}`);
    stage.save(`${scene.name}.failed`);
    console.error(screen().split('\n').map((l) => `  | ${l}`).join('\n'));
  } finally {
    pty.write(CTRL_C);
    pty.write(CTRL_C);
    await sleep(500);
    if (!exited) pty.kill();
    xterm.dispose();
    fs.rmSync(workdir, { recursive: true, force: true });
    // The session log claude kept for the scratch folder.
    const slug = workdir.replace(/[^A-Za-z0-9]/g, '-');
    fs.rmSync(path.join(os.homedir(), '.claude', 'projects', slug), { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const words = process.argv.slice(2);
  const scenes = words.length ? SCENES.filter((s) => words.some((w) => s.name.includes(w))) : SCENES;
  const version = execFileSync(claudeBin, ['--version'], { encoding: 'utf8', env: cleanEnv() }).trim();
  const semver = /\d+\.\d+\.\d+/.exec(version)?.[0];
  if (!semver) throw new Error(`can't read a version from "${version}"`);
  console.log(`Capturing Claude Code ${semver} (${claudeBin}), model ${MODEL}`);

  // Leftovers of a failed scene from an earlier run.
  for (const f of fs.existsSync(OUT_DIR) ? fs.readdirSync(OUT_DIR) : []) {
    if (f.includes('.failed.') && scenes.some((s) => f.startsWith(`${s.name}.`))) fs.rmSync(path.join(OUT_DIR, f));
  }
  for (const scene of scenes) {
    console.log(`${scene.name}`);
    await runScene(scene);
  }
  fs.writeFileSync(path.join(OUT_DIR, 'cli-version.json'), JSON.stringify({ version: semver, captured: new Date().toISOString().slice(0, 10) }, null, 2) + '\n');

  console.log(`\n${saved.length} screens saved for ${semver}${failed.length ? `; failed: ${failed.join(', ')}` : ''}.`);
  console.log('Next: npm test -- tui-fixtures, then set TESTED_CLAUDE_VERSION in src/claude/tested-cli-version.ts.');
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
