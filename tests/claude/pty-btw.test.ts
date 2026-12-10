/**
 * /btw at the pty: Claude Code's own side question, typed into the chat's
 * claude and read back from its panel (btw-panel.ts).
 *
 * The keyboard is the hazard. The panel takes `c`, `f` and `x` as its own
 * keys, an Esc with no panel to close interrupts a running turn, and a dialog
 * takes any key as its answer. So keys go in only on seeing what they are for,
 * and nothing else types while a /btw has the panel up.
 */

import { describe, it, expect, vi } from 'vitest';
import type headless from '@xterm/headless';

const fake = vi.hoisted(() => {
  process.env.CLAUDE_BIN = '/bin/true';
  class FakeTerm {
    pid = 4242;
    writes: string[] = [];
    listeners: Array<(d: string) => void> = [];
    /** What the fake claude does with a keystroke. */
    onKey: (data: string) => void = () => {};
    onData(fn: (d: string) => void) {
      this.listeners.push(fn);
      return { dispose: () => { this.listeners = this.listeners.filter((l) => l !== fn); } };
    }
    onExit() { return { dispose() {} }; }
    write(data: string) {
      this.writes.push(data);
      this.onKey(data);
    }
    /** Output from claude, to every listener. */
    emit(data: string) { for (const l of [...this.listeners]) l(data); }
    resize() {}
    kill() {}
  }
  return { FakeTerm, terms: [] as InstanceType<typeof FakeTerm>[] };
});

vi.mock('node-pty', () => ({
  spawn: () => {
    const term = new fake.FakeTerm();
    fake.terms.push(term);
    return term;
  },
}));

vi.mock('../../src/claude/session-manager.js', () => ({
  sessionManager: {
    getSession: () => ({ workingDirectory: process.cwd(), claudeSessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }),
    setClaudeSessionId: () => {},
  },
}));

vi.mock('../../src/claude/ipc-server.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/claude/ipc-server.js')>();
  return { ...actual, getIpcPort: () => 45678 };
});

const { PtyProvider } = await import('../../src/claude/pty-provider.js');

const KEY = '888';
const RULE = '─'.repeat(100);
const BOX = [RULE, '❯ ', RULE, '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'];
const TURN = [
  '● Bash(npm test)',
  '  ⎿  tick 3',
  '     (ctrl+b to run in background)',
  '',
  '* Accomplishing… (8s · ↓ 91 tokens)',
];
const QUESTION = '  /btw what did we decide?';
// As claude 2.1.332 draws it, blank rows included.
const ANSWERING = [...TURN, '', QUESTION, '', '    ✻ Answering…', '', '  Esc to close', '', ...BOX];
const ANSWERED = [...TURN, '', QUESTION, '', '    We kept **SQLite**.', '', '  c to copy · f to fork · Esc to close', '', ...BOX];
const SCROLLS = [...TURN, '', QUESTION, '', '    1. one', '    2. two', '', '  ↑/↓ to scroll · ⇧←/→ to browse · c to copy · f to fork · x to clear history · Esc to close', '', ...BOX];
const CLOSED = [...TURN, '', ...BOX];
const DIALOG = [...TURN, RULE, ' Bash command', '', '   rm -rf build', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel'];

const PASTE = '\x1b[200~/btw what did we decide?\x1b[201~';
const osc52 = (s: string) => `\x1b]52;c;${Buffer.from(s, 'utf8').toString('base64')}\x07`;

interface Session { xterm: headless.Terminal; typing: boolean; btwOpen: boolean; awaitingResumeReplay: boolean }

async function draw(session: Session, lines: string[]): Promise<void> {
  await new Promise<void>((resolve) => session.xterm.write(`\x1b[2J\x1b[H${lines.join('\r\n')}`, resolve));
}

async function makeProvider(lines: string[]) {
  const provider = new PtyProvider();
  const internals = provider as unknown as { _getOrCreateSession(key: string): Session };
  const session = internals._getOrCreateSession(KEY);
  session.awaitingResumeReplay = false;
  await draw(session, lines);
  const term = fake.terms[fake.terms.length - 1]!;
  return { provider, session, term };
}

/** A claude that answers the /btw: the panel on Enter, the copy on `c`, closed on Esc. */
function answers(session: Session, term: InstanceType<typeof fake.FakeTerm>, opts: { panel?: string[]; copy?: string | null; escsToClose?: number } = {}) {
  let escs = 0;
  term.onKey = (data) => {
    if (data === '\r') {
      void draw(session, ANSWERING).then(() => setTimeout(() => void draw(session, opts.panel ?? ANSWERED), 300));
    } else if (data === 'c' && opts.copy !== null) {
      setTimeout(() => term.emit(osc52(opts.copy ?? 'We kept **SQLite**.')), 50);
    } else if (data === '\x1b' && ++escs >= (opts.escsToClose ?? 1)) {
      void draw(session, CLOSED);
    }
  };
}

const keys = (term: InstanceType<typeof fake.FakeTerm>) => term.writes.filter((w) => w !== '\x15');

describe('askBtw', () => {
  it('types /btw, takes the answer from the copy, and closes the panel with one Esc', async () => {
    const { provider, session, term } = await makeProvider(CLOSED);
    answers(session, term);

    const result = await provider.askBtw(KEY, 'what did we decide?');

    expect(result).toEqual({ ok: true, answer: 'We kept **SQLite**.', complete: true });
    expect(keys(term)).toEqual([PASTE, '\r', 'c', '\x1b']);
    expect(session.btwOpen).toBe(false);
  });

  it('takes the whole of an answer the panel scrolls, from the copy', async () => {
    const { provider, session, term } = await makeProvider(CLOSED);
    answers(session, term, { panel: SCROLLS, copy: '1. one\n2. two\n3. three' });

    expect(await provider.askBtw(KEY, 'what did we decide?'))
      .toEqual({ ok: true, answer: '1. one\n2. two\n3. three', complete: true });
  });

  it('falls back to the panel without a copy, and says when that is only the top', async () => {
    const { provider, session, term } = await makeProvider(CLOSED);
    answers(session, term, { panel: SCROLLS, copy: null });

    expect(await provider.askBtw(KEY, 'what did we decide?'))
      .toEqual({ ok: true, answer: '1. one\n2. two', complete: false });
  }, 10_000);

  it('presses Esc again only while the panel is still up', async () => {
    const { provider, session, term } = await makeProvider(CLOSED);
    answers(session, term, { escsToClose: 2 });

    await provider.askBtw(KEY, 'what did we decide?');

    expect(keys(term)).toEqual([PASTE, '\r', 'c', '\x1b', '\x1b']);
  }, 10_000);

  it('types nothing at a dialog', async () => {
    const { provider, term } = await makeProvider(DIALOG);

    expect(await provider.askBtw(KEY, 'what did we decide?')).toEqual({ ok: false, reason: 'dialog-open' });
    expect(term.writes).toEqual([]);
  });

  it('presses nothing when a dialog takes the screen before the answer', async () => {
    const { provider, session, term } = await makeProvider(CLOSED);
    term.onKey = (data) => { if (data === '\r') void draw(session, DIALOG); };

    expect(await provider.askBtw(KEY, 'what did we decide?')).toEqual({ ok: false, reason: 'dialog-open' });
    expect(keys(term)).toEqual([PASTE, '\r']);
  });

  it('waits while a turn types its prompt', async () => {
    const { provider, session, term } = await makeProvider(CLOSED);
    answers(session, term);
    session.typing = true;

    const pending = provider.askBtw(KEY, 'what did we decide?');
    await new Promise((r) => setTimeout(r, 500));
    expect(term.writes).toEqual([]);
    session.typing = false;

    expect((await pending).ok).toBe(true);
  });

  it('keeps other keys off the panel until it is closed', async () => {
    const { provider, session, term } = await makeProvider(CLOSED);
    answers(session, term);

    const btw = provider.askBtw(KEY, 'what did we decide?');
    await new Promise((r) => setTimeout(r, 50));
    // Ctrl+B, which Claude Code offers on the running command in TURN.
    const ctrlB = provider.moveToBackground(KEY);
    await btw;
    await ctrlB;

    const sent = keys(term);
    expect(sent.indexOf('\x02')).toBeGreaterThan(sent.indexOf('\x1b'));
  });

  it('asks a second /btw once the first is closed', async () => {
    const { provider, session, term } = await makeProvider(CLOSED);
    answers(session, term);

    const [a, b] = await Promise.all([
      provider.askBtw(KEY, 'what did we decide?'),
      provider.askBtw(KEY, 'what did we decide?'),
    ]);

    expect(a.ok && b.ok).toBe(true);
    expect(keys(term)).toEqual([PASTE, '\r', 'c', '\x1b', PASTE, '\r', 'c', '\x1b']);
  }, 10_000);
});
