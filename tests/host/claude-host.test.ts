/**
 * The Claude host, as a real process with real ptys (a shell stands in for
 * claude), and the bot's end of it. A "restart" here is a fresh copy of the
 * bot-side module, as a respawned worker has.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import headless from '@xterm/headless';
import { startClaudeHost, type ClaudeHostProcess } from '../../src/host/host-process.js';

const entry = path.resolve('src/host/claude-host.ts');
const options = { name: 'xterm-256color', cols: 80, rows: 10, cwd: os.tmpdir(), env: { PATH: process.env.PATH } };

let dir: string;
let host: ClaudeHostProcess;

async function bot(id = '111') {
  vi.resetModules();
  const backend = await import('../../src/claude/pty-backend.js');
  const ipc = await import('../../src/claude/ipc-server.js');
  expect(await backend.connectClaudeHost(id, host.socketPath)).toBe(true);
  return { ...backend, ipc };
}

async function until(what: () => boolean, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!what()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function call(ipc: { getIpcPort(): number; getIpcToken(): string }, route: string, body: unknown, signal?: AbortSignal) {
  return fetch(`http://127.0.0.1:${ipc.getIpcPort()}${route}`, {
    method: 'POST',
    headers: { 'X-TeleCoder-Token': ipc.getIpcToken(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-host-'));
  host = startClaudeHost(entry, dir);
});

afterEach(async () => {
  await host.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the Claude host', { timeout: 30_000 }, () => {
  it('runs a pty like node-pty does', async () => {
    const { spawnPty } = await bot();
    const pty = spawnPty('bash', ['-c', 'read line; echo "got $line"; exit 3'], options);
    let out = '';
    const exit = vi.fn();
    pty.onData((d) => { out += d; });
    pty.onExit(exit);
    pty.write('hello\r');
    await until(() => exit.mock.calls.length > 0);
    expect(out).toContain('got hello');
    expect(exit).toHaveBeenCalledWith(expect.objectContaining({ exitCode: 3 }));
  });

  it('keeps a pty, its screen and its meta over a restart of the bot', async () => {
    const first = await bot();
    const pty = first.spawnPty('bash', ['-c', 'echo before; read a; echo "while away: $a"; read b; echo "after: $b"; sleep 60'], options);
    let out = '';
    pty.onData((d) => { out += d; });
    await until(() => out.includes('before'));
    first.keepWithClaude(pty, { note: 'x' });
    // Its output lands after the bot has gone.
    pty.write('one\r');
    await first.leaveClaudeHost();
    // Or what the next bot goes on with would be finished by this one as well.
    expect(first.claudesOutliveRestart()).toBe(true);
    await new Promise((r) => setTimeout(r, 300));

    const second = await bot();
    const [claude] = second.runningClaudes();
    expect(claude.meta).toEqual({ note: 'x' });
    expect(claude.pty.pid).toBe(pty.pid);
    // Said before anyone listens: must not be lost.
    claude.pty.write('two\r');
    await new Promise((r) => setTimeout(r, 300));
    const xterm = new headless.Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    xterm.write(claude.screen);
    claude.pty.onData((d) => xterm.write(d));
    await new Promise<void>((r) => { xterm.write('', r); });
    const screen = Array.from({ length: 10 }, (_, y) => xterm.buffer.active.getLine(y)!.translateToString(true)).join('\n');
    expect(screen).toMatch(/before\n[\s\S]*while away: one\n[\s\S]*after: two/);
    expect(second.runningClaudes()).toEqual([]);
  });

  it('tells a bot that takes over a pty when it exits, however early', async () => {
    const first = await bot();
    const pty = first.spawnPty('bash', ['-c', 'read a; exit 4'], options);
    await until(() => pty.pid > 0);
    await first.leaveClaudeHost();
    const second = await bot();
    const [claude] = second.runningClaudes();
    claude.pty.write('go\r');
    await new Promise((r) => setTimeout(r, 300));
    const exit = vi.fn();
    claude.pty.onExit(exit);
    await until(() => exit.mock.calls.length > 0);
    expect(exit).toHaveBeenCalledWith(expect.objectContaining({ exitCode: 4 }));
  });

  it('holds a hook that comes while the bot is away, and lets the next bot answer it', async () => {
    const first = await bot();
    first.takeRequests();
    const { port, token } = { port: first.ipc.getIpcPort(), token: first.ipc.getIpcToken() };
    await first.leaveClaudeHost();

    const answer = call(first.ipc, '/hook/test', { session_id: 's1', n: 7 });
    await new Promise((r) => setTimeout(r, 200));

    const second = await bot();
    // Same address: it is in the arguments and environment of running claudes.
    expect([second.ipc.getIpcPort(), second.ipc.getIpcToken()]).toEqual([port, token]);
    const handler = vi.fn((_turn: unknown, body: Record<string, unknown>) => ({ doubled: (body.n as number) * 2 }));
    second.ipc.registerIpcHandler('/hook/test', handler);
    second.ipc.registerActiveTurn('s1', { sessionKey: '1', options: {} });
    await new Promise((r) => setTimeout(r, 200));
    expect(handler).not.toHaveBeenCalled(); // not until the bot says it is ready
    second.takeRequests();
    expect(await (await answer).json()).toEqual({ doubled: 14 });
  });

  it('gives a request the bot left unanswered to the next bot', async () => {
    const first = await bot();
    const stuck = vi.fn(() => new Promise(() => {}));
    first.ipc.registerIpcHandler('/mcp/ask', stuck);
    first.ipc.registerActiveTurn('s1', { sessionKey: '1', options: {} });
    first.takeRequests();
    const answer = call(first.ipc, '/mcp/ask', { session_id: 's1' });
    await until(() => stuck.mock.calls.length === 1);
    await first.leaveClaudeHost();

    const second = await bot();
    second.ipc.registerIpcHandler('/mcp/ask', () => ({ answer: 'yes' }));
    second.ipc.registerActiveTurn('s1', { sessionKey: '1', options: {} });
    second.takeRequests();
    expect(await (await answer).json()).toEqual({ answer: 'yes' });
  });

  it('drops a held tool call whose caller hung up, but still reports a hook', async () => {
    const first = await bot();
    first.takeRequests();
    await first.leaveClaudeHost();
    const hangUp = new AbortController();
    const calls = ['/mcp/ask', '/hook/preToolUse', '/hook/postToolUse']
      .map((route) => call(first.ipc, route, { session_id: 's1' }, hangUp.signal).catch(() => 'gone'));
    await new Promise((r) => setTimeout(r, 200));
    hangUp.abort();
    await Promise.all(calls);
    await new Promise((r) => setTimeout(r, 200));

    const second = await bot();
    const seen: string[] = [];
    for (const route of ['/mcp/ask', '/hook/preToolUse', '/hook/postToolUse']) {
      second.ipc.registerIpcHandler(route, () => { seen.push(route); });
    }
    second.ipc.registerActiveTurn('s1', { sessionKey: '1', options: {} });
    second.takeRequests();
    await until(() => seen.length > 0);
    await new Promise((r) => setTimeout(r, 200));
    expect(seen).toEqual(['/hook/postToolUse']);
  });

  it('aborts a request the bot is answering when its caller hangs up', async () => {
    const only = await bot();
    let aborted = false;
    const started = vi.fn();
    only.ipc.registerIpcHandler('/mcp/ask', (_t, _b, signal) => new Promise(() => {
      started();
      signal.addEventListener('abort', () => { aborted = true; });
    }));
    only.ipc.registerActiveTurn('s1', { sessionKey: '1', options: {} });
    only.takeRequests();
    const hangUp = new AbortController();
    const answer = call(only.ipc, '/mcp/ask', { session_id: 's1' }, hangUp.signal).catch(() => 'gone');
    await until(() => started.mock.calls.length > 0);
    hangUp.abort();
    await answer;
    await until(() => aborted);
  });

  it('turns away a call without the token', async () => {
    const only = await bot();
    const res = await fetch(`http://127.0.0.1:${only.ipc.getIpcPort()}/hook/stop`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
  });

  it('keeps two bots apart', async () => {
    const a = await bot('111');
    a.spawnPty('bash', ['-c', 'sleep 60'], options);
    const b = await bot('222');
    expect(b.runningClaudes()).toEqual([]);
    expect(b.ipc.getIpcToken()).not.toBe(a.ipc.getIpcToken());
  });

  it('ends the ptys of a bot the launcher let go of', async () => {
    const first = await bot();
    const pty = first.spawnPty('bash', ['-c', 'sleep 60'], options);
    await until(() => pty.pid > 0);
    await first.leaveClaudeHost();
    host.release('111');
    await until(() => !alive(pty.pid));
  });

  it('ends every pty when it stops', async () => {
    const first = await bot();
    const pty = first.spawnPty('bash', ['-c', 'sleep 60'], options);
    await until(() => pty.pid > 0);
    await first.leaveClaudeHost();
    await host.stop();
    expect(alive(pty.pid)).toBe(false);
  });

  it('leaves the bot running claudes itself once it has crashed', async () => {
    const only = await bot();
    const pty = only.spawnPty('bash', ['-c', 'echo $PPID; sleep 60'], options);
    let out = '';
    const exit = vi.fn();
    pty.onData((d) => { out += d; });
    pty.onExit(exit);
    await until(() => /\d+/.test(out));
    process.kill(Number(/\d+/.exec(out)![0]), 'SIGKILL');
    await until(() => exit.mock.calls.length > 0);
    expect(only.claudesOutliveRestart()).toBe(false);
    const own = only.spawnPty('bash', ['-c', 'echo here'], options);
    let said = '';
    own.onData((d) => { said += d; });
    await until(() => said.includes('here'));
    expect((await call(only.ipc, '/hook/nothing', {})).status).toBe(404);
  });
});

describe('a bot without a Claude host', () => {
  it('has none to use when it runs on its own', async () => {
    vi.resetModules();
    const { connectClaudeHost, claudesOutliveRestart } = await import('../../src/claude/pty-backend.js');
    expect(await connectClaudeHost('111', undefined)).toBe(false);
    expect(claudesOutliveRestart()).toBe(false);
  });
});
