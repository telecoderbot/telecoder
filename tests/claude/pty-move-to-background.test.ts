/**
 * /ctrlb at the pty: Claude Code's Ctrl+B pressed for a chat.
 *
 * The key means "move it to the background" only while a foreground command
 * is running, and Claude Code says so on screen. Anywhere else it moves the
 * cursor in the input box, or lands in a dialog, so the provider presses it
 * only on that offer, and reports the move once the offer is gone.
 */

import { describe, it, expect, vi } from 'vitest';
import type headless from '@xterm/headless';

const fake = vi.hoisted(() => {
  process.env.CLAUDE_BIN = '/bin/true';
  class FakeTerm {
    pid = 4242;
    writes: string[] = [];
    failWrites = false;
    /** What the fake claude does with a keystroke. */
    onKey: (data: string) => void = () => {};
    onData() { return { dispose() {} }; }
    onExit() { return { dispose() {} }; }
    write(data: string) {
      if (this.failWrites) throw new Error('pty gone');
      this.writes.push(data);
      this.onKey(data);
    }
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

const KEY = '777';
const RULE = '─'.repeat(100);
const FOOT = [RULE, '❯ ', RULE, '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt'];
const RUNNING = [
  '● Bash(npm test)',
  '  ⎿  tick 3',
  '     … +3 lines (7s)',
  '     (ctrl+b to run in background)',
  '',
  '* Accomplishing… (8s · ↓ 91 tokens)',
  ...FOOT,
];
const MOVED = [
  '● Bash(npm test)',
  '  ⎿  Running in the background (↓ to manage)',
  '',
  '* Accomplishing… (10s · ↓ 204 tokens)',
  ...FOOT,
];
const THINKING = ['● Reading the tests.', '', '* Accomplishing… (3s)', ...FOOT];
const REBOUND = RUNNING.map((row) => row.replace('ctrl+b', 'alt+b'));
// A permission dialog over a command that is still running.
const DIALOG = [
  ...RUNNING.slice(0, 5),
  RULE,
  ' Bash command',
  '',
  '   rm -rf build',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. No',
  '',
  ' Esc to cancel',
];

interface Session { xterm: headless.Terminal; onBackgroundHint?: (offered: boolean) => void }

async function draw(session: Session, lines: string[]): Promise<void> {
  await new Promise<void>((resolve) => session.xterm.write(`\x1b[2J\x1b[H${lines.join('\r\n')}`, resolve));
}

async function makeProvider(lines: string[]) {
  const provider = new PtyProvider();
  const internals = provider as unknown as {
    _getOrCreateSession(key: string): Session;
    _onData(session: Session, chunk: string): void;
  };
  const session = internals._getOrCreateSession(KEY);
  await draw(session, lines);
  return { provider, session, internals, term: fake.terms[fake.terms.length - 1]! };
}

describe('moveToBackground', () => {
  it('presses the key Claude Code offers, and is done when the offer is gone', async () => {
    const { provider, session, term } = await makeProvider(RUNNING);
    term.onKey = (data) => { if (data === '\x02') void draw(session, MOVED); };

    expect(await provider.moveToBackground(KEY)).toEqual({ ok: true });
    expect(term.writes).toEqual(['\x02']);
  });

  it('presses nothing while Claude Code offers no such key', async () => {
    const { provider, term } = await makeProvider(THINKING);

    expect(await provider.moveToBackground(KEY)).toEqual({ ok: false, reason: 'not-offered' });
    expect(term.writes).toEqual([]);
  });

  it('presses nothing into a dialog', async () => {
    const { provider, term } = await makeProvider(DIALOG);

    expect(await provider.moveToBackground(KEY)).toEqual({ ok: false, reason: 'dialog-open' });
    expect(term.writes).toEqual([]);
  });

  it('does not guess at a key it cannot press', async () => {
    const { provider, term } = await makeProvider(REBOUND);

    expect(await provider.moveToBackground(KEY)).toEqual({ ok: false, reason: 'unknown-key', key: 'alt+b' });
    expect(term.writes).toEqual([]);
  });

  it('says so when the command stays in the foreground', async () => {
    // Drawn first: the terminal parses what it is written on a timer of its own.
    const { provider, term } = await makeProvider(RUNNING);
    vi.useFakeTimers();
    try {
      const moving = provider.moveToBackground(KEY);
      await vi.advanceTimersByTimeAsync(4_000);

      expect(await moving).toEqual({ ok: false, reason: 'still-running' });
      expect(term.writes).toEqual(['\x02']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('has nothing to move with no pty, or one that has gone', async () => {
    expect(await new PtyProvider().moveToBackground(KEY)).toEqual({ ok: false, reason: 'no-session' });

    const { provider, term } = await makeProvider(RUNNING);
    term.failWrites = true;
    expect(await provider.moveToBackground(KEY)).toEqual({ ok: false, reason: 'no-session' });
  });
});

describe('the offer reaching the status line', () => {
  it('is passed on when it appears and when it goes, once each', async () => {
    const { session, internals } = await makeProvider(THINKING);
    const told: boolean[] = [];
    session.turn = { options: { onBackgroundHint: (offered) => { told.push(offered); } }, tip: null, backgroundHint: false };

    internals._onData(session, '');
    expect(told).toEqual([]);

    await draw(session, RUNNING);
    internals._onData(session, '');
    internals._onData(session, '');
    expect(told).toEqual([true]);

    await draw(session, MOVED);
    internals._onData(session, '');
    expect(told).toEqual([true, false]);
  });
});
