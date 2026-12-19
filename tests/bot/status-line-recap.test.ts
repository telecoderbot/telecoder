/**
 * The footer's recap: two lines on what the conversation is on and what the
 * user asked last, in place of the topic while there's one, and filled in by
 * an edit when the reply closed before the recap was back.
 *
 * Drives the real sendStatusLine, with the chat's preferences kept under a
 * scratch home, so nothing here touches the real ~/.telecoder.
 */

import { describe, it, expect, vi, afterAll } from 'vitest';
import type { Context } from 'grammy';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { MessageEntity } from 'grammy/types';
import { marked } from '../helpers/entity-marks.js';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const mocked = { ...actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
  return { ...mocked, default: mocked };
});

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-status-recap-'));
process.env.TELECODER_TEST_HOME = home;
const PROJECT = path.join(home, 'shop');
fs.mkdirSync(PROJECT);

const { sendStatusLine } = await import('../../src/bot/handlers/command/settings.js');
const { userPreferences } = await import('../../src/providers/user-preferences.js');
const { sessionManager } = await import('../../src/claude/session-manager.js');
const { setSessionTopic, clearTopic } = await import('../../src/bot/handlers/command/topic-store.js');
const { requestRecap } = await import('../../src/claude/prompt-recap.js');

afterAll(() => {
  delete process.env.TELECODER_TEST_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

const RECAP = { on: 'Checkout redesign', now: 'You agreed to drop the coupon field' };
let nextChat = 7000;

function chat({ recap = true, topic = true } = {}): { chatId: number; key: string } {
  const chatId = nextChat++;
  const key = String(chatId);
  userPreferences.setShowStatusLine(chatId, true);
  userPreferences.setShowTopicInStatusLine(chatId, topic);
  userPreferences.setShowRecapInStatusLine(chatId, recap);
  sessionManager.createSession(key, PROJECT);
  setSessionTopic(key, 'Checkout · Coupon field');
  return { chatId, key };
}

interface Sent { text: string; entities?: MessageEntity[] }

/** Send the status line; returns what was posted and every edit made to it after. */
async function send(chatId: number, key: string): Promise<{ posted: Sent; edits: Sent[] }> {
  const posted: Sent[] = [];
  const edits: Sent[] = [];
  const ctx = {
    reply: vi.fn(async (text: string, opts?: { entities?: MessageEntity[] }) => {
      posted.push({ text, entities: opts?.entities });
      return { message_id: 42 };
    }),
    api: {
      editMessageText: vi.fn(async (_chat: number, _id: number, text: string, opts?: { entities?: MessageEntity[] }) => {
        edits.push({ text, entities: opts?.entities });
        return true;
      }),
    },
  } as unknown as Context;
  await sendStatusLine(ctx, chatId, key, undefined, 'drop it');
  expect(posted).toHaveLength(1);
  return { posted: posted[0]!, edits };
}

const lines = (sent: Sent) => marked(sent.text, sent.entities).split('\n');

describe('the footer recap', () => {
  it('takes the topic line\'s place with its two lines', async () => {
    const { chatId, key } = chat();
    await requestRecap(key, [], { fetch: async () => RECAP });
    const { posted } = await send(chatId, key);
    expect(lines(posted).slice(0, 2)).toEqual(['_💬 Checkout redesign_', '_↳ You agreed to drop the coupon field_']);
    expect(posted.text).not.toContain('Coupon field');
  });

  it('shows even with the topic line off', async () => {
    const { chatId, key } = chat({ topic: false });
    await requestRecap(key, [], { fetch: async () => RECAP });
    const { posted } = await send(chatId, key);
    expect(lines(posted)[0]).toBe('_💬 Checkout redesign_');
  });

  it('leaves the topic when the chat turned it off', async () => {
    const { chatId, key } = chat({ recap: false });
    await requestRecap(key, [], { fetch: async () => RECAP });
    const { posted } = await send(chatId, key);
    expect(lines(posted)[0]).toBe('_💬 Checkout · Coupon field_');
    expect(posted.text).not.toContain('coupon field');
  });

  it('falls back to the topic while there is no recap', async () => {
    const { chatId, key } = chat();
    await requestRecap(key, [], { fetch: async () => undefined });
    const { posted, edits } = await send(chatId, key);
    expect(lines(posted)[0]).toBe('_💬 Checkout · Coupon field_');
    expect(edits).toHaveLength(0);
  });

  it('is edited in when it comes back after the reply closed', async () => {
    const { chatId, key } = chat();
    let resolve!: (r: typeof RECAP) => void;
    const done = requestRecap(key, [], { fetch: () => new Promise((r) => { resolve = r; }) });
    const { posted, edits } = await send(chatId, key);
    expect(lines(posted)[0]).toBe('_💬 Checkout · Coupon field_');

    resolve(RECAP);
    await done;
    await vi.waitFor(() => expect(edits).toHaveLength(1));
    expect(lines(edits[0]!).slice(0, 2)).toEqual(['_💬 Checkout redesign_', '_↳ You agreed to drop the coupon field_']);
  });

  it('is not edited in when the call gave nothing', async () => {
    const { chatId, key } = chat();
    let resolve!: (r: undefined) => void;
    const done = requestRecap(key, [], { fetch: () => new Promise((r) => { resolve = r; }) });
    const { edits } = await send(chatId, key);
    resolve(undefined);
    await done;
    await new Promise((r) => setTimeout(r, 10));
    expect(edits).toHaveLength(0);
  });

  it('goes with the conversation it was about', async () => {
    const { chatId, key } = chat();
    await requestRecap(key, [], { fetch: async () => RECAP });
    clearTopic(key);
    const { posted } = await send(chatId, key);
    expect(posted.text).not.toContain('Checkout redesign');
  });
});
