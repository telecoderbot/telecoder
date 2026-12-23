/**
 * Every message records that its conversation was used, with what was said last:
 * /threadcleanup, /threads, /resume and the restore after a restart go by it.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const mocked = { ...actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
  return { ...mocked, default: mocked };
});
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-last-used-'));
process.env.TELECODER_TEST_HOME = home;

const agent = vi.hoisted(() => ({ turn: async (): Promise<{ text: string; toolsUsed: string[] }> => ({ text: '', toolsUsed: [] }) }));
vi.mock('../../src/providers/claude-provider.js', () => ({
  claudeProvider: { sendToAgent: () => agent.turn() },
  getPtyProvider: () => ({}),
}));
vi.mock('../../src/claude/shell-mode-gate.js', () => ({ screenShellCommand: async () => ({ proceed: true }) }));
const hold = vi.hoisted(() => ({ outcome: { proceed: true } as { proceed: boolean; message?: string } }));
vi.mock('../../src/claude/prompt-hold.js', () => ({ screenPrompt: async () => hold.outcome }));

const { sessionManager } = await import('../../src/claude/session-manager.js');
const { sessionHistory } = await import('../../src/claude/session-history.js');
const { sendToAgent } = await import('../../src/providers/provider-router.js');

const KEY = '1';
const LONG_AGO = '2026-11-01T10:00:00.000Z';
const entry = () => sessionHistory.getLastSession(KEY)!;

beforeEach(() => {
  hold.outcome = { proceed: true };
  agent.turn = async () => ({ text: 'the answer', toolsUsed: [] });
  sessionManager.createSession(KEY, home);
  entry().lastActivity = LONG_AGO;
  entry().lastAssistantPreview = 'an older answer';
});

afterAll(() => {
  delete process.env.TELECODER_TEST_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('a message to Claude', () => {
  it('counts as use, and is kept with its reply', async () => {
    await sendToAgent(KEY, 'the question');
    expect(entry().lastActivity > LONG_AGO).toBe(true);
    expect(entry().lastMessagePreview).toBe('the question');
    expect(entry().lastAssistantPreview).toBe('the answer');
  });

  it('counts from the moment it is sent, without the reply before it', async () => {
    let during: { lastActivity: string; lastAssistantPreview?: string } | undefined;
    agent.turn = async () => { during = { ...entry() }; throw new Error('interrupted'); };
    await expect(sendToAgent(KEY, 'the question')).rejects.toThrow('interrupted');
    expect(during!.lastActivity > LONG_AGO).toBe(true);
    expect(during!.lastAssistantPreview).toBeUndefined();
  });

  it('counts without text, as a picture has none', async () => {
    await sendToAgent(KEY, '');
    expect(entry().lastActivity > LONG_AGO).toBe(true);
  });

  it('leaves its reply off a conversation started meanwhile', async () => {
    agent.turn = async () => {
      sessionManager.startNewConversation(KEY);
      return { text: 'the answer', toolsUsed: [] };
    };
    const before = entry().conversationId;
    await sendToAgent(KEY, 'the question');
    expect(entry().conversationId).not.toBe(before);
    expect(entry().lastAssistantPreview).toBeUndefined();
  });

  it('does not count when it was held back', async () => {
    hold.outcome = { proceed: false, message: 'held' };
    await sendToAgent(KEY, 'the question');
    expect(entry().lastActivity).toBe(LONG_AGO);
  });
});
