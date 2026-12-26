/**
 * The typo fallback leaves Claude Code's own commands alone, the ones its
 * headless list can't show included, and can always send a name on as typed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Context } from 'grammy';

vi.mock('../../src/claude/session-manager.js', () => ({
  sessionManager: { getSession: () => ({ workingDirectory: '/work/app' }) },
}));
vi.mock('../../src/claude/command-parser.js', () => ({
  getBotCommandNames: () => new Set(['cc', 'effort', 'loops', 'shells', 'tree', 'users']),
  getForwardedCommandNames: () => new Set<string>(),
  isClaudeCommand: () => false,
}));
// The headless list: none of the interactive-only commands are in it.
vi.mock('../../src/claude/available-commands.js', () => ({
  getCachedAvailableCommands: () => ({ slashCommands: ['clear', 'model'] }),
  getAvailableCommands: vi.fn(),
}));
vi.mock('../../src/claude/project-commands.js', () => ({ getProjectCommands: () => [] }));
vi.mock('../../src/utils/resolve-claude-bin.js', () => ({ resolveClaudeBin: () => 'claude' }));
const sendThrough = vi.fn(async (_update: unknown) => {});
vi.mock('../../src/bot/middleware/queued-messages.js', () => ({ sendThrough }));

const sent: Array<{ text: string; opts: { reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } } }> = [];
vi.mock('../../src/telegram/send.js', () => ({
  replyFormatted: vi.fn(async (_ctx: unknown, msg: { text: string }, opts: never) => {
    sent.push({ text: msg.text, opts });
    return { chat: { id: 5 }, message_id: 900 + sent.length };
  }),
  editCallbackMessage: vi.fn(async () => {}),
}));

const { offerCommandFix, handleCommandFixCallback } = await import('../../src/bot/handlers/command-fallback.js');

function typed(text: string, messageId = 10) {
  return {
    chat: { id: 5, type: 'private' },
    from: { id: 1 },
    message: { message_id: messageId, chat: { id: 5 }, text, date: 0 },
    update: { update_id: 1, message: { message_id: messageId, chat: { id: 5, type: 'private' }, from: { id: 1 }, text, date: 0 } },
  } as unknown as Context;
}

beforeEach(() => {
  sent.length = 0;
  sendThrough.mockClear();
});

describe('the typo fallback', () => {
  it.each(['export', 'hooks', 'theme', 'skills', 'rc', 'peers', 'cd'])(
    'lets Claude Code\'s /%s through, though the headless list lacks it',
    async (name) => {
      expect(await offerCommandFix(typed(`/${name} x`), '5', `/${name} x`)).toBe(false);
      expect(sent).toHaveLength(0);
    },
  );

  it('offers the bot\'s command for a real typo, and Claude Code as typed', async () => {
    expect(await offerCommandFix(typed('/shels'), '5', '/shels')).toBe(true);
    const buttons = sent[0].opts.reply_markup.inline_keyboard.flat().map((b) => b.text);
    expect(buttons).toEqual(['▶️ /shells', '⤵️ /shels to Claude Code, as typed']);
  });

  it('sends the message on unchanged from the as-typed button, past the fallback', async () => {
    await offerCommandFix(typed('/shels now'), '5', '/shels now');
    const notice = { chat: { id: 5 }, message_id: 901 };
    const tap = {
      chat: { id: 5, type: 'private' },
      from: { id: 1 },
      callbackQuery: { data: 'cmdfix:typed', message: notice },
      answerCallbackQuery: vi.fn(async () => {}),
    } as unknown as Context;
    await handleCommandFixCallback(tap);

    expect(sendThrough).toHaveBeenCalledOnce();
    const update = sendThrough.mock.calls[0][0] as { message: { text: string; message_id: number } };
    expect(update.message.text).toBe('/shels now');
    // Coming back through the bot, the fallback lets it go to Claude Code.
    expect(await offerCommandFix(typed('/shels now', update.message.message_id), '5', '/shels now')).toBe(false);
  });

  it('has sent the corrected command by the time it answers the tap, so a restart in between loses nothing', async () => {
    await offerCommandFix(typed('/shels now'), '5', '/shels now');
    void handleCommandFixCallback({
      chat: { id: 5, type: 'private' },
      from: { id: 1 },
      callbackQuery: { data: 'cmdfix:0', message: { chat: { id: 5 }, message_id: 901 } },
      answerCallbackQuery: () => new Promise(() => {}),
    } as unknown as Context);

    expect(sendThrough.mock.calls[0]?.[0]).toMatchObject({ message: { text: '/shells now' } });
  });
});
