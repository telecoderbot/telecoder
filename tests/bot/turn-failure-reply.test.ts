import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialogLeftOpen } from '../../src/claude/dialog-left-open.js';
import { UndeliveredError } from '../../src/claude/undelivered.js';

const turn = vi.hoisted(() => ({ error: new Error('unset') }));
vi.mock('../../src/providers/provider-router.js', () => ({ sendToAgent: async () => { throw turn.error; } }));
vi.mock('../../src/claude/memory-guard.js', () => ({ guardSpawn: async () => ({ proceed: true, message: '' }) }));
vi.mock('../../src/telegram/message-sender.js', () => ({
  messageSender: { startStreaming: async () => {}, cancelStreaming: async () => {} },
}));
vi.mock('../../src/bot/handlers/message/turn-notify.js', () => ({}));

const { startTurn } = await import('../../src/bot/turns.js');

type Markup = { inline_keyboard: { text: string }[][] };

/** What the chat gets when a turn started by a message fails with `error`: each reply, and the buttons under them. */
async function failWith(error: Error, key: string, scheduled = false): Promise<{ replies: string[]; buttons: string[] }> {
  const replies: string[] = [];
  const buttons: string[] = [];
  const ctx = {
    update: { update_id: 1 },
    reply: async (text: string, opts?: { reply_markup?: Markup }) => {
      replies.push(text);
      buttons.push(...(opts?.reply_markup?.inline_keyboard.flat().map((b) => b.text) ?? []));
    },
  } as never;
  turn.error = error;
  expect(await startTurn(ctx, key, { prompt: 'hello', label: 'Message', scheduled })).toBe(error);
  return { replies, buttons };
}

describe('a turn that fails', () => {
  afterEach(() => vi.restoreAllMocks());

  it('says nothing more about a dialog nobody answered, which its own message already explains', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect((await failWith(new DialogLeftOpen('Nobody answered', true, true), '42:1')).replies).toEqual([]);
    // A pause, so not logged as a failed turn with a stack either.
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[Message] 42:1: stopped waiting on a dialog nobody answered');
  });

  it('says it as a pause, not an error, when the dialog could not carry the line', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await failWith(new DialogLeftOpen('Nobody answered, so I left it alone.', true, false), '42:2')).replies)
      .toEqual(['⏸️ Nobody answered, so I left it alone.']);
  });

  it('still reports a dialog the bot could not drive as an error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await failWith(new DialogLeftOpen('I pressed "1. Yes", but the dialog is still open.', false, false), '42:3')).replies)
      .toEqual(['❌ Error: I pressed "1. Yes", but the dialog is still open.']);
  });

  it('still reports any other failure as an error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await failWith(new Error('boom'), '42:4')).replies).toEqual(['❌ Error: boom']);
  });

  it('offers to send a message again when it never reached Claude, and only then', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await failWith(new UndeliveredError("Claude Code's input box never appeared."), '42:5')).buttons).toEqual(['↩️ Send it again']);
    // A dialog up before the prompt went in, nobody answering, and nothing on its own message to say so.
    expect((await failWith(new DialogLeftOpen('Nobody answered, so your message wasn\'t delivered.', true, false, true), '42:6')).buttons).toEqual(['↩️ Send it again']);
    // Mid-turn the message was delivered long before.
    expect((await failWith(new DialogLeftOpen('Nobody answered, so I stopped waiting.', true, false, false), '42:7')).buttons).toEqual([]);
    expect((await failWith(new Error('boom'), '42:8')).buttons).toEqual([]);
  });

  it("leaves a schedule's prompt to the schedule, which sends it again by itself", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { replies, buttons } = await failWith(new UndeliveredError("Claude Code's input box never appeared."), '42:9', true);
    expect(replies).toEqual(["❌ Error: Claude Code's input box never appeared."]);
    expect(buttons).toEqual([]);
  });
});
