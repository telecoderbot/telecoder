import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialogLeftOpen } from '../../src/claude/dialog-left-open.js';

vi.mock('../../src/claude/session-manager.js', () => ({ sessionManager: { getSession: () => undefined } }));
vi.mock('../../src/bot/handlers/command.handler.js', () => ({
  getSessionTopic: () => '',
  setSessionTopic: () => '',
}));
vi.mock('../../src/bot/handlers/command/topic-store.js', () => ({ getMsSinceTopicSet: () => undefined }));

const { runQueuedTurn } = await import('../../src/bot/handlers/message/shared.js');

function fakeCtx() {
  const replies: string[] = [];
  return { ctx: { reply: async (text: string) => { replies.push(text); } } as never, replies };
}

async function failWith(error: Error, key: string): Promise<string[]> {
  const { ctx, replies } = fakeCtx();
  await runQueuedTurn(ctx, key, 'hello', 'Message', async () => { throw error; });
  return replies;
}

describe('runQueuedTurn', () => {
  afterEach(() => vi.restoreAllMocks());

  it('says nothing more about a dialog nobody answered, which its own message already explains', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await failWith(new DialogLeftOpen('Nobody answered', true, true), '42:1')).toEqual([]);
    // A pause, so not logged as a failed turn with a stack either.
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[Message] 42:1: stopped waiting on a dialog nobody answered');
  });

  it('says it as a pause, not an error, when the dialog could not carry the line', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await failWith(new DialogLeftOpen('Nobody answered, so I left it alone.', true, false), '42:2'))
      .toEqual(['⏸️ Nobody answered, so I left it alone.']);
  });

  it('still reports a dialog the bot could not drive as an error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await failWith(new DialogLeftOpen('I pressed "1. Yes", but the dialog is still open.', false, false), '42:3'))
      .toEqual(['❌ Error: I pressed "1. Yes", but the dialog is still open.']);
  });

  it('still reports any other failure as an error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await failWith(new Error('boom'), '42:4')).toEqual(['❌ Error: boom']);
  });
});
