/**
 * What a turn had asked in the chat when the bot went down, for a turn that has
 * nothing to go on with afterwards. Its buttons would go to nobody.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'grammy';
import type { StoredTurn } from '../../src/bot/inbox.js';
import type { JournalEntries } from '../../src/claude/journal.js';

const provider = vi.hoisted(() => ({ answer: async (): Promise<unknown> => undefined }));
vi.mock('../../src/providers/provider-router.js', () => ({ sendToAgent: () => provider.answer() }));
vi.mock('../../src/telegram/message-sender.js', () => ({
  messageSender: {
    hasAnswer: () => false, hasLive: () => false, startStreaming: async () => {}, cancelStreaming: async () => {},
    finishStreaming: async () => {}, sendCompletionNotification: async () => {},
  },
}));
vi.mock('../../src/bot/handlers/message/turn-notify.js', () => ({ closeTurn: async () => {}, relayCatchUpIfMissed: async () => {} }));

const { carryOut, giveUp } = await import('../../src/bot/turns.js');
const { keep } = await import('../../src/bot/inbox.js');
const { TurnCutOffError } = await import('../../src/claude/turn-cut-off.js');

const KEY = '42';
const DIALOG = 7;
const GUARD = 8;

/** A dialog of Claude Code's that was put in the chat, and not answered. */
const dialogOpen: JournalEntries = {
  guard: { v: { proceed: true } },
  'dialog/claude': { v: 1234 },
  'dialog/screen/question': {
    v: {
      kind: 'buttons', id: 'abc', sessionKey: KEY, chatId: 42, messageId: DIALOG, text: 'May I run touch a?',
      askedAt: Date.now(), until: Date.now() + 60_000,
    },
  },
};

/** The memory guard's own question, still open. */
const guardOpen: JournalEntries = {
  'guard/open': {
    v: {
      id: 'def', labels: ['Start anyway'], since: Date.now(), until: Date.now() + 60_000, waiting: false,
      messageId: GUARD, shown: { text: 'Memory is tight', entities: [] },
    },
  },
};

let edits: Record<number, string>;
let deleted: number[];
let ctx: Context;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  edits = {};
  deleted = [];
  ctx = {
    update: { update_id: 1 },
    chat: { id: 42 },
    reply: async () => ({ message_id: 99 }),
    api: {
      editMessageText: async (_chat: number, id: number, text: string) => { edits[id] = text; },
      editMessageReplyMarkup: async () => {},
      deleteMessage: async (_chat: number, id: number) => { deleted.push(id); },
      sendMessage: async () => ({ message_id: 99 }),
    },
  } as unknown as Context;
});

function stored(done: JournalEntries) {
  const turn: StoredTurn = { prompt: 'do it', label: 'Message', done: { ...done } };
  return { turn, item: keep(KEY, ctx.update, { turn }) };
}

const reply = { text: 'Done.', toolsUsed: [] };

describe('a question a turn had open when the bot restarted', () => {
  it('is closed when the turn was cut off', async () => {
    provider.answer = async () => { throw new TurnCutOffError(); };
    const { item, turn } = stored(dialogOpen);
    expect(await carryOut(ctx, item, turn)).toBeInstanceOf(TurnCutOffError);
    expect(edits[DIALOG]).toContain('May I run touch a?');
    expect(edits[DIALOG]).toContain('🚫');
  });

  it('is closed when the turn had ended in the meantime', async () => {
    provider.answer = async () => reply;
    const { item, turn } = stored(dialogOpen);
    expect(await carryOut(ctx, item, turn)).toBeUndefined();
    expect(edits[DIALOG]).toContain('🚫');
  });

  it('is closed when the turn is given up on, and one of the memory guard is taken away', async () => {
    const dialog = stored(dialogOpen);
    await giveUp(ctx, dialog.item, dialog.turn);
    expect(edits[DIALOG]).toContain('🚫');

    const guard = stored(guardOpen);
    await giveUp(ctx, guard.item, guard.turn);
    expect(deleted).toEqual([GUARD]);
  });

  it('is left as it is when it was answered', async () => {
    provider.answer = async () => reply;
    const { item, turn } = stored({ ...dialogOpen, 'dialog/screen/answer': { v: { index: 0, label: '1. Yes' } } });
    await carryOut(ctx, item, turn);
    expect(edits).toEqual({});
  });
});
