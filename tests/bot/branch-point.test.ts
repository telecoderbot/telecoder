/**
 * A branch's confirmations carry a 🌱 Branch button of their own — in the chat
 * that received the branch and in the one it was sent from — so the same point
 * can be branched again without scrolling back to the message it was taken from.
 *
 * What makes those buttons worth having is that they branch from the same point: the
 * transcript exactly as it was cut, whatever either conversation has added
 * since. These tests drive the real handlers, stores and session manager, with
 * home redirected to a scratch dir, and check what a second branch carries.
 */

import { describe, it, expect, vi, afterAll } from 'vitest';
import { GrammyError, type Context } from 'grammy';
import type { MessageEntity } from 'grammy/types';
import type { EntityMessage } from '../../src/telegram/entities.js';
import { marked } from '../helpers/entity-marks.js';
import type { PendingBranch } from '../../src/claude/pending-branches.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Transcripts and the bot's state files both resolve under os.homedir(); point
// it at a scratch dir so nothing here touches the real ~/.claude or
// ~/.telecoder. Read at call time, so the env var set below — before any
// module under test is imported — is what the stores pick up.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const mocked = { ...actual, homedir: () => process.env.TELECODER_TEST_HOME ?? actual.homedir() };
  return { ...mocked, default: mocked };
});

vi.mock('../../src/utils/instances.js', () => ({
  listSiblingBots: () => [],
  findBotById: (botId: string) => ({ botId, name: botId === 'b2' ? 'Research bot' : 'TeleCoder' }),
}));

// There is no live process to tear down, and no Telegram to rename the bot on.
vi.mock('../../src/providers/provider-router.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/providers/provider-router.js')>()),
  clearConversation: vi.fn(),
}));
vi.mock('../../src/bot/handlers/command.handler.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/bot/handlers/command.handler.js')>()),
  restoreTopic: vi.fn(async () => {}),
  getSessionTopic: vi.fn(() => undefined),
}));
const summarizeTopicWithHaiku = vi.fn(async (_message: string, _previous?: string, _project?: string): Promise<string | undefined> => undefined);
vi.mock('../../src/claude/auto-topic-haiku.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/claude/auto-topic-haiku.js')>()),
  summarizeTopicWithHaiku,
}));
// What the bot would send on to Claude, recorded instead.
const replayIntoThread = vi.fn(async (_update: object, _threadId: number, _changes: object) => {});
const replayInPlace = vi.fn(async (_update: object, _changes: object) => {});
vi.mock('../../src/bot/middleware/queued-messages.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/bot/middleware/queued-messages.js')>()),
  replayIntoThread,
  replayInPlace,
}));

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-branch-'));
process.env.TELECODER_TEST_HOME = home;
const PROJECT = path.join(home, 'project');
fs.mkdirSync(PROJECT);

const { handleBranchCallback, handleBranchAcceptCommand, handleBranchCommand, buildBranchMarker, replyQuote } = await import('../../src/bot/handlers/branch.handler.js');
const { keep } = await import('../../src/bot/inbox.js');
const { putPendingBranch, getPendingBranch } = await import('../../src/claude/pending-branches.js');
const { messageOffsets } = await import('../../src/claude/message-offsets.js');
const { sessionManager } = await import('../../src/claude/session-manager.js');
const { sessionJsonlPath } = await import('../../src/claude/session-jsonl.js');
const { BOT_ID } = await import('../../src/config.js');

afterAll(() => {
  delete process.env.TELECODER_TEST_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

const BRANCH_BUTTON = { reply_markup: { inline_keyboard: [[{ text: '🌱 Branch', callback_data: 'branch:pick' }]] } };
/** A loaded branch's marker: 🌱 to branch that point again, 🌳 for the tree it is part of. */
const MARKER_BUTTONS = {
  reply_markup: {
    inline_keyboard: [[
      { text: '🌱 Branch', callback_data: 'branch:pick' },
      { text: '🌳 Tree', callback_data: 'tree:show' },
    ]],
  },
};
/** How a loaded branch's marker goes out: formatted, with its buttons under it. */
const MARKER_OPTIONS = { entities: expect.any(Array), ...MARKER_BUTTONS };

const record = (uuid: string, type: 'user' | 'assistant', text: string) => JSON.stringify({
  type,
  uuid,
  sessionId: 'source-session',
  message: { role: type, content: [{ type: 'text', text }] },
});
const jsonl = (...lines: string[]) => lines.join('\n') + '\n';

/** The three records every branch below starts from. */
const BRANCH_POINT = jsonl(
  record('u1', 'user', 'Split the parser in two'),
  record('a1', 'assistant', 'Looking at the parser first.'),
  record('a2', 'assistant', 'Done — tokenizer and parser are separate now.'),
);

/**
 * A source chat two turns in, with the Branch button on its first reply
 * (`messageId`) recorded at the end of that turn. Returns the transcript file.
 */
function sourceChat(chatId: number, messageId: number): string {
  const sessionId = `source-${chatId}`;
  const file = sessionJsonlPath(PROJECT, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    BRANCH_POINT + jsonl(record('u2', 'user', 'Now add tests'), record('a3', 'assistant', 'Added the tests.')),
  );
  messageOffsets.record(String(chatId), messageId, { claudeSessionId: sessionId, projectPath: PROJECT, lineCount: 3 });
  return file;
}

function sendBranch(userId: number): void {
  putPendingBranch(BOT_ID, userId, {
    fromBotName: 'Research bot',
    fromBotId: 'b2',
    projectPath: PROJECT,
    jsonl: BRANCH_POINT,
    createdAt: new Date().toISOString(),
  });
}

/** A tap on an inline button under `messageId`. */
function tap(chatId: number, userId: number, data: string, messageId: number) {
  // An edit of the tapped message, as the bot makes it through ctx.api,
  // recorded as (text, options) like ctx.editMessageText takes them.
  const editMessageText = vi.fn(async (_text: string, _options: object) => true);
  return {
    chat: { id: chatId },
    from: { id: userId },
    update: { update_id: 1 },
    callbackQuery: { data, message: { message_id: messageId, chat: { id: chatId } } },
    answerCallbackQuery: vi.fn(async () => true),
    editMessageText,
    api: {
      editMessageText: (_chat: number, _id: number, text: string, options: object) => editMessageText(text, options),
    },
  };
}

/** A text_link to `url` among a sent message's options. */
const linkTo = (url: string) => expect.objectContaining({
  entities: expect.arrayContaining([expect.objectContaining({ type: 'text_link', url })]),
});

const asCtx = (fake: object) => fake as unknown as Context;
const loadedSessionId = (chatId: number) => sessionManager.getSession(String(chatId))!.claudeSessionId!;
const uuidsIn = (file: string) => fs.readFileSync(file, 'utf-8')
  .split('\n')
  .filter(Boolean)
  .map((line) => (JSON.parse(line) as { uuid: string }).uuid);

describe('the confirmation of a loaded branch', () => {
  it('carries a Branch button anchored at the branch point', async () => {
    const chatId = 101;
    sendBranch(1);

    const accept = tap(chatId, 1, 'branch:accept', 55);
    await handleBranchCallback(asCtx(accept));

    expect(accept.editMessageText).toHaveBeenCalledWith(
      expect.stringContaining('Branched from Research bot'),
      MARKER_OPTIONS,
    );
    expect(messageOffsets.lookup(String(chatId), 55)).toMatchObject({
      claudeSessionId: loadedSessionId(chatId),
      projectPath: PROJECT,
      lineCount: 3,
    });
  });

  it('branches the transcript as loaded, not what the conversation added since', async () => {
    const chatId = 102;
    sendBranch(2);
    await handleBranchCallback(asCtx(tap(chatId, 2, 'branch:accept', 55)));
    const loaded = loadedSessionId(chatId);

    // The conversation carries on in the bot that received the branch.
    fs.appendFileSync(
      sessionJsonlPath(PROJECT, loaded),
      jsonl(record('u2', 'user', 'Now add tests'), record('a3', 'assistant', 'Added.')),
    );

    // Branch from the loaded message, into a new branch on this same bot.
    const branch = tap(chatId, 2, `branch:confirm:${BOT_ID}:55`, 60);
    await handleBranchCallback(asCtx(branch));

    const branched = loadedSessionId(chatId);
    expect(branched).not.toBe(loaded);
    expect(uuidsIn(sessionJsonlPath(PROJECT, branched))).toEqual(['u1', 'a1', 'a2']);

    // A branch taken here is anchored the same way, so it can be branched on.
    expect(branch.editMessageText).toHaveBeenCalledWith(expect.stringContaining('New branch'), MARKER_OPTIONS);
    expect(messageOffsets.lookup(String(chatId), 60)).toMatchObject({
      claudeSessionId: branched,
      lineCount: 3,
    });
  });

  it('anchors the button on the reply when the branch is accepted with /branchaccept', async () => {
    const chatId = 103;
    sendBranch(3);

    const command = {
      chat: { id: chatId },
      from: { id: 3 },
      message: { message_id: 70, text: '/branchaccept' },
      reply: vi.fn(async () => ({ message_id: 71 })),
    };
    await handleBranchAcceptCommand(asCtx(command));

    expect(command.reply).toHaveBeenCalledWith(expect.stringContaining('Branched from Research bot'), MARKER_OPTIONS);
    expect(messageOffsets.lookup(String(chatId), 71)).toMatchObject({
      claudeSessionId: loadedSessionId(chatId),
      lineCount: 3,
    });
  });

  it('still lands, in plain text, when Telegram rejects the formatting', async () => {
    const chatId = 106;
    sendBranch(6);

    const accept = tap(chatId, 6, 'branch:accept', 55);
    accept.editMessageText.mockRejectedValueOnce(new GrammyError(
      "Call to 'editMessageText' failed!",
      { ok: false, error_code: 400, description: "Bad Request: can't parse entities" },
      'editMessageText',
      {},
    ));
    await handleBranchCallback(asCtx(accept));

    // Left as it was, the offer would go on showing Accept and Decline.
    expect(accept.editMessageText).toHaveBeenLastCalledWith(
      expect.stringContaining('Branched from Research bot'),
      { ...MARKER_BUTTONS, entities: [] },
    );
    const plain = accept.editMessageText.mock.lastCall?.[0] as string;
    expect(plain).toContain('You: Split the parser in two');
    expect(plain).toContain('Done — tokenizer and parser are separate now.');
    expect(messageOffsets.lookup(String(chatId), 55)).toMatchObject({ lineCount: 3 });
  });
});

describe('buildBranchMarker', () => {
  const branch = (overrides: Partial<PendingBranch> = {}): PendingBranch => ({
    fromBotName: 'Research bot',
    fromBotId: 'b2',
    projectPath: '/home/someone/dev/telecoder',
    jsonl: BRANCH_POINT,
    topic: 'Split the parser',
    createdAt: '2026-09-24T20:00:00.000Z',
    ...overrides,
  });
  /** A branch whose transcript is one exchange: `prompt`, answered by `reply`. */
  const branchOf = (prompt: string, reply: string) =>
    branch({ jsonl: jsonl(record('u1', 'user', prompt), record('a1', 'assistant', reply)) });
  /** The collapsed quote's lines, or undefined when there is none. */
  const quoteIn = (marker: EntityMessage) => {
    const quote = marker.entities.find((e) => e.type === 'expandable_blockquote');
    return quote && marker.text.slice(quote.offset, quote.offset + quote.length).split('\n');
  };
  /** The marker as it reads, its bold and italic marked. */
  const shown = (marker: EntityMessage) => marked(marker.text, marker.entities);

  it('reads as a break between two conversations', () => {
    const marker = buildBranchMarker(branch());
    expect(shown(marker)).toBe([
      '━━━━━━━━━━━━━━━━',
      '*🌱 Branched from Research bot*',
      '━━━━━━━━━━━━━━━━',
      'telecoder · Split the parser',
      '',
      'A new conversation starts here. It picks up after:',
      '*You:* Split the parser in two',
      'Looking at the parser first.',
      '',
      'Done — tokenizer and parser are separate now.',
      '',
      "_What's above is this bot's previous conversation — it's in /resume._",
    ].join('\n'));
    expect(quoteIn(marker)).toEqual([
      'Looking at the parser first.',
      '',
      'Done — tokenizer and parser are separate now.',
    ]);
  });

  it('calls a branch taken in this chat a branch', () => {
    const marker = shown(buildBranchMarker(branch({ fromBotId: BOT_ID, fromBotName: 'TeleCoder' })));
    expect(marker).toContain('*🌱 New branch*');
    expect(marker).toContain('the conversation you branched from');
  });

  it('still says a new conversation starts when there is no exchange to show', () => {
    const marker = buildBranchMarker(branch({ jsonl: jsonl(record('u1', 'user', 'Still thinking?')) }));
    expect(marker.text).toContain('A new conversation starts here.');
    expect(marker.text).not.toContain('You:');
    expect(quoteIn(marker)).toBeUndefined();
  });

  it('collapses the whole reply, without its markdown', () => {
    const reply = '## Status\n\n**Done** — `parser.ts` is split:\n\n```ts\nexport const x = 1;\n```\n\nNext: tests.';
    expect(quoteIn(buildBranchMarker(branchOf('Where are we?', reply)))).toEqual([
      'Status',
      '',
      'Done — parser.ts is split:',
      '',
      'export const x = 1;',
      '',
      'Next: tests.',
    ]);
  });

  it('cuts a reply too long for one message, and says where the rest is', () => {
    const marker = buildBranchMarker(branchOf('Long one?', 'All good here. '.repeat(400)));
    expect(quoteIn(marker)!.at(-1)!.endsWith('here. …')).toBe(true);
    expect(marker.text).toContain('The rest of the reply is in /history.');
    expect(marker.text.length).toBeLessThanOrEqual(4096);
  });

  /** The banner's line for the prompt it picks up after. */
  const youIn = (marker: EntityMessage) => shown(marker).split('\n').find((line) => line.startsWith('*You:*'));

  it('keeps the prompt to one line, whole up to 300 characters', () => {
    const marker = buildBranchMarker(branchOf('First line\nsecond line ' + 'word '.repeat(55), 'Ok.'));
    expect(youIn(marker)).toBe(`*You:* First line second line ${'word '.repeat(54)}word`);
  });

  it('shows a longer prompt by its start and its end, where the question usually is', () => {
    const prompt = `Plan the parser ${'and more detail '.repeat(30)}so what do you think?`;
    const marker = buildBranchMarker(branchOf(prompt, 'All good here. '.repeat(400)));
    expect(youIn(marker)).toMatch(/^\*You:\* Plan the parser and more detail .+ … .+ so what do you think\?$/);
    // With the longest reply a banner holds, it still fits one message.
    expect(marker.text.length).toBeLessThanOrEqual(4096);
  });

  it('shows a paste by its text and a reply by the words under the quote, as /tree does', () => {
    expect(youIn(buildBranchMarker(branchOf('<pasted_content id="a43f">\nBuild log:\nall green\n</pasted_content id="a43f">', 'Ok.'))))
      .toBe('*You:* Build log: all green');
    expect(youIn(buildBranchMarker(branchOf('> Use a regex here\n\nWhy not a parser?', 'Ok.'))))
      .toBe('*You:* Why not a parser?');
  });

  it('shows what it quotes as it was written, with no formatting of its own', () => {
    const marker = buildBranchMarker({ ...branchOf('Is a-b > c? *Not* `this`', 'Use [c]!'), topic: 'v2.1 (draft)' });
    expect(shown(marker)).toContain('telecoder · v2.1 (draft)');
    expect(shown(marker)).toContain('*You:* Is a-b > c? *Not* `this`');
    expect(quoteIn(marker)).toEqual(['Use [c]!']);
    // The title, You:, the quote and the closing line: nothing from the content.
    expect(marker.entities.map((e: MessageEntity) => e.type)).toEqual(['bold', 'bold', 'expandable_blockquote', 'italic']);
  });
});

describe('cutting text short', () => {
  /** Half of a surrogate pair: not valid text, and Telegram rejects a message carrying one. */
  const brokenEmoji = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

  it('never cuts an emoji in half in a reply with no space to cut at', () => {
    const [quote] = replyQuote('日本語'.repeat(3) + '😀'.repeat(10), 10);
    expect(quote!.text).not.toMatch(brokenEmoji);
  });
});

describe('the offer a branch arrives with', () => {
  it('previews the reply the branch was taken from, not the latest one', async () => {
    const chatId = 104;
    const key = String(chatId);

    // Two turns in, with the chat's stored preview on the second reply — and
    // the branch taken from the first.
    sourceChat(chatId, 40);
    sessionManager.setWorkingDirectory(key, PROJECT);
    sessionManager.updateLastAssistantMessage(key, 'Added the tests.');

    await handleBranchCallback(asCtx(tap(chatId, 4, 'branch:confirm:b2:40', 41)));

    const preview = getPendingBranch('b2', 4)?.assistantPreview;
    expect(preview).toContain('Done — tokenizer and parser are separate now.');
    expect(preview).not.toContain('Added the tests.');
  });
});

describe('the confirmation in the chat a branch was sent from', () => {
  it('carries a Branch button for the same point', async () => {
    const chatId = 105;
    const sourceFile = sourceChat(chatId, 40);

    const confirm = tap(chatId, 5, 'branch:confirm:b2:40', 41);
    await handleBranchCallback(asCtx(confirm));
    expect(confirm.editMessageText).toHaveBeenCalledWith(
      expect.stringContaining('Branched to Research bot'),
      expect.objectContaining(BRANCH_BUTTON),
    );
    // Unlike the chat the branch lands in, this one is still the same conversation.
    expect(confirm.editMessageText.mock.lastCall?.[0]).toContain('This conversation carries on here unchanged');

    // The source conversation carries on, then the same point goes to a third
    // bot — from the confirmation this time, not the original message.
    fs.appendFileSync(sourceFile, jsonl(record('u3', 'user', 'Ship it'), record('a4', 'assistant', 'Shipped.')));
    await handleBranchCallback(asCtx(tap(chatId, 5, 'branch:confirm:b3:41', 42)));

    expect(getPendingBranch('b2', 5)?.jsonl).toBe(BRANCH_POINT);
    expect(getPendingBranch('b3', 5)?.jsonl).toBe(BRANCH_POINT);
  });
});

describe('a branch into a new thread', () => {
  it('goes straight into a thread from the Branch button on a bot with threads', async () => {
    const chatId = 405;
    sourceChat(chatId, 72);
    const before = sessionManager.getSession(String(chatId))?.claudeSessionId;
    const createForumTopic = vi.fn(async () => ({ message_thread_id: 11, name: '🌱 project', icon_color: 0 }));
    const sendMessage = vi.fn(async () => ({ message_id: 502 }));
    const base = tap(chatId, 1, 'branch:pick', 72);
    const pick = {
      ...base,
      callbackQuery: {
        data: 'branch:pick',
        message: { message_id: 72, chat: { id: chatId }, reply_markup: BRANCH_BUTTON.reply_markup },
      },
      chat: { id: chatId, type: 'private' },
      me: { username: 'telecoder_bot', has_topics_enabled: true },
      api: { ...base.api, createForumTopic, sendMessage },
      reply: vi.fn(async () => ({ message_id: 90 })),
      editMessageReplyMarkup: vi.fn(async (_other: object) => true),
    };

    await handleBranchCallback(asCtx(pick));

    // No picker and no confirmation: the thread is open with the branch in it.
    expect(createForumTopic).toHaveBeenCalledWith(chatId, '🌱 project');
    const thread = sessionManager.getSession(`${chatId}:11`)!;
    expect(uuidsIn(sessionJsonlPath(PROJECT, thread.claudeSessionId!))).toEqual(['u1', 'a1', 'a2']);
    // The banner goes into the new thread, not this one.
    expect(sendMessage).toHaveBeenCalledWith(
      chatId,
      expect.stringContaining('New branch'),
      expect.objectContaining({ message_thread_id: 11 }),
    );
    expect(sessionManager.getSession(String(chatId))?.claudeSessionId).toBe(before);
    // The reply it was taken from keeps its text; its 🌱 Branch becomes the
    // way to the branch, so a second tap opens it and doesn't branch again.
    const openButton = { text: 'Open 🌱 project', url: 'https://t.me/telecoder_bot/11' };
    expect(pick.editMessageText).not.toHaveBeenCalled();
    expect(pick.editMessageReplyMarkup).toHaveBeenCalledWith({ reply_markup: { inline_keyboard: [[openButton]] } });
    // The link goes under it too, with the branch point kept as 🌱 Branch again.
    const confirmationButtons = {
      inline_keyboard: [[openButton], [{ text: '🌱 Branch again', callback_data: 'branch:pick' }]],
    };
    expect(pick.reply).toHaveBeenCalledWith(
      expect.stringContaining('Branched into a new thread'),
      expect.objectContaining({ reply_markup: confirmationButtons, reply_parameters: { message_id: 72 } }),
    );
    expect(pick.reply).toHaveBeenCalledWith(expect.any(String), linkTo('https://t.me/telecoder_bot/11'));
    expect(messageOffsets.lookup(String(chatId), 90)?.lineCount).toBe(3);

    // 🌱 Branch again on the confirmation branches the same point once more,
    // and keeps its own buttons: it still opens the first branch.
    const again = {
      ...pick,
      callbackQuery: {
        data: 'branch:pick',
        message: { message_id: 90, chat: { id: chatId }, reply_markup: confirmationButtons },
      },
      api: {
        ...base.api,
        createForumTopic: vi.fn(async () => ({ message_thread_id: 13, name: '🌱 project', icon_color: 0 })),
        sendMessage,
      },
      reply: vi.fn(async () => ({ message_id: 91 })),
      editMessageReplyMarkup: vi.fn(async (_other: object) => true),
    };
    await handleBranchCallback(asCtx(again));
    expect(sessionManager.getSession(`${chatId}:13`)).toBeTruthy();
    expect(again.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(again.reply).toHaveBeenCalledWith(
      expect.stringContaining('Branched into a new thread'),
      expect.objectContaining({ reply_parameters: { message_id: 90 } }),
    );
  });

  it('keeps a tapped banner\'s other buttons beside the link to the branch', async () => {
    const chatId = 408;
    sourceChat(chatId, 78);
    const base = tap(chatId, 1, 'branch:pick', 78);
    const pick = {
      ...base,
      callbackQuery: {
        data: 'branch:pick',
        message: { message_id: 78, chat: { id: chatId }, reply_markup: MARKER_BUTTONS.reply_markup },
      },
      chat: { id: chatId, type: 'private' },
      me: { username: 'telecoder_bot', has_topics_enabled: true },
      api: {
        ...base.api,
        createForumTopic: vi.fn(async () => ({ message_thread_id: 14, name: '🌱 project', icon_color: 0 })),
        sendMessage: vi.fn(async () => ({ message_id: 504 })),
      },
      reply: vi.fn(async () => ({ message_id: 92 })),
      editMessageReplyMarkup: vi.fn(async (_other: object) => true),
    };
    await handleBranchCallback(asCtx(pick));
    expect(pick.editMessageReplyMarkup).toHaveBeenCalledWith({
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Open 🌱 project', url: 'https://t.me/telecoder_bot/14' }],
          [{ text: '🌳 Tree', callback_data: 'tree:show' }],
        ],
      },
    });
  });

  it('goes straight into a thread from /branch on a bot with threads', async () => {
    const chatId = 406;
    sourceChat(chatId, 74);
    sessionManager.createSession(String(chatId), PROJECT).claudeSessionId = `source-${chatId}`;
    const createForumTopic = vi.fn(async () => ({ message_thread_id: 12, name: '🌱 project', icon_color: 0 }));
    const command = {
      chat: { id: chatId, type: 'private' },
      from: { id: 1 },
      message: { message_id: 75, text: '/branch' },
      update: { update_id: 1 },
      me: { username: 'telecoder_bot', has_topics_enabled: true },
      api: { createForumTopic, sendMessage: vi.fn(async () => ({ message_id: 503 })) },
      reply: vi.fn(async () => ({ message_id: 76 })),
    };

    await handleBranchCommand(asCtx(command));

    // The whole conversation so far, both turns.
    const thread = sessionManager.getSession(`${chatId}:12`)!;
    expect(uuidsIn(sessionJsonlPath(PROJECT, thread.claudeSessionId!))).toEqual(['u1', 'a1', 'a2', 'u2', 'a3']);
    expect(command.reply).toHaveBeenCalledTimes(1);
    expect(command.reply).toHaveBeenCalledWith(
      expect.stringContaining('Branched into a new thread'),
      expect.objectContaining({ reply_parameters: { message_id: 75 } }),
    );
    expect(command.reply).toHaveBeenCalledWith(expect.any(String), linkTo('https://t.me/telecoder_bot/12'));
  });

  /** `/branch <text>` as sent, its first word after the command in bold. */
  function branchCommand(chatId: number, text: string, topics: boolean) {
    const message = {
      message_id: 78,
      text,
      chat: { id: chatId, type: 'private' },
      from: { id: 1, is_bot: false, first_name: 'Someone' },
      entities: [
        { type: 'bot_command', offset: 0, length: '/branch'.length },
        { type: 'bold', offset: '/branch '.length, length: 'try'.length },
      ],
    };
    return {
      chat: { id: chatId, type: 'private' },
      from: { id: 1 },
      message,
      update: { update_id: 1, message },
      me: { username: 'telecoder_bot', has_topics_enabled: topics },
      api: {
        createForumTopic: vi.fn(async () => ({ message_thread_id: 13, name: '🌱 x', icon_color: 0 })),
        sendMessage: vi.fn(async (_chat: number, _text: string, _options: object) => ({ message_id: 504 })),
      },
      reply: vi.fn(async (_text: string, _options: object) => ({ message_id: 79 })),
    };
  }
  /** `try the cache`, with the bold where it is once the command is off. */
  const PROMPT = { text: 'try the cache', entities: [{ type: 'bold', offset: 0, length: 3 }] };

  function inConversation(chatId: number): void {
    sourceChat(chatId, 77);
    sessionManager.createSession(String(chatId), PROJECT).claudeSessionId = `source-${chatId}`;
  }

  it('starts the new thread on the prompt typed with /branch, and names it after that', async () => {
    const chatId = 407;
    inConversation(chatId);
    replayIntoThread.mockClear();
    summarizeTopicWithHaiku.mockResolvedValueOnce('Caching · Trying the cache');
    const command = branchCommand(chatId, '/branch try the cache', true);

    await handleBranchCommand(asCtx(command));

    expect(summarizeTopicWithHaiku).toHaveBeenLastCalledWith('try the cache', undefined, 'project');
    expect(command.api.createForumTopic).toHaveBeenCalledWith(chatId, '🌱 project · Caching');
    expect(command.api.sendMessage).toHaveBeenLastCalledWith(
      chatId, 'You: try the cache', expect.objectContaining({ message_thread_id: 13 }),
    );
    expect(command.reply).toHaveBeenCalledWith(expect.stringContaining('starting on your prompt'), expect.anything());
    // The prompt alone, with no compact ahead of it.
    expect(replayIntoThread.mock.calls).toEqual([[command.update, 13, { ...PROMPT, message_id: 504 }]]);
  });

  it('sends nothing into the new thread for a bare /branch', async () => {
    const chatId = 409;
    inConversation(chatId);
    replayIntoThread.mockClear();
    await handleBranchCommand(asCtx(branchCommand(chatId, '/branch@telecoder_bot ', true)));
    expect(sessionManager.getSession(`${chatId}:13`)).toBeTruthy();
    expect(replayIntoThread).not.toHaveBeenCalled();
  });

  it('is gone on with where it was when a restart cut it off', async () => {
    const chatId = 410;
    inConversation(chatId);
    replayIntoThread.mockClear();
    const command = branchCommand(chatId, '/branch try the cache', true);
    keep(String(chatId), command.update as never);
    // The thread is open and has its banner, and then the bot goes down.
    command.reply.mockImplementation(() => new Promise(() => {}));
    void handleBranchCommand(asCtx(command));
    await vi.waitFor(() => expect(command.reply).toHaveBeenCalled());
    expect(replayIntoThread).not.toHaveBeenCalled();

    const next = { ...branchCommand(chatId, '/branch try the cache', true), update: command.update };
    await handleBranchCommand(asCtx(next));

    expect(next.api.createForumTopic).not.toHaveBeenCalled();
    expect(next.reply).toHaveBeenCalledTimes(1);
    expect(replayIntoThread.mock.calls).toEqual([[command.update, 13, { ...PROMPT, message_id: 504 }]]);
  });

  it("doesn't send the prompt when the conversation couldn't be loaded", async () => {
    const chatId = 411;
    inConversation(chatId);
    replayIntoThread.mockClear();
    const command = branchCommand(chatId, '/branch try the cache', true);
    const transcripts = path.dirname(sessionJsonlPath(PROJECT, 'any'));
    fs.chmodSync(transcripts, 0o555);
    try {
      await handleBranchCommand(asCtx(command));
    } finally {
      fs.chmodSync(transcripts, 0o755);
    }
    expect(command.reply).toHaveBeenLastCalledWith(expect.stringContaining('Could not load the conversation'));
    expect(replayIntoThread).not.toHaveBeenCalled();
  });

  /** A tap under the picker that `/branch` got, which Telegram sends along with the command it replies to. */
  function pickerTap(command: ReturnType<typeof branchCommand>, data: string) {
    const base = tap(command.chat.id, 1, data, 79);
    const callbackQuery = {
      data,
      message: { ...base.callbackQuery.message, reply_to_message: command.message },
    };
    return { ...base, callbackQuery, update: { update_id: 2, callback_query: callbackQuery } };
  }

  it('starts a branch on this bot on the prompt, on a bot without threads', async () => {
    const chatId = 412;
    inConversation(chatId);
    replayInPlace.mockClear();
    const command = branchCommand(chatId, '/branch try the cache', false);
    await handleBranchCommand(asCtx(command));
    // The tap finds the prompt in what the picker replies to.
    expect(command.reply).toHaveBeenCalledWith(
      expect.stringContaining('Branch conversation'),
      expect.objectContaining({ reply_parameters: { message_id: 78 } }),
    );
    expect(replayInPlace).not.toHaveBeenCalled();

    const confirm = pickerTap(command, `branch:confirm:${BOT_ID}:78`);
    await handleBranchCallback(asCtx(confirm));

    expect(loadedSessionId(chatId)).not.toBe(`source-${chatId}`);
    expect(replayInPlace).toHaveBeenCalledTimes(1);
    const [update, changes] = replayInPlace.mock.calls[0]!;
    // From the one who tapped, not from the bot whose message has the button.
    expect(update).toMatchObject({ message: { message_id: 79, chat: { id: chatId }, from: { id: 1 } } });
    expect(changes).toEqual(PROMPT);
  });

  it('hands the prompt to another bot, which starts on it once the branch is accepted', async () => {
    const chatId = 413;
    inConversation(chatId);
    replayInPlace.mockClear();
    const command = branchCommand(chatId, '/branch try the cache', false);
    await handleBranchCommand(asCtx(command));
    await handleBranchCallback(asCtx(pickerTap(command, 'branch:confirm:b2:78')));
    const handedOver = getPendingBranch('b2', 1)!;
    expect(handedOver.prompt).toEqual(PROMPT);
    expect(replayInPlace).not.toHaveBeenCalled();

    // In the other bot.
    putPendingBranch(BOT_ID, 1, handedOver);
    const accept = tap(414, 1, 'branch:accept', 55);
    await handleBranchCallback(asCtx({ ...accept, update: { update_id: 3 } }));
    expect(replayInPlace).toHaveBeenCalledTimes(1);
    expect(replayInPlace.mock.calls[0]).toEqual([
      expect.objectContaining({ message: expect.objectContaining({ message_id: 55, chat: { id: 414 } }) }), PROMPT,
    ]);
  });
});
