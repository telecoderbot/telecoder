/**
 * What happens to a message that has to wait, and taking one back.
 *
 * Telegram never tells a bot about a deleted message, so the button on the ack
 * is the only way to recall one. These drive real grammY, the real sequentialize
 * and request queue, and the real /cancel. Only Telegram and the pty are stood in
 * for. Sequentialize is the point: a handler awaits its whole turn, so nothing a
 * handler does can see a message waiting behind it. That used to leave the
 * message with no ack, and let /cancel stop the turn and so release the message.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Bot, GrammyError, type Context } from 'grammy';

const fx = vi.hoisted(() => ({
  calls: [] as { method: string; payload: Record<string, unknown> }[],
  /** Hold back sendMessage responses until released. */
  sendGate: null as Promise<void> | null,
  /** What a sendMessage should throw, if its text matches. */
  sendFailure: null as { text: string; error: Error } | null,
  nextId: 5000,
  pty: {
    isSessionGenerating: (() => false) as (key: string) => boolean,
    interruptOwnTurn: (() => false) as (key: string) => boolean,
  },
  relay: {
    selfStartedTurn: false,
    repliesSent: Promise.resolve() as Promise<void>,
  },
}));

vi.mock('../../src/providers/claude-provider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/providers/claude-provider.js')>();
  return { ...actual, getPtyProvider: () => fx.pty };
});

vi.mock('../../src/claude/monitor-relay.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/claude/monitor-relay.js')>();
  return {
    ...actual,
    hasSelfStartedTurn: () => fx.relay.selfStartedTurn,
    whenRepliesSent: () => fx.relay.repliesSent,
  };
});

// /refocus checks for a session before it sends anything; the suite has none.
vi.mock('../../src/bot/handlers/session-guard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/bot/handlers/session-guard.js')>()),
  requireSession: async () => true,
}));

const {
  trackQueuedMessage,
  holdQueuedMessage,
  handleQueuedCallback,
  handleEditedMessage,
  handleLater,
  handleSteer,
  initParkedMessages,
  forgetParkedMessages,
  armReminders,
  setBranchOpener,
  waitInLine,
} = await import('../../src/bot/middleware/queued-messages.js');
const { forgetInbox, keepUntilHandled } = await import('../../src/bot/inbox.js');
const { becomesTurn, queueRequest, setAbortController, isProcessing } = await import('../../src/claude/request-queue.js');
const { handleCancel } = await import('../../src/bot/handlers/command.handler.js');
const { handleRefocus, refocusCompactFocus } = await import('../../src/bot/handlers/refocus.handler.js');
const { registerBotCommandName } = await import('../../src/claude/command-parser.js');
const { midTurnHookAnswer, midTurnNote, HOOK_ANSWER_PREFIX } = await import('../../src/claude/mid-turn-messages.js');
const roster = await import('../../src/utils/admins.js');
const { config } = await import('../../src/config.js');
const { claudeLog } = await import('../helpers/claude-log.js');

const CHAT = 42;
const SENDER = 1; // In the suite's ALLOWED_USER_IDS, so an admin.
const STRANGER = 99;

/** Comfortably past the ack's delay, the hold's poll and the reminder's. */
const WAIT_MS = 1_100;

const REMINDER = '🔔 You set this aside. Still want to send it?\n✏️ Edit your message above to change what goes out.';
const PARKED_FILE = path.join(os.homedir(), '.telecoder', 'parked-messages-123456789.json');

interface Turn { release: () => void; cancelled: boolean }

let bot: Bot;
/** Prompts that reached Claude, in the order they did. */
let started: string[];
/** Who each of those prompts came from. */
let startedBy: (number | undefined)[];
/** The thread each message reached the handlers in, by its text. */
let arrivedIn: { text: string; thread: number | undefined }[];
/** Bot commands that ran, in the order they did. */
let commandsRun: string[];
/** What was asked on the side. */
let btwAsked: string[];
/** The turn each prompt is running, for the test to finish. */
let turns: Map<string, Turn>;
let pending: Promise<void>[];
let nextUpdateId: number;
let nextMessageId: number;
/** Held by a message of the text 'slow' before it starts its turn, like a voice note being transcribed. */
let slowGate: Promise<void>;

/**
 * When true, a stopped turn keeps running until its `release()`: the pty takes
 * a moment to wind down after Esc, and what happens in that moment is tested.
 */
let holdOnAbort = false;
let aborts = 0;
afterEach(() => { holdOnAbort = false; aborts = 0; });

function runTurn(text: string): Promise<void> {
  started.push(text);
  const controller = new AbortController();
  setAbortController(String(CHAT), controller);
  return new Promise<void>((resolve) => {
    const turn: Turn = { release: resolve, cancelled: false };
    turns.set(text, turn);
    controller.signal.addEventListener('abort', () => {
      aborts++;
      turn.cancelled = true;
      if (!holdOnAbort) resolve();
    });
  });
}

function makeBot(): Bot {
  const b = new Bot('123456789:TEST_TOKEN', {
    botInfo: {
      id: 123456789,
      is_bot: true,
      first_name: 'probe',
      username: 'probe_bot',
      can_join_groups: false,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
    } as never,
  });
  b.api.config.use(async (_prev, method, payload) => {
    fx.calls.push({ method, payload: payload as Record<string, unknown> });
    if (method === 'sendMessage') {
      if (fx.sendGate) await fx.sendGate;
      if (fx.sendFailure?.text === (payload as { text?: string }).text) throw fx.sendFailure.error;
      return {
        ok: true,
        result: { message_id: fx.nextId++, date: 0, chat: { id: CHAT, type: 'private' } },
      } as never;
    }
    return { ok: true, result: true } as never;
  });

  // The same order as createBot in src/bot/bot.ts.
  b.use(keepUntilHandled);
  b.command('cancel', handleCancel);
  b.command('later', handleLater);
  b.command('steer', handleSteer);
  b.command('btw', (ctx) => { btwAsked.push(ctx.match); });
  b.callbackQuery(/^queued:/, handleQueuedCallback);
  b.on('edited_message', handleEditedMessage);
  initParkedMessages(b);
  b.use(trackQueuedMessage, waitInLine, holdQueuedMessage);
  registerBotCommandName('clear');
  b.command('clear', () => { commandsRun.push('/clear'); });
  registerBotCommandName('refocus', { isPrompt: true });
  b.command('refocus', handleRefocus);
  b.on('message:text', async (ctx) => {
    const { text } = ctx.message;
    if (text === 'slow') await slowGate;
    arrivedIn.push({ text, thread: ctx.message.message_thread_id });
    if (ctx.message.message_thread_id !== undefined) return;
    startedBy.push(ctx.from?.id);
    // As startTurn in src/bot/turns.ts.
    if (!becomesTurn(ctx.update)) return;
    await queueRequest(String(CHAT), () => runTurn(text));
  });
  return b;
}

/** Deliver a text message and return its id. Doesn't wait for the handler. */
function send(text: string, opts: { from?: number; date?: number } = {}): number {
  const messageId = nextMessageId++;
  const command = text.match(/^\/\w+/);
  pending.push(bot.handleUpdate({
    update_id: nextUpdateId++,
    message: {
      message_id: messageId,
      date: opts.date ?? Math.floor(Date.now() / 1000),
      chat: { id: CHAT, type: 'private', first_name: 'u' },
      from: { id: opts.from ?? SENDER, is_bot: false, first_name: 'u' },
      text,
      ...(command ? { entities: [{ type: 'bot_command', offset: 0, length: command[0].length }] } : {}),
    },
  } as never));
  return messageId;
}

function tapButton(data: string, opts: { from?: number; ackId?: number } = {}): Promise<void> {
  return bot.handleUpdate({
    update_id: nextUpdateId++,
    callback_query: {
      id: `cb${nextUpdateId}`,
      from: { id: opts.from ?? SENDER, is_bot: false, first_name: 'u' },
      chat_instance: 'x',
      data,
      message: {
        message_id: opts.ackId ?? 4000,
        date: 0,
        chat: { id: CHAT, type: 'private', first_name: 'u' },
        from: { id: 123456789, is_bot: true, first_name: 'probe' },
        text: '⏳',
      },
    },
  } as never);
}

function tapTakeBack(messageId: number, opts: { from?: number; ackId?: number } = {}): Promise<void> {
  return tapButton(`queued:${messageId}`, opts);
}

function edit(messageId: number, text: string): Promise<void> {
  return bot.handleUpdate({
    update_id: nextUpdateId++,
    edited_message: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      edit_date: Math.floor(Date.now() / 1000),
      chat: { id: CHAT, type: 'private', first_name: 'u' },
      from: { id: SENDER, is_bot: false, first_name: 'u' },
      text,
    },
  } as never);
}

const callsTo = (method: string) => fx.calls.filter((c) => c.method === method);
const textsSent = () => callsTo('sendMessage').map((c) => String(c.payload.text));
const acksFor = (messageId: number) => callsTo('sendMessage').filter((c) =>
  (c.payload.reply_parameters as { message_id?: number } | undefined)?.message_id === messageId);
const remindersFor = (messageId: number) => acksFor(messageId).filter((c) => c.payload.text === REMINDER);
const answers = () => callsTo('answerCallbackQuery').map((c) => c.payload.text);
const edits = () => callsTo('editMessageText').map((c) => c.payload.text);
const advance = (ms = WAIT_MS) => vi.advanceTimersByTimeAsync(ms);

/** Finish every turn still running or about to run, and let the chain drain. */
async function drain(): Promise<void> {
  fx.pty.isSessionGenerating = () => false;
  for (let i = 0; i < 10; i++) {
    for (const turn of turns.values()) turn.release();
    await advance();
  }
  await Promise.all(pending);
}

beforeEach(() => {
  vi.useFakeTimers();
  fx.calls = [];
  fx.sendGate = null;
  fx.sendFailure = null;
  fx.nextId = 5000;
  fx.pty.isSessionGenerating = () => false;
  fx.pty.interruptOwnTurn = () => false;
  fx.relay.selfStartedTurn = false;
  fx.relay.repliesSent = Promise.resolve();
  started = [];
  startedBy = [];
  arrivedIn = [];
  commandsRun = [];
  btwAsked = [];
  turns = new Map();
  pending = [];
  nextUpdateId = 1;
  nextMessageId = 100;
  slowGate = Promise.resolve();
  bot = makeBot();
});

afterEach(async () => {
  setBranchOpener(undefined);
  await drain();
  forgetParkedMessages();
  forgetInbox();
  fs.rmSync(PARKED_FILE, { force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a message sent while the bot is free', () => {
  it('goes straight through, with no ack', async () => {
    send('hello');
    await advance();

    expect(started).toEqual(['hello']);
    expect(callsTo('sendMessage')).toEqual([]);
  });
});

describe('a message sent during a turn', () => {
  it('is told it is waiting, in reply to itself, with a button to take it back', async () => {
    send('first');
    await advance();
    const second = send('second');
    await advance();

    expect(started).toEqual(['first']);
    const [ack] = acksFor(second);
    expect(ack?.payload.text).toBe('⏳ Queued behind the running turn. Claude reads it at its next step, if the turn has one.');
    expect(ack?.payload.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: '🗑 Take back', callback_data: `queued:${second}` },
          { text: '🔔 Ask me after', callback_data: `queued:park:${second}` },
        ],
        [{ text: '💬 Ask as /btw', callback_data: `queued:btw:${second}` }],
        [{ text: '⚡ Interrupt & send', callback_data: `queued:steer:${second}` }],
      ],
    });
    // Still goes out if the sender has deleted the message meanwhile.
    expect((ack?.payload.reply_parameters as { allow_sending_without_reply?: boolean }).allow_sending_without_reply).toBe(true);
  });

  it('reaches Claude once the turn ends, and the ack comes down', async () => {
    send('first');
    await advance();
    send('second');
    await advance();

    turns.get('first')!.release();
    await advance();

    expect(started).toEqual(['first', 'second']);
    expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toEqual([5000]);
  });

  it("doesn't flash an ack when the wait is over before it is due", async () => {
    send('first');
    await advance();
    send('second');
    await advance(100);
    turns.get('first')!.release();
    await advance();

    expect(started).toEqual(['first', 'second']);
    expect(callsTo('sendMessage')).toEqual([]);
    expect(callsTo('deleteMessage')).toEqual([]);
  });

  it('keeps the order it was sent in, however long the acks take', async () => {
    let openGate!: () => void;
    fx.sendGate = new Promise<void>((resolve) => { openGate = resolve; });

    send('first');
    await advance();
    send('second');
    send('third');
    await advance();

    // The acks are stuck on their way out, and nothing is waiting for them.
    expect(callsTo('sendMessage')).toHaveLength(2);
    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first', 'second']);
    turns.get('second')!.release();
    await advance();
    expect(started).toEqual(['first', 'second', 'third']);

    // An ack that lands after its message went through still comes down.
    openGate();
    await advance();
    expect(callsTo('deleteMessage')).toHaveLength(2);
  });

  it('acks a second message that arrived before the first had started its turn', async () => {
    // Delivered together, as one getUpdates response hands them over.
    send('first');
    const second = send('second');
    await advance();

    expect(started).toEqual(['first']);
    expect(acksFor(second)).toHaveLength(1);
  });

});

describe('a message sent while there was no bot', () => {
  const LEFT_OVER = '🔔 I was gone for a while, and this was waiting for Claude. Still want to send it?\n'
    + '✏️ Edit your message above to change what goes out.';
  const sentAgo = (ms: number) => ({ date: Math.floor((Date.now() - ms) / 1000) });
  const HOUR = 60 * 60_000;

  it('goes to Claude when the bot is back', async () => {
    send('sent during the restart', sentAgo(5 * 60_000));
    await advance();

    expect(started).toEqual(['sent during the restart']);
  });

  it("is asked about once Claude is free when that was long ago, and doesn't hold up the rest", async () => {
    const old = send('sent hours ago', sentAgo(3 * HOUR));
    send('sent just now');
    await advance();
    expect(started).toEqual(['sent just now']);
    expect(acksFor(old)).toEqual([]);

    turns.get('sent just now')!.release();
    await advance(2 * WAIT_MS);
    expect(started).toEqual(['sent just now']);
    expect(acksFor(old).map((c) => c.payload.text)).toEqual([LEFT_OVER]);

    await tapButton(`queued:send:${old}`);
    await advance();
    expect(started).toEqual(['sent just now', 'sent hours ago']);
  });

  it('runs a bot command however old it is', async () => {
    send('/clear', sentAgo(3 * HOUR));
    await advance();

    expect(commandsRun).toEqual(['/clear']);
  });
});

describe('taking a message back', () => {
  it("means it never reaches Claude, and the running turn isn't touched", async () => {
    send('first');
    await advance();
    const second = send('second');
    await advance();

    await tapTakeBack(second);
    await advance();

    expect(answers()).toEqual(['Taken back.']);
    expect(callsTo('editMessageText').at(-1)?.payload).toMatchObject({
      message_id: 5000,
      text: '🗑 Taken back before it reached Claude.',
      reply_markup: { inline_keyboard: [] },
    });
    expect(turns.get('first')!.cancelled).toBe(false);
    expect(isProcessing(String(CHAT))).toBe(true);

    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first']);
    // The ack stays, as the record of what happened to the message.
    expect(callsTo('deleteMessage')).toEqual([]);
  });

  it('leaves whatever was waiting behind it in line', async () => {
    send('first');
    await advance();
    const second = send('second');
    send('third');
    await advance();

    await tapTakeBack(second);
    turns.get('first')!.release();
    await advance();

    expect(started).toEqual(['first', 'third']);
  });

  it('answers a second tap without doing anything twice', async () => {
    send('first');
    await advance();
    const second = send('second');
    await advance();

    await tapTakeBack(second);
    await tapTakeBack(second);
    await advance();

    expect(answers()).toEqual(['Taken back.', 'Already taken back.']);
    expect(callsTo('editMessageText')).toHaveLength(1);
  });

  it('is too late once its turn has started', async () => {
    send('first');
    await advance();
    const second = send('second');
    await advance();
    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first', 'second']);

    await tapTakeBack(second);
    await advance();

    expect(answers()).toEqual(['This message is no longer waiting.']);
    expect(turns.get('second')!.cancelled).toBe(false);
  });

  it('owns up on an ack left standing by a restart', async () => {
    // Nothing in memory knows this message: the bot restarted since it was acked.
    await tapTakeBack(777, { ackId: 4242 });

    expect(answers()).toEqual(['This message is no longer waiting.']);
    expect(callsTo('editMessageText').at(-1)?.payload).toMatchObject({
      message_id: 4242,
      text: '⌛ No longer waiting. If Claude never answered it, send it again.',
      reply_markup: { inline_keyboard: [] },
    });
  });

  it("is refused to someone else in the chat, and the message still goes through", async () => {
    send('first');
    await advance();
    const second = send('second');
    await advance();

    await tapTakeBack(second, { from: STRANGER });
    await advance();

    expect(answers()).toEqual(['Only the person who sent this, or an admin, can do that.']);
    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first', 'second']);
  });

  it("is open to an admin, for someone else's message", async () => {
    send('first');
    await advance();
    const second = send('second', { from: STRANGER });
    await advance();

    await tapTakeBack(second, { from: SENDER });
    turns.get('first')!.release();
    await advance();

    expect(answers()).toEqual(['Taken back.']);
    expect(started).toEqual(['first']);
  });
});

describe('setting a message aside', () => {
  /** A turn running, and a message behind it set aside. The ack is message 5000. */
  async function setAside(text = 'second'): Promise<number> {
    send('first');
    await advance();
    const id = send(text);
    await advance();
    await tapButton(`queued:park:${id}`, { ackId: 5000 });
    return id;
  }

  /** Set aside, with the turn over and the question up. */
  async function asked(text = 'second'): Promise<number> {
    const id = await setAside(text);
    turns.get('first')!.release();
    await advance();
    expect(remindersFor(id)).toHaveLength(1);
    return id;
  }

  it("isn't offered on a bot command, which has no answer to read first", async () => {
    send('first');
    await advance();
    const clear = send('/clear');
    await advance();

    expect(acksFor(clear)[0]?.payload.reply_markup).toEqual({
      inline_keyboard: [
        [{ text: '🗑 Take back', callback_data: `queued:${clear}` }],
        [{ text: '⚡ Interrupt & send', callback_data: `queued:steer:${clear}` }],
      ],
    });
  });

  it('says so on the ack, and leaves the running turn alone', async () => {
    const id = await setAside();

    expect(answers()).toEqual(['Set aside.']);
    expect(callsTo('editMessageText').at(-1)?.payload).toMatchObject({
      message_id: 5000,
      text: "🔔 Set aside. I'll ask when Claude is done.",
      reply_markup: {
        inline_keyboard: [
          [{ text: '🗑 Take back', callback_data: `queued:${id}` }],
          [{ text: '⚡ Interrupt & send', callback_data: `queued:steer:${id}` }],
        ],
      },
    });
    expect(turns.get('first')!.cancelled).toBe(false);
    expect(isProcessing(String(CHAT))).toBe(true);
    expect(remindersFor(id)).toEqual([]);
  });

  it("doesn't go out when the turn ends, and asks instead, in a way that reaches someone who looked away", async () => {
    const id = await setAside();

    turns.get('first')!.release();
    await advance();

    expect(started).toEqual(['first']);
    const [reminder] = remindersFor(id);
    expect(reminder?.payload.reply_markup).toEqual({
      inline_keyboard: [[
        { text: '📤 Send', callback_data: `queued:send:${id}` },
        { text: '🗑 Drop', callback_data: `queued:drop:${id}` },
      ]],
    });
    expect(reminder?.payload.reply_parameters).toEqual({ message_id: id, allow_sending_without_reply: true });
    expect(reminder?.payload.disable_notification).toBeUndefined();
    // The notice has served, and it would only sit above the reply saying it's still to come.
    expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toEqual([5000]);
  });

  it('asks only once, however long the question goes unanswered', async () => {
    const id = await asked();

    await advance(60_000);

    expect(remindersFor(id)).toHaveLength(1);
    expect(started).toEqual(['first']);
  });

  it('asks about each message set aside, and handles them one by one', async () => {
    const second = await setAside('second');
    const third = send('third');
    await advance();
    await tapButton(`queued:park:${third}`, { ackId: 5001 });
    turns.get('first')!.release();
    await advance();

    expect(remindersFor(second)).toHaveLength(1);
    expect(remindersFor(third)).toHaveLength(1);

    await tapButton(`queued:send:${third}`);
    await advance();
    expect(started).toEqual(['first', 'third']);

    await tapButton(`queued:drop:${second}`);
    await advance();
    expect(started).toEqual(['first', 'third']);
  });

  it("doesn't hold up what's behind it, and asks once that has finished too", async () => {
    const id = await setAside();
    send('third');
    await advance();

    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first', 'third']);
    expect(remindersFor(id)).toEqual([]);

    turns.get('third')!.release();
    await advance();
    expect(remindersFor(id)).toHaveLength(1);
    expect(started).toEqual(['first', 'third']);
  });

  it("doesn't ask while the next message is on its way to a turn, which isn't one yet", async () => {
    let openGate!: () => void;
    slowGate = new Promise<void>((resolve) => { openGate = resolve; });
    const id = await setAside();
    send('slow');
    await advance();

    turns.get('first')!.release();
    await advance();
    expect(isProcessing(String(CHAT))).toBe(false);
    expect(remindersFor(id)).toEqual([]);

    openGate();
    await advance();
    expect(started).toEqual(['first', 'slow']);
    expect(remindersFor(id)).toEqual([]);

    turns.get('slow')!.release();
    await advance();
    expect(remindersFor(id)).toHaveLength(1);
  });

  it('asks after a turn Claude started itself, and below its reply', async () => {
    fx.pty.isSessionGenerating = () => true;
    const id = send('hello');
    await advance();
    await tapButton(`queued:park:${id}`, { ackId: 5000 });
    await advance();
    expect(remindersFor(id)).toEqual([]);

    // The screen has stopped, but the session log hasn't closed the turn yet.
    fx.pty.isSessionGenerating = () => false;
    fx.relay.selfStartedTurn = true;
    await advance();
    expect(remindersFor(id)).toEqual([]);

    // Closed, with the reply still on its way to the chat.
    let replySent!: () => void;
    fx.relay.repliesSent = new Promise<void>((resolve) => { replySent = resolve; });
    fx.relay.selfStartedTurn = false;
    await advance();
    expect(remindersFor(id)).toEqual([]);

    replySent();
    await advance();
    expect(remindersFor(id)).toHaveLength(1);
    expect(started).toEqual([]);
  });

  it('asks after a turn no update started, which only the request queue knows about', async () => {
    void queueRequest(String(CHAT), () => runTurn('[scheduled]'));
    await advance();
    const id = send('hello');
    await advance();
    await tapButton(`queued:park:${id}`, { ackId: 5000 });
    await advance();
    expect(remindersFor(id)).toEqual([]);

    turns.get('[scheduled]')!.release();
    await advance();

    expect(remindersFor(id)).toHaveLength(1);
    expect(started).toEqual(['[scheduled]']);
  });

  it('stops holding up a bot command the moment it is set aside', async () => {
    // Behind a turn no update started, what a bot command waits for is the message
    // ahead of it, which is waiting for Claude. Once set aside, it isn't any more.
    void queueRequest(String(CHAT), () => runTurn('[scheduled]'));
    await advance();
    const id = send('hello');
    send('/clear');
    await advance();
    expect(commandsRun).toEqual([]);

    await tapButton(`queued:park:${id}`, { ackId: 5000 });
    await advance();

    expect(commandsRun).toEqual(['/clear']);
    expect(turns.get('[scheduled]')!.cancelled).toBe(false);
  });

  it('goes out on Send, and the question says so', async () => {
    const id = await asked();

    await tapButton(`queued:send:${id}`, { ackId: 5001 });
    await advance();

    expect(started).toEqual(['first', 'second']);
    expect(answers()).toContain('Sent.');
    expect(callsTo('editMessageText').at(-1)?.payload).toMatchObject({
      message_id: 5001,
      text: '📤 Sent.',
      reply_markup: { inline_keyboard: [] },
    });
  });

  it('goes out only once, however often Send is tapped', async () => {
    const id = await asked();

    await tapButton(`queued:send:${id}`);
    await tapButton(`queued:send:${id}`);
    await advance();

    expect(started).toEqual(['first', 'second']);
    expect(answers().at(-1)).toBe('Already dealt with.');
    expect(callsTo('editMessageReplyMarkup')).toHaveLength(1);
    // The second tap leaves "📤 Sent." standing, rather than calling it lost.
    expect(edits()).not.toContain('⌛ No longer waiting. If Claude never answered it, send it again.');
  });

  it('waits its turn like any other message when Send is tapped during one', async () => {
    const id = await asked();
    send('third');
    await advance();
    expect(started).toEqual(['first', 'third']);

    await tapButton(`queued:send:${id}`);
    await advance();

    expect(started).toEqual(['first', 'third']);
    expect(textsSent().filter((text) => text === '⏳ Queued behind the running turn. Claude reads it at its next step, if the turn has one.')).toHaveLength(2);

    turns.get('third')!.release();
    await advance();
    expect(started).toEqual(['first', 'third', 'second']);
  });

  it('can be set aside again when Send finds another turn running', async () => {
    const id = await asked();
    send('third');
    await advance();
    await tapButton(`queued:send:${id}`);
    await advance();

    await tapButton(`queued:park:${id}`, { ackId: 5002 });
    turns.get('third')!.release();
    await advance();

    expect(started).toEqual(['first', 'third']);
    expect(remindersFor(id)).toHaveLength(2);

    await tapButton(`queued:send:${id}`);
    await advance();
    expect(started).toEqual(['first', 'third', 'second']);
  });

  it('never goes out on Drop', async () => {
    const id = await asked();

    await tapButton(`queued:drop:${id}`, { ackId: 5001 });
    await advance();

    expect(started).toEqual(['first']);
    expect(answers()).toContain('Dropped.');
    expect(callsTo('editMessageText').at(-1)?.payload).toMatchObject({
      message_id: 5001,
      text: '🗑 Dropped before it reached Claude.',
      reply_markup: { inline_keyboard: [] },
    });
  });

  it('can be taken back while it is still in line, and then nothing asks about it', async () => {
    const id = await setAside();

    await tapTakeBack(id);
    turns.get('first')!.release();
    await advance();

    expect(started).toEqual(['first']);
    expect(remindersFor(id)).toEqual([]);
    expect(edits()).toContain('🗑 Taken back before it reached Claude.');
  });

  it('can be taken back after its place in line has gone, and then nothing asks about it', async () => {
    const id = await setAside();
    send('third');
    await advance();
    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first', 'third']);

    await tapTakeBack(id, { ackId: 5000 });
    expect(callsTo('editMessageText').at(-1)?.payload).toMatchObject({
      message_id: 5000,
      text: '🗑 Taken back before it reached Claude.',
    });
    turns.get('third')!.release();
    await advance();

    expect(started).toEqual(['first', 'third']);
    expect(remindersFor(id)).toEqual([]);
  });

  it('answers a second tap without setting it aside twice', async () => {
    const id = await setAside();

    await tapButton(`queued:park:${id}`, { ackId: 5000 });
    turns.get('first')!.release();
    await advance();

    expect(answers()).toEqual(['Set aside.', 'Already set aside.']);
    expect(remindersFor(id)).toHaveLength(1);
  });

  it('is too late once its turn has started', async () => {
    send('first');
    await advance();
    const id = send('second');
    await advance();
    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first', 'second']);

    await tapButton(`queued:park:${id}`);
    await advance();

    expect(answers()).toEqual(['This message is no longer waiting.']);
    expect(remindersFor(id)).toEqual([]);
  });

  it('stays set aside through /cancel, which brings the question on', async () => {
    const id = await setAside();
    send('third');
    await advance();

    send('/cancel');
    await advance();

    expect(turns.get('first')!.cancelled).toBe(true);
    expect(started).toEqual(['first']);
    // Only the third was dropped.
    expect(textsSent()).toContain('🛑 Cancelled. (1 queued request cleared)');
    expect(remindersFor(id)).toHaveLength(1);
  });

  it('stays set aside when /steer replaces the turn', async () => {
    const id = await setAside();

    send('/steer third');
    await advance();
    expect(started).toEqual(['first', 'third']);

    turns.get('third')!.release();
    await advance();
    expect(remindersFor(id)).toHaveLength(1);
  });

  it("is refused to someone else in the chat, at every step", async () => {
    send('first');
    await advance();
    const id = send('second');
    await advance();

    await tapButton(`queued:park:${id}`, { from: STRANGER });
    await advance();
    expect(answers().at(-1)).toBe('Only the person who sent this, or an admin, can do that.');
    expect(remindersFor(id)).toEqual([]);

    await tapButton(`queued:park:${id}`);
    turns.get('first')!.release();
    await advance();

    await tapButton(`queued:send:${id}`, { from: STRANGER });
    await tapButton(`queued:drop:${id}`, { from: STRANGER });
    await advance();
    expect(answers().slice(-2)).toEqual([
      'Only the person who sent this, or an admin, can do that.',
      'Only the person who sent this, or an admin, can do that.',
    ]);
    expect(started).toEqual(['first']);

    // Still there to be decided on by the person who can.
    await tapButton(`queued:send:${id}`);
    await advance();
    expect(started).toEqual(['first', 'second']);
  });

  it("is open to an admin, for someone else's message, which still goes out as theirs", async () => {
    send('first');
    await advance();
    const id = send('second', { from: STRANGER });
    await advance();

    await tapButton(`queued:park:${id}`, { from: SENDER });
    turns.get('first')!.release();
    await advance();
    await tapButton(`queued:send:${id}`, { from: SENDER });
    await advance();

    expect(started).toEqual(['first', 'second']);
    expect(startedBy.at(-1)).toBe(STRANGER);
  });

  it("gives up on a chat that refuses the question, rather than asking it every second", async () => {
    fx.sendFailure = {
      text: REMINDER,
      error: new GrammyError(
        'Forbidden',
        { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' },
        'sendMessage',
        {},
      ),
    };
    const id = await setAside();

    turns.get('first')!.release();
    await advance(10_000);

    expect(remindersFor(id)).toHaveLength(1);
    // The next restart tries again, since it's still on disk.
    fx.sendFailure = null;
    forgetParkedMessages();
    initParkedMessages(bot);
    armReminders();
    await advance();
    expect(remindersFor(id)).toHaveLength(2);
  });

  it.each([
    ['a network failure', new Error('socket hang up')],
    ['an outage of Telegram', new GrammyError(
      'Bad Gateway', { ok: false, error_code: 502, description: 'Bad Gateway' }, 'sendMessage', {},
    )],
    ['a refusal that is only for now', new GrammyError(
      'Too Many Requests',
      { ok: false, error_code: 429, description: 'Too Many Requests: retry after 2552', parameters: { retry_after: 2552 } },
      'sendMessage',
      {},
    )],
  ])('keeps asking through %s', async (_what, error) => {
    fx.sendFailure = { text: REMINDER, error };
    const id = await setAside();

    turns.get('first')!.release();
    await advance(3_000);
    expect(remindersFor(id).length).toBeGreaterThan(1);

    const tries = remindersFor(id).length;
    fx.sendFailure = null;
    await advance();
    await advance(10_000);
    expect(remindersFor(id)).toHaveLength(tries + 1);
  });

  describe('across a restart', () => {
    function restart(): void {
      forgetParkedMessages();
      initParkedMessages(bot);
    }

    it('still asks about a message the old process never got round to', async () => {
      const id = await setAside();
      turns.get('first')!.release();
      restart();
      await advance();
      expect(remindersFor(id)).toEqual([]);

      // What src/index.ts does once the resume paths have run.
      armReminders();
      await advance();

      expect(remindersFor(id)).toHaveLength(1);
      expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toEqual([5000]);
    });

    it('still sends from a question asked before it', async () => {
      const id = await asked();
      restart();
      armReminders();
      await advance();
      expect(remindersFor(id)).toHaveLength(1);

      await tapButton(`queued:send:${id}`);
      await advance();

      expect(started).toEqual(['first', 'second']);
    });

    it('still drops from a question asked before it, and stays dropped', async () => {
      const id = await asked();
      restart();

      await tapButton(`queued:drop:${id}`);
      restart();
      armReminders();
      await advance();

      expect(started).toEqual(['first']);
      expect(remindersFor(id)).toHaveLength(1);
      await tapButton(`queued:send:${id}`);
      await advance();
      expect(started).toEqual(['first']);
    });

    it('starts empty from a file it cannot read, and says nothing to anyone', async () => {
      fs.writeFileSync(PARKED_FILE, '{ not json');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      restart();
      armReminders();
      await advance();

      expect(callsTo('sendMessage')).toEqual([]);
    });
  });

  describe('with an edit', () => {
    it('sends the edit, not what was first typed', async () => {
      const id = await setAside();

      await edit(id, 'second, fixed');
      turns.get('first')!.release();
      await advance();
      await tapButton(`queued:send:${id}`);
      await advance();

      expect(started).toEqual(['first', 'second, fixed']);
    });

    it('sends an edit made after the question went up', async () => {
      const id = await asked();

      await edit(id, 'second, fixed');
      await tapButton(`queued:send:${id}`);
      await advance();

      expect(started).toEqual(['first', 'second, fixed']);
    });

    it('keeps an edit across a restart', async () => {
      const id = await asked();

      await edit(id, 'second, fixed');
      forgetParkedMessages();
      initParkedMessages(bot);
      await tapButton(`queued:send:${id}`);
      await advance();

      expect(started).toEqual(['first', 'second, fixed']);
    });
  });

  describe('left unanswered', () => {
    it('is asked again below the next reply, without a buzz, and the old question comes down', async () => {
      const id = await asked();
      expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toEqual([5000]);

      send('third');
      await advance();
      // Not while the turn runs: the reply it belongs under isn't there yet.
      expect(remindersFor(id)).toHaveLength(1);

      turns.get('third')!.release();
      await advance();
      const reminders = remindersFor(id);
      expect(reminders).toHaveLength(2);
      expect(reminders[0]?.payload.disable_notification).toBeUndefined();
      expect(reminders[1]?.payload.disable_notification).toBe(true);
      expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toEqual([5000, 5001]);

      await tapButton(`queued:send:${id}`);
      await advance();
      expect(started).toEqual(['first', 'third', 'second']);
    });

    it("isn't asked again when nothing but a bot command has run", async () => {
      const id = await asked();

      send('/clear');
      await advance();
      await advance();

      expect(commandsRun).toEqual(['/clear']);
      expect(remindersFor(id)).toHaveLength(1);
    });

    it('is asked again after a Send on another message, which is a turn like any other', async () => {
      const second = await setAside('second');
      const third = send('third');
      await advance();
      await tapButton(`queued:park:${third}`, { ackId: 5001 });
      turns.get('first')!.release();
      await advance();
      expect(remindersFor(second)).toHaveLength(1);
      expect(remindersFor(third)).toHaveLength(1);

      await tapButton(`queued:send:${third}`);
      await advance();
      turns.get('third')!.release();
      await advance();

      expect(remindersFor(second)).toHaveLength(2);
      expect(remindersFor(third)).toHaveLength(1);
    });
  });
});

describe('an edit to a message still in line', () => {
  it('is what goes out', async () => {
    send('first');
    await advance();
    const id = send('second');
    await advance();

    await edit(id, 'second, fixed');
    turns.get('first')!.release();
    await advance();

    expect(started).toEqual(['first', 'second, fixed']);
  });

  it("doesn't wait behind the turn to land", async () => {
    send('first');
    await advance();
    const id = send('second');
    await advance();

    // Behind sequentialize this wouldn't return until the turn had ended.
    await edit(id, 'second, fixed');

    expect(turns.get('first')!.cancelled).toBe(false);
    expect(isProcessing(String(CHAT))).toBe(true);
  });

  it('is ignored once the message has gone out', async () => {
    const id = send('first');
    await advance();

    await edit(id, 'first, fixed');
    turns.get('first')!.release();
    await advance();

    expect(started).toEqual(['first']);
    expect(callsTo('sendMessage')).toEqual([]);
  });
});

describe('/cancel', () => {
  it('stops the turn without letting what was waiting behind it through', async () => {
    send('first');
    await advance();
    send('second');
    send('third');
    await advance();

    send('/cancel');
    await advance();

    expect(turns.get('first')!.cancelled).toBe(true);
    expect(started).toEqual(['first']);
    expect(textsSent()).toContain('🛑 Cancelled. (2 queued requests cleared)');
    expect(callsTo('editMessageText').map((c) => c.payload.text)).toEqual([
      '🛑 Cancelled before it reached Claude.',
      '🛑 Cancelled before it reached Claude.',
    ]);
  });

  it('leaves the chat free for the next message', async () => {
    send('first');
    await advance();
    send('second');
    await advance();
    send('/cancel');
    await advance();

    send('third');
    await advance();

    expect(started).toEqual(['first', 'third']);
  });

  it('drops a message before its ack is even due', async () => {
    send('first');
    await advance();
    send('second');
    await advance(100);
    send('/cancel');
    await advance();

    expect(started).toEqual(['first']);
    expect(acksFor(101)).toEqual([]);
    expect(textsSent()).toContain('🛑 Cancelled. (1 queued request cleared)');
  });

  it('says there was nothing to cancel when there was not', async () => {
    send('/cancel');
    await advance();

    expect(textsSent()).toEqual(['ℹ️ Nothing to cancel.']);
  });
});

describe('a turn Claude started itself', () => {
  beforeEach(() => {
    fx.pty.isSessionGenerating = () => true;
  });

  it('holds a message until it ends, naming what the wait is for', async () => {
    const id = send('hello');
    await advance();

    expect(started).toEqual([]);
    expect(isProcessing(String(CHAT))).toBe(false);
    expect(acksFor(id)[0]?.payload.text).toBe('⏳ Queued behind a turn Claude started itself. Claude reads it at its next step, if the turn has one.');

    fx.pty.isSessionGenerating = () => false;
    await advance();

    expect(started).toEqual(['hello']);
    expect(callsTo('deleteMessage')).toHaveLength(1);
  });

  it('can have a message taken back without interrupting it', async () => {
    const interrupt = vi.fn(() => true);
    fx.pty.interruptOwnTurn = interrupt;
    const id = send('hello');
    await advance();

    await tapTakeBack(id);
    fx.pty.isSessionGenerating = () => false;
    await advance();

    expect(started).toEqual([]);
    expect(interrupt).not.toHaveBeenCalled();
  });

  it('is what /cancel stops when no turn of ours is running, and the message goes with it', async () => {
    const interrupt = vi.fn(() => true);
    fx.pty.interruptOwnTurn = interrupt;
    send('hello');
    await advance();

    send('/cancel');
    await advance();

    expect(interrupt).toHaveBeenCalledOnce();
    expect(started).toEqual([]);
    expect(textsSent()).toContain('🛑 Cancelled. (1 queued request cleared)');
  });

  it('is stopped by /cancel with nothing waiting, too', async () => {
    fx.pty.interruptOwnTurn = () => true;
    send('/cancel');
    await advance();

    expect(textsSent()).toEqual(['🛑 Cancelled.']);
  });

  it("lets go after the ceiling, so the provider's wait can report a turn that never ends", async () => {
    send('hello');
    await advance();
    expect(started).toEqual([]);

    await advance(29 * 60_000);
    expect(started).toEqual([]);
    await advance(2 * 60_000);
    expect(started).toEqual(['hello']);
  });

  it("doesn't hold up a bot command, which doesn't need Claude", async () => {
    send('/clear');
    await advance();

    expect(commandsRun).toEqual(['/clear']);
    expect(callsTo('sendMessage')).toEqual([]);
  });
});

describe('a turn no update started, like a /cron fire', () => {
  // These hold nothing in sequentialize, which is what makes them different: a
  // message gets past it and is held by holdQueuedMessage instead.
  function fireScheduled(): void {
    void queueRequest(String(CHAT), () => runTurn('[scheduled]'));
  }

  it('holds a message until it ends', async () => {
    fireScheduled();
    await advance();
    const id = send('hello');
    await advance();

    expect(started).toEqual(['[scheduled]']);
    expect(acksFor(id)[0]?.payload.text).toBe('⏳ Queued behind the running turn. Claude reads it at its next step, if the turn has one.');

    turns.get('[scheduled]')!.release();
    await advance();

    expect(started).toEqual(['[scheduled]', 'hello']);
    expect(callsTo('deleteMessage')).toHaveLength(1);
  });

  it('can have a message taken back', async () => {
    fireScheduled();
    await advance();
    const id = send('hello');
    await advance();

    await tapTakeBack(id);
    await advance();
    turns.get('[scheduled]')!.release();
    await advance();

    expect(started).toEqual(['[scheduled]']);
    expect(turns.get('[scheduled]')!.cancelled).toBe(false);
  });

  it("doesn't count towards the ceiling on a turn Claude starts straight after", async () => {
    // Longer than the ceiling, with the screen saying Claude is at work
    // throughout. Only what comes after it counts as Claude's own turn.
    fx.pty.isSessionGenerating = () => true;
    fireScheduled();
    await advance();
    send('hello');
    await advance(31 * 60_000);
    expect(started).toEqual(['[scheduled]']);

    turns.get('[scheduled]')!.release();
    await advance();
    expect(started).toEqual(['[scheduled]']);
  });

  it("doesn't hold up a bot command, which doesn't need Claude", async () => {
    fireScheduled();
    await advance();
    send('/clear');
    await advance();

    expect(commandsRun).toEqual(['/clear']);
  });
});

describe('a bot command sent during a turn', () => {
  it('gets the ack too, since it is waiting as well', async () => {
    send('first');
    await advance();
    const clear = send('/clear');
    await advance();

    expect(commandsRun).toEqual([]);
    expect(acksFor(clear)).toHaveLength(1);

    turns.get('first')!.release();
    await advance();
    expect(commandsRun).toEqual(['/clear']);
    expect(callsTo('deleteMessage')).toHaveLength(1);
  });

  it('can be taken back like anything else', async () => {
    send('first');
    await advance();
    const clear = send('/clear');
    await advance();

    await tapTakeBack(clear);
    turns.get('first')!.release();
    await advance();

    expect(commandsRun).toEqual([]);
  });

  it('counts as a message when the bot has no such command, since Claude gets typed it', async () => {
    fx.pty.isSessionGenerating = () => true;
    send('/some-project-command');
    await advance();
    expect(started).toEqual([]);

    fx.pty.isSessionGenerating = () => false;
    await advance();
    expect(started).toEqual(['/some-project-command']);
  });
});

describe('sending a message in place of the turn', () => {
  const STEERING = '⚡ Stopping the turn, then sending this.';

  describe('with Interrupt & send', () => {
    it('stops the turn, and the message goes out once it has', async () => {
      send('first');
      await advance();
      const second = send('second');
      await advance();

      await tapButton(`queued:steer:${second}`, { ackId: 5000 });
      await advance();

      expect(turns.get('first')!.cancelled).toBe(true);
      expect(started).toEqual(['first', 'second']);
      expect(answers()).toEqual(['Stopping the turn.']);
      expect(callsTo('editMessageText').at(-1)?.payload).toMatchObject({
        message_id: 5000,
        text: STEERING,
        reply_markup: { inline_keyboard: [[{ text: '🗑 Take back', callback_data: `queued:${second}` }]] },
      });
    });

    it('drops everything else waiting, as /cancel would', async () => {
      send('first');
      await advance();
      send('second');
      const third = send('third');
      send('fourth');
      await advance();

      await tapButton(`queued:steer:${third}`, { ackId: 5001 });
      await advance();

      expect(started).toEqual(['first', 'third']);
      expect(edits().filter((text) => text === '🛑 Cancelled before it reached Claude.')).toHaveLength(2);
    });

    it("leaves a message set aside where it is", async () => {
      send('first');
      await advance();
      const second = send('second');
      const third = send('third');
      await advance();
      await tapButton(`queued:park:${second}`, { ackId: 5000 });

      await tapButton(`queued:steer:${third}`, { ackId: 5001 });
      await advance();

      expect(started).toEqual(['first', 'third']);
      expect(remindersFor(second)).toEqual([]);
      turns.get('third')!.release();
      await advance();
      expect(remindersFor(second)).toHaveLength(1);
    });

    it('stops the turn only once, however often it is tapped', async () => {
      // Leaves the turn running for now, so the second tap finds the message still waiting.
      holdOnAbort = true;
      send('first');
      await advance();
      const second = send('second');
      await advance();

      await tapButton(`queued:steer:${second}`, { ackId: 5000 });
      await tapButton(`queued:steer:${second}`, { ackId: 5000 });
      await advance();

      expect(aborts).toBe(1);
      expect(answers()).toEqual(['Stopping the turn.', 'Already stopping the turn for it.']);
      turns.get('first')!.release();
      await advance();
      expect(started).toEqual(['first', 'second']);
    });

    it('can still be taken back while the turn winds down', async () => {
      send('first');
      await advance();
      const second = send('second');
      await advance();
      // A stop that leaves the turn running, for now.
      holdOnAbort = true;

      await tapButton(`queued:steer:${second}`, { ackId: 5000 });
      await tapTakeBack(second, { ackId: 5000 });
      turns.get('first')!.release();
      await advance();

      expect(started).toEqual(['first']);
    });

    it('stops a turn Claude started itself', async () => {
      let generating = true;
      fx.pty.isSessionGenerating = () => generating;
      fx.pty.interruptOwnTurn = () => { generating = false; return true; };
      const id = send('second');
      await advance();

      await tapButton(`queued:steer:${id}`, { ackId: 5000 });
      await advance();

      expect(started).toEqual(['second']);
    });

    it("is refused to someone else in the chat, and the turn keeps going", async () => {
      send('first');
      await advance();
      const second = send('second');
      await advance();

      await tapButton(`queued:steer:${second}`, { from: STRANGER, ackId: 5000 });
      await advance();

      expect(turns.get('first')!.cancelled).toBe(false);
      expect(started).toEqual(['first']);
    });
  });

  describe('with /steer', () => {
    it('stops the turn and sends the rest of the message in its place', async () => {
      send('first');
      await advance();

      send('/steer actually, use tabs');
      await advance();

      expect(turns.get('first')!.cancelled).toBe(true);
      expect(started).toEqual(['first', 'actually, use tabs']);
      expect(textsSent()).not.toContain('🛑 Cancelled.');
    });

    it('drops what was waiting, but not itself', async () => {
      send('first');
      await advance();
      send('second');
      await advance();

      send('/steer third');
      await advance();

      expect(started).toEqual(['first', 'third']);
      expect(edits()).toEqual(['🛑 Cancelled before it reached Claude.']);
    });

    it('leaves what was sent right behind it in line behind it', async () => {
      holdOnAbort = true;
      send('first');
      await advance();

      // In one go, as after a restart of the bot.
      send('/steer second');
      send('third');
      await advance();
      turns.get('first')!.release();
      await advance();
      expect(started).toEqual(['first', 'second']);

      turns.get('second')!.release();
      await advance();
      expect(started).toEqual(['first', 'second', 'third']);
      expect(aborts).toBe(1);
      expect(edits()).toEqual([]);
    });

    it('goes as it was edited while the turn winds down', async () => {
      holdOnAbort = true;
      send('first');
      await advance();
      const id = send('/steer use tabs');
      await advance();

      await edit(id, '/steer use spaces');
      turns.get('first')!.release();
      await advance();
      expect(started).toEqual(['first', 'use spaces']);
    });

    it('says what it is doing while the turn winds down, with only Take back', async () => {
      holdOnAbort = true;
      send('first');
      await advance();

      const id = send('/steer fix');
      await advance();

      expect(acksFor(id)[0]?.payload).toMatchObject({
        text: STEERING,
        reply_markup: { inline_keyboard: [[{ text: '🗑 Take back', callback_data: `queued:${id}` }]] },
      });
      turns.get('first')!.release();
      await advance();
      expect(started).toEqual(['first', 'fix']);
    });

    it('stops a turn Claude started itself', async () => {
      let generating = true;
      fx.pty.isSessionGenerating = () => generating;
      fx.pty.interruptOwnTurn = () => { generating = false; return true; };

      send('/steer fix');
      await advance();

      expect(started).toEqual(['fix']);
    });

    it('is just a message when nothing is running, and stops nothing', async () => {
      const interruptOwnTurn = vi.fn(() => false);
      fx.pty.interruptOwnTurn = interruptOwnTurn;

      send('/steer fix');
      await advance();

      expect(started).toEqual(['fix']);
      expect(interruptOwnTurn).not.toHaveBeenCalled();
      expect(callsTo('sendMessage')).toEqual([]);
    });

    it('says how to use it when there is nothing after it, and stops nothing', async () => {
      send('first');
      await advance();

      send('/steer');
      await advance();

      expect(turns.get('first')!.cancelled).toBe(false);
      expect(textsSent()).toEqual([expect.stringContaining('/steer <text>')]);
    });
  });
});

describe('/refocus', () => {
  const compact = (task: string) => `/compact ${refocusCompactFocus(task)}`;
  const NOTICE = '🎯 Compacting this conversation around the task, then starting on it.';

  it('tells the summary to keep the question a short reply answers', () => {
    const focus = refocusCompactFocus('yes make it');
    expect(focus).toContain('short reply to the conversation\'s last message');
    expect(focus).toContain('keep that question or proposal in full');
    expect(focus.endsWith('The task: yes make it')).toBe(true);
  });

  it('compacts around the task, then sends the task once the compact is over', async () => {
    const id = send('/refocus write the migration');
    await advance();

    expect(acksFor(id).map((c) => c.payload.text)).toEqual([NOTICE]);
    expect(started).toEqual([compact('write the migration')]);

    turns.get(compact('write the migration'))!.release();
    await advance();
    expect(started).toEqual([compact('write the migration'), 'write the migration']);
  });

  it('waits behind a running turn like any message, and says what it does when its turn has come', async () => {
    send('first');
    await advance();

    const id = send('/refocus write the migration');
    await advance();
    expect(started).toEqual(['first']);
    expect(acksFor(id).map((c) => c.payload.text)).toEqual(['⏳ Queued behind the running turn.']);

    turns.get('first')!.release();
    await advance();
    expect(acksFor(id).map((c) => c.payload.text)).toEqual(['⏳ Queued behind the running turn.', NOTICE]);
    expect(started).toEqual(['first', compact('write the migration')]);
  });

  it('puts the task ahead of whatever was sent while the conversation was compacted', async () => {
    let openGate!: () => void;
    fx.sendGate = new Promise<void>((resolve) => { openGate = resolve; });
    send('/refocus write the migration');
    await advance(10);
    send('sent while the notice went up');
    await advance();
    openGate();
    await advance();
    send('sent during the compact');
    await advance();
    expect(started).toEqual([compact('write the migration')]);

    turns.get(compact('write the migration'))!.release();
    await advance();
    expect(started).toEqual([compact('write the migration'), 'write the migration']);

    await drain();
    expect(started.slice(2)).toEqual(['sent while the notice went up', 'sent during the compact']);
  });

  it('hands Claude the task before what was sent after it, also when Claude is still on a turn of its own', async () => {
    send('/refocus write the migration');
    await advance();
    send('and then this');
    await advance();
    // A background task reports back right behind the compact, so the task has to wait.
    fx.pty.isSessionGenerating = () => true;
    turns.get(compact('write the migration'))!.release();
    await advance();
    expect(started).toEqual([compact('write the migration')]);

    const answer = midTurnHookAnswer(String(CHAT), SENDER, { tool_name: 'Bash' });
    expect(answer?.hookSpecificOutput.additionalContext).toBe(midTurnNote(['write the migration', 'and then this']));
  });

  it('sends nothing after it was taken back', async () => {
    send('first');
    await advance();
    const id = send('/refocus write the migration');
    await advance();

    await tapTakeBack(id);
    turns.get('first')!.release();
    await drain();

    expect(started).toEqual(['first']);
  });

  it('sends no task after /cancel stopped the compact', async () => {
    send('/refocus write the migration');
    await advance();
    expect(started).toEqual([compact('write the migration')]);

    send('/cancel');
    await advance();
    expect(turns.get(compact('write the migration'))!.cancelled).toBe(true);
    await drain();
    expect(started).toEqual([compact('write the migration')]);
  });

  describe('waiting behind a turn', () => {
    /** A turn running, and /refocus behind it, whose ack is 5000. */
    async function queuedBehindFirst(): Promise<number> {
      send('first');
      await advance();
      const id = send('/refocus write the migration');
      await advance();
      expect(acksFor(id)).toHaveLength(1);
      return id;
    }

    /** queuedBehindFirst, with the /refocus set aside and the question up. */
    async function setAsideAndAsked(): Promise<number> {
      const id = await queuedBehindFirst();
      await tapButton(`queued:park:${id}`, { ackId: 5000 });
      turns.get('first')!.release();
      await advance();
      expect(remindersFor(id)).toHaveLength(1);
      expect(started).toEqual(['first']);
      return id;
    }

    async function compactThenTask(): Promise<void> {
      expect(started).toEqual(['first', compact('write the migration')]);
      turns.get(compact('write the migration'))!.release();
      await advance();
      expect(started).toEqual(['first', compact('write the migration'), 'write the migration']);
    }

    it('goes in place of the turn after an Interrupt & send, with the task behind it', async () => {
      const id = await queuedBehindFirst();

      await tapButton(`queued:steer:${id}`, { ackId: 5000 });
      await advance();

      expect(turns.get('first')!.cancelled).toBe(true);
      await compactThenTask();
    });

    it('compacts and sends the task on a Send, when it was set aside', async () => {
      const id = await setAsideAndAsked();

      await tapButton(`queued:send:${id}`);
      await advance();

      await compactThenTask();
    });

    it('goes in place of the turn from being set aside, too', async () => {
      const id = await queuedBehindFirst();
      await tapButton(`queued:park:${id}`, { ackId: 5000 });
      await advance();

      await tapButton(`queued:steer:${id}`, { ackId: 5000 });
      await advance();

      expect(turns.get('first')!.cancelled).toBe(true);
      await compactThenTask();
    });

    it('stays set aside across a restart', async () => {
      const id = await setAsideAndAsked();
      forgetParkedMessages();
      initParkedMessages(bot);

      await tapButton(`queued:send:${id}`);
      await advance();

      await compactThenTask();
    });

    it('sends nothing when it was set aside and then dropped', async () => {
      const id = await setAsideAndAsked();

      await tapButton(`queued:drop:${id}`);
      await drain();

      expect(started).toEqual(['first']);
    });

    it('sends no task when it was set aside, sent, and its compact cancelled', async () => {
      const id = await setAsideAndAsked();
      await tapButton(`queued:send:${id}`);
      await advance();

      send('/cancel');
      await advance();
      expect(turns.get(compact('write the migration'))!.cancelled).toBe(true);
      await drain();

      expect(started).toEqual(['first', compact('write the migration')]);
    });
  });

  it('keeps the formatting of the task', async () => {
    const entities: { type: string; offset: number; length: number }[] = [];
    bot.on('message:text', () => {});
    const original = bot.handleUpdate.bind(bot);
    vi.spyOn(bot, 'handleUpdate').mockImplementation(async (update, ...rest) => {
      const message = (update as { message?: { text?: string; entities?: typeof entities } }).message;
      if (message?.text === 'use the new table') entities.push(...(message.entities ?? []));
      return original(update, ...rest);
    });
    pending.push(bot.handleUpdate({
      update_id: nextUpdateId++,
      message: {
        message_id: nextMessageId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT, type: 'private', first_name: 'u' },
        from: { id: SENDER, is_bot: false, first_name: 'u' },
        text: '/refocus use the new table',
        entities: [
          { type: 'bot_command', offset: 0, length: '/refocus'.length },
          { type: 'code', offset: '/refocus use the '.length, length: 'new'.length },
        ],
      },
    } as never));
    await drain();

    expect(entities).toEqual([{ type: 'code', offset: 'use the '.length, length: 'new'.length }]);
  });

  it('says how to use it when there is no task, and sends nothing', async () => {
    send('/refocus');
    await advance();

    expect(started).toEqual([]);
    expect(textsSent()).toEqual([expect.stringContaining('/refocus <task>')]);
  });
});

describe('/later', () => {
  const notices = (messageId: number) => acksFor(messageId).filter((c) => String(c.payload.text).startsWith('🔔 Set aside'));

  it('sets an idea aside during a turn without it reaching Claude, and asks once the turn is over', async () => {
    send('first');
    await advance();
    const id = send('/later fix the typo too');
    await advance();

    expect(started).toEqual(['first']);
    expect(notices(id)[0]?.payload).toMatchObject({
      text: "🔔 Set aside. I'll ask when Claude is done.",
      reply_parameters: { message_id: id, allow_sending_without_reply: true },
      reply_markup: {
        inline_keyboard: [
          [{ text: '🗑 Take back', callback_data: `queued:${id}` }],
          [{ text: '⚡ Interrupt & send', callback_data: `queued:steer:${id}` }],
        ],
      },
      disable_notification: true,
    });
    // No ack: it isn't in line, and the notice says what's happening to it.
    expect(acksFor(id)).toHaveLength(1);
    expect(remindersFor(id)).toEqual([]);

    turns.get('first')!.release();
    await advance();
    expect(remindersFor(id)).toHaveLength(1);
    expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toEqual([5000]);

    await tapButton(`queued:send:${id}`);
    await advance();
    expect(started).toEqual(['first', 'fix the typo too']);
  });

  it('is the way in while nothing is running, and waits for the next turn to come and go', async () => {
    const id = send('/later and rename the flag');
    await advance();
    expect(notices(id)[0]?.payload.text).toBe("🔔 Set aside. I'll ask after Claude's next turn.");

    await advance(5_000);
    expect(remindersFor(id)).toEqual([]);
    expect(started).toEqual([]);

    send('first');
    await advance();
    expect(remindersFor(id)).toEqual([]);

    turns.get('first')!.release();
    await advance();
    expect(remindersFor(id)).toHaveLength(1);
    expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toEqual([5000]);
  });

  it("isn't woken by a bot command, which isn't a turn", async () => {
    const id = send('/later and rename the flag');
    await advance();
    send('/clear');
    await advance();
    await advance();

    expect(commandsRun).toEqual(['/clear']);
    expect(remindersFor(id)).toEqual([]);
  });

  it('lists what is set aside in the chat, or says there is nothing', async () => {
    send('/later');
    await advance();
    expect(textsSent().at(-1)).toContain('Nothing is set aside in this chat.');

    send('/later and rename the flag');
    await advance();
    send('/later');
    await advance();
    expect(textsSent().at(-1)).toContain("1. and rename the flag · after Claude's next turn");

    // The turn it was waiting for, which also puts two more behind it.
    send('first');
    await advance();
    const second = send('second');
    await advance();
    await tapButton(`queued:park:${second}`, { ackId: 5002 });
    send('/later   spaced out\nwith a second line');
    await advance();

    send('/later');
    await advance();
    expect(textsSent().at(-1)).toBe([
      '🔔 Set aside in this chat:',
      '1. and rename the flag · when Claude is done',
      '2. second · when Claude is done',
      '3. spaced out · when Claude is done',
      '',
      'Each gets a question below the reply, with Send and Drop. Edit a message to change what goes out.',
    ].join('\n'));

    turns.get('first')!.release();
    await advance();
    send('/later');
    await advance();
    expect(textsSent().at(-1)).toContain('1. and rename the flag · asked, see below the reply');
  });

  it('sends an edit, with the command taken off again', async () => {
    send('first');
    await advance();
    const id = send('/later fix the typo');
    await advance();

    await edit(id, '/later fix the typo in the README');
    turns.get('first')!.release();
    await advance();
    await tapButton(`queued:send:${id}`);
    await advance();

    expect(started).toEqual(['first', 'fix the typo in the README']);
  });

  it('can be taken back from its notice, and then nothing asks about it', async () => {
    const id = send('/later and rename the flag');
    await advance();

    await tapTakeBack(id, { ackId: 5000 });
    expect(answers()).toEqual(['Taken back.']);
    expect(edits().at(-1)).toBe('🗑 Taken back before it reached Claude.');

    send('first');
    await advance();
    turns.get('first')!.release();
    await advance();
    expect(remindersFor(id)).toEqual([]);
    expect(started).toEqual(['first']);
  });

  it('is still waiting for a turn after a restart', async () => {
    const id = send('/later and rename the flag');
    await advance();

    forgetParkedMessages();
    initParkedMessages(bot);
    armReminders();
    await advance(3_000);
    expect(remindersFor(id)).toEqual([]);

    send('first');
    await advance();
    turns.get('first')!.release();
    await advance();
    expect(remindersFor(id)).toHaveLength(1);

    await tapButton(`queued:send:${id}`);
    await advance();
    expect(started).toEqual(['first', 'and rename the flag']);
  });

  describe('sent before the question', () => {
    it('goes in place of the running turn with Interrupt & send, and nothing asks about it after', async () => {
      send('first');
      await advance();
      const id = send('/later fix the typo too');
      await advance();

      await tapButton(`queued:steer:${id}`, { ackId: 5000 });
      await advance();

      expect(turns.get('first')!.cancelled).toBe(true);
      expect(started).toEqual(['first', 'fix the typo too']);
      expect(answers()).toEqual(['Stopping the turn.']);
      expect(callsTo('editMessageText').at(-1)?.payload).toMatchObject({
        message_id: 5000,
        text: '⚡ Sent in place of the turn.',
        reply_markup: { inline_keyboard: [] },
      });

      turns.get('fix the typo too')!.release();
      await advance();
      expect(remindersFor(id)).toEqual([]);
    });

    it('drops what was waiting behind the turn, as /cancel would, but nothing else set aside', async () => {
      send('first');
      await advance();
      const waiting = send('second');
      await advance();
      const other = send('/later and rename the flag');
      const id = send('/later fix the typo too');
      await advance();

      await tapButton(`queued:steer:${id}`, { ackId: 5002 });
      await advance();

      expect(started).toEqual(['first', 'fix the typo too']);
      expect(edits()).toContain('🛑 Cancelled before it reached Claude.');
      expect(acksFor(waiting)).toHaveLength(1);
      turns.get('fix the typo too')!.release();
      await advance();
      expect(remindersFor(other)).toHaveLength(1);
    });

    it('says why it waits while the turn winds down, and can still be taken back then', async () => {
      // A stop that leaves the turn running, for now.
      holdOnAbort = true;
      send('first');
      await advance();
      const id = send('/later fix the typo too');
      await advance();

      await tapButton(`queued:steer:${id}`, { ackId: 5000 });
      await advance();
      expect(acksFor(id).at(-1)?.payload).toMatchObject({
        text: '⚡ Stopping the turn, then sending this.',
        reply_markup: { inline_keyboard: [[{ text: '🗑 Take back', callback_data: `queued:${id}` }]] },
      });

      await tapTakeBack(id, { ackId: 5001 });
      turns.get('first')!.release();
      await advance();
      expect(started).toEqual(['first']);
    });

    it('takes back the place in line it was set aside from', async () => {
      send('first');
      await advance();
      const second = send('second');
      await advance();
      await tapButton(`queued:park:${second}`, { ackId: 5000 });

      await tapButton(`queued:steer:${second}`, { ackId: 5000 });
      await advance();

      expect(turns.get('first')!.cancelled).toBe(true);
      expect(started).toEqual(['first', 'second']);
      expect(answers()).toEqual(['Set aside.', 'Stopping the turn.']);
      expect(edits().at(-1)).toBe('⚡ Stopping the turn, then sending this.');
      // Its notice was its ack, which comes down once it has gone out.
      expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toEqual([5000]);
      turns.get('second')!.release();
      await advance();
      expect(remindersFor(second)).toEqual([]);
    });

    it('still goes in place of the turn after a restart', async () => {
      send('first');
      await advance();
      const id = send('/later fix the typo too');
      await advance();

      forgetParkedMessages();
      initParkedMessages(bot);
      armReminders();
      await tapButton(`queued:steer:${id}`, { ackId: 5000 });
      await advance();

      expect(turns.get('first')!.cancelled).toBe(true);
      expect(started).toEqual(['first', 'fix the typo too']);
    });

    it('is refused to someone else in the chat, and the turn keeps going', async () => {
      send('first');
      await advance();
      const id = send('/later fix the typo too');
      await advance();

      await tapButton(`queued:steer:${id}`, { from: STRANGER, ackId: 5000 });
      await advance();

      expect(answers()).toEqual(['Only the person who sent this, or an admin, can do that.']);
      expect(turns.get('first')!.cancelled).toBe(false);
      turns.get('first')!.release();
      await advance();
      expect(remindersFor(id)).toHaveLength(1);
      expect(started).toEqual(['first']);
    });

    it('goes at once with Send now, offered while nothing is running', async () => {
      const id = send('/later and rename the flag');
      await advance();
      expect(notices(id)[0]?.payload.reply_markup).toEqual({
        inline_keyboard: [[
          { text: '🗑 Take back', callback_data: `queued:${id}` },
          { text: '📤 Send now', callback_data: `queued:send:${id}` },
        ]],
      });

      await tapButton(`queued:send:${id}`, { ackId: 5000 });
      await advance();

      expect(started).toEqual(['and rename the flag']);
      expect(edits().at(-1)).toBe('📤 Sent.');
      turns.get('and rename the flag')!.release();
      await advance();
      expect(remindersFor(id)).toEqual([]);
    });

    it('offers Interrupt & send instead, once the turn it waits for has started', async () => {
      const id = send('/later and rename the flag');
      await advance();
      send('first');
      await advance();

      expect(callsTo('editMessageText').at(-1)?.payload).toMatchObject({
        message_id: 5000,
        text: "🔔 Set aside. I'll ask when Claude is done.",
        reply_markup: {
          inline_keyboard: [
            [{ text: '🗑 Take back', callback_data: `queued:${id}` }],
            [{ text: '⚡ Interrupt & send', callback_data: `queued:steer:${id}` }],
          ],
        },
      });

      await tapButton(`queued:steer:${id}`, { ackId: 5000 });
      await advance();
      expect(turns.get('first')!.cancelled).toBe(true);
      expect(started).toEqual(['first', 'and rename the flag']);
    });

    it("offers Interrupt & send even when the turn started while the notice was on its way", async () => {
      let open: () => void = () => {};
      fx.sendGate = new Promise<void>((resolve) => { open = resolve; });
      const id = send('/later and rename the flag');
      await advance();
      send('first');
      await advance();
      fx.sendGate = null;
      open();
      await advance();

      expect(callsTo('editMessageText').at(-1)?.payload).toMatchObject({
        message_id: 5000,
        text: "🔔 Set aside. I'll ask when Claude is done.",
        reply_markup: { inline_keyboard: [[{ text: '🗑 Take back', callback_data: `queued:${id}` }], [{ text: '⚡ Interrupt & send', callback_data: `queued:steer:${id}` }]] },
      });
    });
  });
});

describe('asking a waiting message some other way', () => {
  let branchFor: string[];
  /** What the branch resolves to. Replace with a pending promise to hold it open. */
  let branchResult: Promise<{ threadId: number; name: string; link?: string } | { error: string }>;

  beforeEach(() => {
    branchFor = [];
    branchResult = Promise.resolve({ threadId: 77, name: '🌱 topic', link: 'https://t.me/probe_bot/77' });
    setBranchOpener((_ctx, _key, message) => { branchFor.push(message.text ?? ''); return branchResult; });
    (bot.botInfo as { has_topics_enabled?: boolean }).has_topics_enabled = true;
  });

  /** A turn running, and `text` waiting behind it with its ack up as message 5000. */
  async function waiting(text = 'second'): Promise<number> {
    send('first');
    await advance();
    const id = send(text);
    await advance();
    return id;
  }

  it('offers /btw and a branch on a row of their own', async () => {
    const id = await waiting();

    expect(acksFor(id)[0]?.payload.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: '🗑 Take back', callback_data: `queued:${id}` },
          { text: '🔔 Ask me after', callback_data: `queued:park:${id}` },
        ],
        [
          { text: '💬 Ask as /btw', callback_data: `queued:btw:${id}` },
          { text: '🌱 Ask in a branch', callback_data: `queued:branch:${id}` },
        ],
        [{ text: '⚡ Interrupt & send', callback_data: `queued:steer:${id}` }],
      ],
    });
  });

  it("offers no branch where threads are off, since that's where a branch goes", async () => {
    (bot.botInfo as { has_topics_enabled?: boolean }).has_topics_enabled = false;
    const id = await waiting();

    expect((acksFor(id)[0]?.payload.reply_markup as { inline_keyboard: unknown[][] }).inline_keyboard[1]).toEqual([
      { text: '💬 Ask as /btw', callback_data: `queued:btw:${id}` },
    ]);
  });

  it('offers neither on a slash command, which means something only where it was typed', async () => {
    const id = await waiting('/compact');

    expect((acksFor(id)[0]?.payload.reply_markup as { inline_keyboard: unknown[][] }).inline_keyboard).toEqual([
      [
        { text: '🗑 Take back', callback_data: `queued:${id}` },
        { text: '🔔 Ask me after', callback_data: `queued:park:${id}` },
      ],
      [{ text: '⚡ Interrupt & send', callback_data: `queued:steer:${id}` }],
    ]);
  });

  it('asks it as /btw at once, and it never reaches Claude', async () => {
    const id = await waiting();
    await tapButton(`queued:btw:${id}`, { ackId: 5000 });

    expect(btwAsked).toEqual(['second']);
    expect(answers()).toEqual(['Asking on the side.']);
    expect(edits().at(-1)).toBe('💬 Asked as /btw instead. The answer is below.');

    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first']);
    expect(turns.get('first')!.cancelled).toBe(false);
  });

  it('sends it into the branch, and not into the conversation it was waiting in', async () => {
    const id = await waiting();
    await tapButton(`queued:branch:${id}`, { ackId: 5000 });
    await advance();

    expect(branchFor).toEqual(['second']);
    expect(arrivedIn).toEqual([{ text: 'first', thread: undefined }, { text: 'second', thread: 77 }]);
    expect(callsTo('editMessageText').at(-1)?.payload).toMatchObject({
      message_id: 5000,
      text: '🌱 Asked in a branch instead: 🌱 topic',
      reply_markup: { inline_keyboard: [[{ text: 'Open 🌱 topic', url: 'https://t.me/probe_bot/77' }]] },
    });

    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first']);
    expect(arrivedIn.filter((a) => a.thread === undefined).map((a) => a.text)).toEqual(['first']);
  });

  it("doesn't slip through to the running conversation while the branch is opening", async () => {
    let finish!: (v: { threadId: number; name: string }) => void;
    branchResult = new Promise((resolve) => { finish = resolve; });
    const id = await waiting();
    const tap = tapButton(`queued:branch:${id}`, { ackId: 5000 });
    await advance();

    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first']);

    finish({ threadId: 77, name: '🌱 topic' });
    await tap;
    await advance();
    expect(started).toEqual(['first']);
    expect(arrivedIn.at(-1)).toEqual({ text: 'second', thread: 77 });
  });

  it('goes back in line when the branch fails, and says why', async () => {
    branchResult = Promise.resolve({ error: 'Could not open a new thread.' });
    const id = await waiting();
    await tapButton(`queued:branch:${id}`, { ackId: 5000 });

    expect(callsTo('editMessageText').at(-1)?.payload).toMatchObject({
      text: '⏳ Queued behind the running turn. Claude reads it at its next step, if the turn has one.\n🌱 Could not open a new thread.',
    });
    expect((callsTo('editMessageText').at(-1)?.payload.reply_markup as { inline_keyboard: unknown[][] }).inline_keyboard)
      .toHaveLength(3);

    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first', 'second']);
  });

  it('answers a second tap while the branch is opening without opening another', async () => {
    let finish!: (v: { threadId: number; name: string }) => void;
    branchResult = new Promise((resolve) => { finish = resolve; });
    const id = await waiting();
    const tap = tapButton(`queued:branch:${id}`, { ackId: 5000 });
    await advance();
    await tapButton(`queued:branch:${id}`, { ackId: 5000 });
    await tapButton(`queued:btw:${id}`, { ackId: 5000 });

    expect(branchFor).toEqual(['second']);
    expect(btwAsked).toEqual([]);
    expect(answers().slice(1)).toEqual(['Already opening a branch.', 'Already opening a branch.']);
    finish({ threadId: 77, name: '🌱 topic' });
    await tap;
  });

  it('is refused to someone else in the chat', async () => {
    const id = await waiting();
    await tapButton(`queued:btw:${id}`, { from: STRANGER, ackId: 5000 });
    await tapButton(`queued:branch:${id}`, { from: STRANGER, ackId: 5000 });

    expect(btwAsked).toEqual([]);
    expect(branchFor).toEqual([]);
    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first', 'second']);
  });
});

describe("a message Claude can read at its next step", () => {
  /** What the PostToolUse hook is answered with for this chat's turn. */
  const hook = (body: Record<string, unknown> = {}, startedBy: number | undefined = SENDER) =>
    midTurnHookAnswer(String(CHAT), startedBy, { tool_name: 'Bash', ...body });
  const handedOver = (answer: ReturnType<typeof hook>) => answer?.hookSpecificOutput.additionalContext;

  it('is handed over when a tool finishes, and never starts a turn of its own', async () => {
    send('first');
    await advance();
    const id = send('wrong branch, use main');
    await advance();

    const answer = hook();
    expect(handedOver(answer)).toBe(midTurnNote(['wrong branch, use main']));
    expect(handedOver(answer)).toContain('The user sent a new message while you were working:\n\nwrong branch, use main');
    // The wrapper prints an answer by how it opens (pty-spawn-config.ts).
    expect(JSON.stringify(answer).startsWith(HOOK_ANSWER_PREFIX)).toBe(true);
    await advance();
    // Its ack says so and keeps no buttons.
    expect(edits()).toContain('📨 Passed to Claude, in the turn that was running.');
    expect(callsTo('editMessageText').at(-1)?.payload.reply_markup).toEqual({ inline_keyboard: [] });

    // Handed over once.
    expect(hook()).toBeNull();

    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first']);
    // And the note stays, where a message let through has its ack taken down.
    expect(callsTo('deleteMessage')).toEqual([]);
    expect(acksFor(id)).toHaveLength(1);
  });

  it('goes as the next prompt when the turn calls no further tool', async () => {
    send('first');
    await advance();
    send('second');
    await advance();

    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first', 'second']);
  });

  it('posts the note straight away for a message handed over before its ack was due', async () => {
    send('first');
    await advance();
    const id = send('second');
    await vi.advanceTimersByTimeAsync(50);

    expect(handedOver(hook())).toContain('second');
    await advance();
    expect(acksFor(id).map((c) => c.payload.text)).toEqual(['📨 Passed to Claude, in the turn that was running.']);
    expect(acksFor(id)[0].payload.reply_markup).toEqual({ inline_keyboard: [] });
  });

  it('hands over several in the order they came', async () => {
    send('first');
    await advance();
    send('one');
    send('two');
    await advance();

    expect(handedOver(hook())).toBe(midTurnNote(['one', 'two']));
    expect(midTurnNote(['one', 'two'])).toContain('The user sent new messages while you were working:\n\none\n\ntwo');
  });

  it('waits for the end of the turn when Claude would only be shown the start of it', async () => {
    send('first');
    await advance();
    const long = 'a line of a long paste\n'.repeat(450);
    const id = send(long);
    send('and what do you make of it?');
    await advance();

    expect(acksFor(id).map((c) => c.payload.text)).toEqual(['⏳ Queued behind the running turn.']);
    expect(hook()).toBeNull();
    turns.get('first')!.release();
    await advance();
    expect(started).toEqual(['first', long]);
  });

  it('goes with the next tool when it does not fit with the one ahead of it', async () => {
    send('first');
    await advance();
    const [one, two] = ['a'.repeat(4_000), 'b'.repeat(7_000)];
    send(one);
    send(two);
    await advance();

    expect(handedOver(hook())).toBe(midTurnNote([one]));
    expect(handedOver(hook())).toBe(midTurnNote([two]));
    expect(hook()).toBeNull();
  });

  it('is not handed to a subagent, whose tool calls are not the conversation', async () => {
    send('first');
    await advance();
    send('second');
    await advance();

    expect(hook({ agent_id: 'afd8fdc1cbbbbf94c', agent_type: 'general-purpose' })).toBeNull();
    expect(handedOver(hook())).toContain('second');
  });

  it('leaves a taken-back message and one set aside where they are', async () => {
    send('first');
    await advance();
    const taken = send('taken back');
    const aside = send('set aside');
    await advance();
    await tapTakeBack(taken);
    await tapButton(`queued:park:${aside}`);

    expect(hook()).toBeNull();
  });

  it('does not jump the line: a command ahead of it keeps it waiting', async () => {
    send('first');
    await advance();
    send('/clear');
    send('now do the other thing');
    await advance();

    expect(hook()).toBeNull();
  });

  it('leaves a slash command typed at Claude, and a ! line, for the end of the turn', async () => {
    send('first');
    await advance();
    send('/compact');
    await advance();
    expect(hook()).toBeNull();
  });

  it('refuses a tap on a message Claude already has', async () => {
    send('first');
    await advance();
    const id = send('second');
    await advance();
    hook();

    await tapTakeBack(id);
    await tapButton(`queued:park:${id}`);
    await tapButton(`queued:steer:${id}`);
    expect(answers()).toEqual(['Claude already has it.', 'Claude already has it.', 'Claude already has it.']);
    // And /cancel leaves it be: stopping the turn doesn't take it back.
    send('/cancel');
    await advance();
    expect(edits()).not.toContain('🛑 Cancelled before it reached Claude.');
  });

  it("on a bot with guests, adds only the starter's messages and an admin's to a turn", async () => {
    vi.spyOn(roster, 'hasGuestUsers').mockReturnValue(true);
    vi.spyOn(roster, 'isAdmin').mockImplementation((id) => id === SENDER);
    send('first', { from: STRANGER });
    await advance();
    send('from another guest', { from: 77 });
    await advance();
    // The turn is the stranger's: another guest's message waits for its end.
    expect(hook({}, STRANGER)).toBeNull();

    turns.get('first')!.release();
    await advance();
    send('from the admin', { from: SENDER });
    await advance();
    expect(handedOver(hook({}, 77))).toContain('from the admin');
  });

  describe("going by Claude's log for whether it got there", () => {
    const PASSED_ON = '📨 Passed to Claude, in the turn that was running.';
    let log: ReturnType<typeof claudeLog>;
    beforeEach(() => { log = claudeLog(); });
    afterEach(() => log.remove());

    /** 'second' waits behind the turn, and tool t1 has just finished with it as the hook's answer. */
    async function handOver(): Promise<{ id: number; note: string }> {
      send('first');
      await advance();
      const id = send('second');
      await advance();
      log.calls('t1');
      const note = handedOver(hook(log.hookBody('t1')))!;
      expect(note).toContain('second');
      return { id, note };
    }

    it('says so only once it is there', async () => {
      const { note } = await handOver();
      await advance();
      expect(edits()).not.toContain(PASSED_ON);

      log.ends('t1', note);
      await advance();
      expect(edits()).toEqual([PASSED_ON]);
      turns.get('first')!.release();
      await advance();
      expect(started).toEqual(['first']);
    });

    it('goes as the next prompt when it did not, and is offered to no other tool', async () => {
      const { id } = await handOver();
      log.ends('t1');
      log.says('Next file.');
      log.calls('t2');
      expect(hook(log.hookBody('t2'))).toBeNull();
      await advance();
      expect(edits()).toEqual([]);

      turns.get('first')!.release();
      await advance();
      expect(started).toEqual(['first', 'second']);
      expect(acksFor(id)).toHaveLength(1);
      expect(callsTo('deleteMessage')).toHaveLength(1);
    });

    it('is not handed to a tool Claude has already gone on from, but to the next', async () => {
      send('first');
      await advance();
      send('second');
      await advance();
      log.calls('t1');
      log.ends('t1');
      // The hook of a tool that ended while the bot was away, and gave up on it.
      expect(hook(log.hookBody('t1'))).toBeNull();

      log.calls('t2');
      expect(handedOver(hook(log.hookBody('t2')))).toContain('second');
    });

    it('keeps what comes after it behind it until that is known', async () => {
      const { note } = await handOver();
      send('third');
      await advance();
      log.calls('t2', 'msg_t1');
      expect(hook(log.hookBody('t2'))).toBeNull();

      log.ends('t1', note);
      expect(handedOver(hook(log.hookBody('t2')))).toBe(midTurnNote(['third']));
    });

    it('is left alone by a /cancel right after it got there', async () => {
      const { note } = await handOver();
      log.ends('t1', note);
      send('/cancel');
      await advance();
      expect(edits()).toEqual([PASSED_ON]);
    });

    it("can't be taken back while it may be getting there, and can once it didn't", async () => {
      const { id } = await handOver();
      await tapTakeBack(id);
      expect(answers()).toEqual(['Claude already has it.']);

      log.ends('t1');
      log.says('Next file.');
      await tapTakeBack(id);
      expect(answers().at(-1)).toBe('Taken back.');
      turns.get('first')!.release();
      await advance();
      expect(started).toEqual(['first']);
    });
  });
});
