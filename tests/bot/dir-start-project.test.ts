/**
 * /dir and where new threads start: `new` sets it, and on a bot without a
 * home project the first /dir in a chat with threads sets it too, since new
 * threads would otherwise have nowhere to start. Later ones leave it alone.
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const fx = vi.hoisted(() => {
  const nodeFs = process.getBuiltinModule('fs');
  const nodeOs = process.getBuiltinModule('os');
  const nodePath = process.getBuiltinModule('path');
  const home = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'telecoder-dir-start-'));
  return { home, replies: [] as { text: string; buttons: string[] }[], sessions: new Map<string, { workingDirectory: string }>() };
});

const workspace = path.join(fx.home, 'projects');
for (const p of ['sjs', 'site', 'other']) fs.mkdirSync(path.join(workspace, p), { recursive: true });

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => fx.home }, homedir: () => fx.home };
});

vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return { ...actual, config: { ...actual.config, WORKSPACE_DIR: path.join(fx.home, 'projects'), HOME_PROJECT: undefined } };
});

vi.mock('../../src/claude/session-manager.js', () => ({
  sessionManager: {
    getSession: (key: string) => fx.sessions.get(key),
    setWorkingDirectory: (key: string, dir: string) => fx.sessions.set(key, { workingDirectory: dir }),
    getOrRestoreSession: (key: string) => ({ session: fx.sessions.get(key), restored: false }),
    createSession: (key: string, dir: string) => {
      fx.sessions.set(key, { workingDirectory: dir });
      return fx.sessions.get(key);
    },
  },
}));
vi.mock('../../src/claude/session-history.js', () => ({ sessionHistory: { getLastSession: () => undefined } }));
vi.mock('../../src/providers/provider-router.js', () => ({ clearConversation: () => {} }));
vi.mock('../../src/claude/prewarm.js', () => ({ prewarmClaude: async () => {} }));
vi.mock('../../src/bot/handlers/command/topic.js', () => ({ clearTopic: () => {} }));
vi.mock('../../src/bot/handlers/command/shared.js', () => ({
  parseCallback: () => null,
  projectStatusSuffix: () => ({ text: '', entities: [] }),
  resumeCommandMessage: () => ({ text: '', entities: [] }),
  withBackToPrevious: (text: unknown) => ({ text, options: {} }),
}));
vi.mock('../../src/telegram/send.js', () => ({
  replyFormatted: async (_ctx: unknown, msg: { text: string }, opts?: { reply_markup?: { inline_keyboard: { text: string }[][] } }) => {
    fx.replies.push({ text: msg.text, buttons: (opts?.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.text) });
  },
  editCallbackMessage: async () => {},
}));

const { handleDir } = await import('../../src/bot/handlers/command/project.js');
const { startProject } = await import('../../src/utils/home-project.js');

const CHAT = 42;

function dir(args: string, thread?: number): Promise<void> {
  const ctx = {
    chat: { id: CHAT },
    message: { text: `/dir ${args}`, ...(thread === undefined ? {} : { is_topic_message: true, message_thread_id: thread }) },
  };
  return handleDir(ctx as never);
}

const p = (name: string) => path.join(workspace, name);
const last = () => fx.replies.at(-1)!;

afterAll(() => fs.rmSync(fx.home, { recursive: true, force: true }));

beforeEach(async () => {
  fx.replies.length = 0;
  fx.sessions.clear();
  const { userPreferences } = await import('../../src/providers/user-preferences.js');
  userPreferences.setNewThreadProject(CHAT, undefined);
});

describe('where new threads start, on a bot without a home project', () => {
  it('is set by the first /dir in a thread, and said so', async () => {
    await dir('sjs', 7);

    expect(startProject(`${CHAT}:9`)).toBe(p('sjs'));
    expect(last().text).toContain('📌 New threads in this chat start in sjs too, since none was set.');
    expect(last().buttons).not.toContain('📌 Start new threads here');
  });

  it('is left alone by a later /dir, which offers the button instead', async () => {
    await dir('sjs', 7);
    await dir('site', 8);

    expect(startProject(`${CHAT}:9`)).toBe(p('sjs'));
    expect(last().text).not.toContain('📌');
    expect(last().buttons).toContain('📌 Start new threads here');
  });

  it('moves with `new`', async () => {
    await dir('sjs', 7);
    await dir('site new', 8);

    expect(startProject(`${CHAT}:9`)).toBe(p('site'));
    expect(fx.sessions.get(`${CHAT}:8`)?.workingDirectory).toBe(p('site'));
    expect(last().text).toContain('📌 New threads in this chat start in site.');
  });

  it('moves to the current project with `/dir new` alone', async () => {
    await dir('sjs', 7);
    await dir('other', 8);
    await dir('new', 8);

    expect(startProject(`${CHAT}:9`)).toBe(p('other'));
  });

  it('is not set by a /dir in a chat without threads', async () => {
    await dir('sjs');

    expect(startProject(String(CHAT))).toBeUndefined();
    expect(last().text).not.toContain('📌');
  });
});

describe('a folder called new', () => {
  it('is opened, not taken as the word', async () => {
    fs.mkdirSync(p('new'));
    try {
      await dir('new', 7);
      expect(fx.sessions.get(`${CHAT}:7`)?.workingDirectory).toBe(p('new'));
    } finally {
      fs.rmSync(p('new'), { recursive: true });
    }
  });
});
