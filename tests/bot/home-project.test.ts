import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-home-'));
fs.mkdirSync(path.join(workspace, 'sjs'));
fs.mkdirSync(path.join(workspace, 'site'));
fs.mkdirSync(path.join(workspace, 'elsewhere'));

vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return { ...actual, config: { ...actual.config, WORKSPACE_DIR: workspace, HOME_PROJECT: 'sjs' } };
});

const createSession = vi.fn((_key: string, dir: string) => ({ workingDirectory: dir }));
let restorable: { workingDirectory: string } | undefined;
vi.mock('../../src/claude/session-manager.js', () => ({
  sessionManager: {
    getOrRestoreSession: () => ({ session: restorable, restored: !!restorable }),
    createSession,
  },
}));

let live = false;
vi.mock('../../src/providers/claude-provider.js', () => ({ getPtyProvider: () => ({ hasLiveSession: () => live }) }));

// Where each chat said new threads start (`/dir <path> new`).
const newThreadProjects = new Map<number, string>();
vi.mock('../../src/providers/user-preferences.js', () => ({
  userPreferences: { getNewThreadProject: (chatId: number) => newThreadProjects.get(chatId) },
}));

const { homeProject, isHomeProject, startProject } = await import('../../src/utils/home-project.js');
const { requireSession } = await import('../../src/bot/handlers/session-guard.js');

afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('home project', () => {
  beforeAll(() => createSession.mockClear());

  it('resolves HOME_PROJECT against the workspace', () => {
    expect(homeProject()).toBe(path.join(workspace, 'sjs'));
    expect(isHomeProject(path.join(workspace, 'sjs/'))).toBe(true);
    expect(isHomeProject(path.join(workspace, 'other'))).toBe(false);
    expect(isHomeProject(undefined)).toBe(false);
  });

  it('starts a conversation there when there is nothing to restore', async () => {
    restorable = undefined;
    const reply = vi.fn();

    const session = await requireSession({ reply } as never, '1:2');

    expect(createSession).toHaveBeenCalledWith('1:2', path.join(workspace, 'sjs'));
    expect(session?.workingDirectory).toBe(path.join(workspace, 'sjs'));
    expect(reply).not.toHaveBeenCalled();
  });

  it('restores the last conversation rather than start a new one', async () => {
    createSession.mockClear();
    restorable = { workingDirectory: path.join(workspace, 'elsewhere') };
    const reply = vi.fn().mockResolvedValue({});

    const session = await requireSession({ reply } as never, '1:2');

    expect(createSession).not.toHaveBeenCalled();
    expect(session?.workingDirectory).toBe(path.join(workspace, 'elsewhere'));
  });
});

describe('a conversation whose folder is gone', () => {
  const gone = path.join(workspace, 'old-name');

  it('says so instead of going on somewhere else', async () => {
    createSession.mockClear();
    restorable = { workingDirectory: gone };
    const reply = vi.fn().mockResolvedValue({});

    expect(await requireSession({ reply } as never, '1:2')).toBeNull();

    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0]![0]).toContain(gone);
    expect(createSession).not.toHaveBeenCalled();
  });

  it('goes on while its claude still runs', async () => {
    restorable = { workingDirectory: gone };
    live = true;
    try {
      expect((await requireSession({ reply: vi.fn().mockResolvedValue({}) } as never, '1:2'))?.workingDirectory).toBe(gone);
    } finally {
      live = false;
    }
  });
});

describe('where new threads start', () => {
  afterAll(() => newThreadProjects.clear());

  it('is the home project when the chat chose nothing', () => {
    expect(startProject('1:2')).toBe(path.join(workspace, 'sjs'));
  });

  it("is the chat's choice, in every thread of that chat only", async () => {
    newThreadProjects.set(1, path.join(workspace, 'site'));

    expect(startProject('1:2')).toBe(path.join(workspace, 'site'));
    expect(startProject('1')).toBe(path.join(workspace, 'site'));
    expect(startProject('3:2')).toBe(path.join(workspace, 'sjs'));

    createSession.mockClear();
    restorable = undefined;
    await requireSession({ reply: vi.fn() } as never, '1:9');
    expect(createSession).toHaveBeenCalledWith('1:9', path.join(workspace, 'site'));
  });

  it('falls back to the home project once the chosen one is gone', () => {
    newThreadProjects.set(1, path.join(workspace, 'gone'));
    expect(startProject('1:2')).toBe(path.join(workspace, 'sjs'));
  });
});
