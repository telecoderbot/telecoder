/**
 * Whichever message a restart ends in, it says which build came back: the
 * session recap, or the plain confirmation for a chat that didn't get one.
 * /botstatus says the same at any other time.
 *
 * Drives the real session manager and history store, with home redirected to
 * a scratch dir so nothing here touches the real ~/.telecoder.
 */

import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest';
import { GrammyError, type Bot, type Context } from 'grammy';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const mocked = { ...actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
  return { ...mocked, default: mocked };
});

const running = vi.hoisted(() => ({ build: null as string | null }));
vi.mock('../../src/utils/build-info.js', () => ({ describeRunningBuild: () => running.build }));

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-version-'));
process.env.TELECODER_TEST_HOME = home;

const { BOT_ID, getReloadMarkerPath } = await import('../../src/config.js');
const { sessionManager } = await import('../../src/claude/session-manager.js');
const { autoResumeAfterReload } = await import('../../src/startup/auto-resume.js');
const { notifyInterruptedSessions, notifyRestartComplete } = await import('../../src/startup/notices.js');
const { getStateDir } = await import('../../src/utils/json-store.js');
const { queueRequest } = await import('../../src/claude/request-queue.js');
const { forgetThread } = await import('../../src/bot/deleted-threads.js');
const { takesNothingYet } = await import('../../src/telegram/outbox.js');
const { handleBotStatus } = await import('../../src/bot/handlers/command/admin.js');

/** A subject with what markdown would read as formatting. */
const BUILD = 'abc1234 fix: keep (some) things_tidy. (built just now)';

const sendMessage = vi.fn(async (..._args: unknown[]) => ({ message_id: 1 }));
const bot = { api: { sendMessage, setMyName: vi.fn(async () => true) } } as unknown as Bot;

const sentTexts = () => sendMessage.mock.calls.map((call) => call[1] as string);

/** A chat used moments ago, whose in-memory session the restart has dropped. */
function recentChat(key: string): void {
  sessionManager.createSession(key, home);
  sessionManager.setClaudeSessionId(key, `session-${key}`);
  sessionManager.clearSession(key);
}

/** As a build from before turns outlived the bot left it, going down in the middle of one. */
function leaveCutOff(sessionKey: string, messagePreview: string): void {
  fs.mkdirSync(getStateDir(), { recursive: true });
  fs.writeFileSync(cutOffFile(), JSON.stringify({ entries: [{ sessionKey, messagePreview, startedAt: new Date().toISOString() }] }));
}

const cutOffFile = () => path.join(getStateDir(), `in-flight-${BOT_ID}.json`);

function leaveReloadMarker(): void {
  fs.mkdirSync(path.dirname(getReloadMarkerPath()), { recursive: true });
  fs.writeFileSync(getReloadMarkerPath(), JSON.stringify({ timestamp: new Date().toISOString() }));
}

beforeEach(() => {
  sendMessage.mockClear();
  running.build = BUILD;
});

afterAll(() => {
  delete process.env.TELECODER_TEST_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('the session recap after a restart', () => {
  it('names the build verbatim, with no parse mode', async () => {
    recentChat('1');
    leaveReloadMarker();

    await autoResumeAfterReload(bot, new Set());

    const header = sentTexts().find((text) => text.startsWith('✅ Reloaded'));
    expect(header).toContain(`\nVersion: ${BUILD}`);
    expect(sendMessage.mock.calls[0][2]).not.toHaveProperty('parse_mode');
    expect(sendMessage.mock.calls[0][2]).toMatchObject({ entities: [] });
  });

  it('leaves the line out when the build is not stamped', async () => {
    running.build = null;
    recentChat('2');
    leaveReloadMarker();

    await autoResumeAfterReload(bot, new Set());

    expect(sentTexts().join('\n')).not.toContain('Version');
  });

  it("doesn't repeat the prompt to a chat just told that its turn was cut off", async () => {
    recentChat('3');
    sessionManager.resumeLastSession('3');
    sessionManager.updateActivity('3', 'the prompt');
    sessionManager.clearSession('3');
    leaveCutOff('3', 'the prompt');
    leaveReloadMarker();
    const notified = new Set<string>();

    await notifyInterruptedSessions(bot, notified);
    await autoResumeAfterReload(bot, notified);

    const toThatChat = sendMessage.mock.calls.filter((call) => call[0] === 3).map((call) => call[1] as string);
    expect(toThatChat[0]).toMatch(/^⚠️ I was interrupted/);
    expect(toThatChat.filter((text) => text === 'the prompt')).toHaveLength(1);
    expect(toThatChat.some((text) => text.startsWith('✅ Reloaded'))).toBe(true);
    // Once: the turns of this build are in the inbox, and outlive it.
    expect(fs.existsSync(cutOffFile())).toBe(false);
  });

  it('leaves out a chat that has moved on already, with a message that was waiting', async () => {
    recentChat('3');
    const session = sessionManager.resumeLastSession('3');
    void queueRequest('3', () => new Promise(() => {}));
    leaveReloadMarker();

    await autoResumeAfterReload(bot, new Set());

    expect(sendMessage.mock.calls.filter((call) => call[0] === 3)).toEqual([]);
    expect(sessionManager.getSession('3')).toBe(session);
  });
});

describe('the restart confirmation', () => {
  it('names the build, unescaped since it is sent as plain text', async () => {
    recentChat('1');

    await notifyRestartComplete(bot, new Set());

    expect(sentTexts()).toEqual([`✅ TeleCoder restarted and is ready.\nVersion: ${BUILD}`]);
    expect(sendMessage.mock.calls[0][2]).not.toHaveProperty('parse_mode');
  });

  it('leaves the line out when the build is not stamped', async () => {
    running.build = null;
    recentChat('1');

    await notifyRestartComplete(bot, new Set());

    expect(sentTexts()).toEqual(['✅ TeleCoder restarted and is ready.']);
  });

  it('waits when Telegram takes nothing for now', async () => {
    recentChat('2:21');
    sendMessage.mockRejectedValueOnce(new GrammyError(
      'failed',
      { ok: false, error_code: 429, description: 'Too Many Requests: retry after 2552', parameters: { retry_after: 2552 } },
      'sendMessage',
      {},
    ));

    await notifyRestartComplete(bot, new Set());

    expect(takesNothingYet(2)).toBe(true);
    const { held } = JSON.parse(fs.readFileSync(path.join(getStateDir(), `outbox-${BOT_ID}.json`), 'utf-8')) as { held: unknown[] };
    expect(held).toEqual([expect.objectContaining({
      method: 'sendMessage',
      payload: { chat_id: 2, message_thread_id: 21, text: `✅ TeleCoder restarted and is ready.\nVersion: ${BUILD}` },
    })]);
  });

  describe('when the last used thread was deleted', () => {
    const threads = () => sendMessage.mock.calls.map((call) => (call[2] as { message_thread_id?: number }).message_thread_id);

    /** Used in this order, so the last one is the most recent. */
    async function usedThreads(...ids: number[]): Promise<void> {
      for (const id of ids) {
        recentChat(`1:${id}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }

    it('goes to the next most recent one when Telegram says so', async () => {
      await usedThreads(11, 12);
      sendMessage.mockRejectedValueOnce(new GrammyError(
        'failed', { ok: false, error_code: 400, description: 'Bad Request: message thread not found' }, 'sendMessage', {},
      ));

      await notifyRestartComplete(bot, new Set());

      expect(threads()).toEqual([12, 11]);
    });

    it("doesn't try one the bot knows is gone", async () => {
      await usedThreads(13, 14);
      await forgetThread(bot.api, '1:14', 'test');
      sendMessage.mockClear();

      await notifyRestartComplete(bot, new Set());

      expect(threads()).toEqual([13]);
    });

    it('stays quiet when the next one already got the recap', async () => {
      await usedThreads(15, 16);
      await forgetThread(bot.api, '1:16', 'test');
      sendMessage.mockClear();

      await notifyRestartComplete(bot, new Set(['1:15']));

      expect(sendMessage).not.toHaveBeenCalled();
    });

    it('gives up on any other error', async () => {
      await usedThreads(17, 18);
      sendMessage.mockRejectedValueOnce(new Error('Request timed out'));

      await notifyRestartComplete(bot, new Set());

      expect(threads()).toEqual([18]);
    });
  });
});

describe('/botstatus', () => {
  const botStatus = async (): Promise<string> => {
    const reply = vi.fn(async (..._args: unknown[]) => ({}));
    await handleBotStatus({ reply, chat: { id: 1, type: 'private' } } as unknown as Context);
    return reply.mock.calls[0][0] as string;
  };

  it('names the build verbatim, with only the label in bold', async () => {
    const reply = vi.fn(async (..._args: unknown[]) => ({}));
    await handleBotStatus({ reply, chat: { id: 1, type: 'private' } } as unknown as Context);
    const [text, other] = reply.mock.calls[0] as [string, { entities: { type: string; offset: number; length: number }[] }];

    expect(text).toContain(`\nVersion: ${BUILD}\n`);
    expect(other).not.toHaveProperty('parse_mode');
    const bold = other.entities.filter((e) => e.type === 'bold').map((e) => text.slice(e.offset, e.offset + e.length));
    expect(bold).toContain('Version:');
    expect(bold.some((t) => t.includes('abc1234'))).toBe(false);
  });

  it('leaves the line out when the build is not stamped', async () => {
    running.build = null;

    expect(await botStatus()).not.toContain('Version');
  });
});
