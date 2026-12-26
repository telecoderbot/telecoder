/**
 * What the bot was still waiting to deal with when it went down, and what the
 * next one makes of it. See helpers/whole-bot.ts for what a restart is here.
 */

import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { Context } from 'grammy';
import { claudeLog } from '../helpers/claude-log.js';
import {
  CHAT,
  FORWARDED,
  GROUP,
  HOME,
  HOUR,
  INBOX,
  WAIT,
  answer,
  callsTo,
  deliver,
  edit,
  fx,
  later,
  now,
  onDisk,
  pause,
  promptsAre,
  repliesTo,
  restart,
  send,
  shownIn,
  start,
  tap,
  textsSent,
  updateFor,
  useWholeBot,
  waitingBehindATurn,
  waitingNotice,
} from '../helpers/whole-bot.js';

const LEFT_OVER = '🔔 I was gone for a while, and this was waiting for Claude.';
const CUT_OFF = '⚠️ I was interrupted while running a task. The last action may not have completed.';
/** For what a bot waits for until it goes down. In here its timers go on after that. */
const NOT_BEFORE_THE_END = HOUR;

useWholeBot();

describe('a message waiting behind a turn when the bot goes down', () => {
  it('goes to Claude once the bot is back, and the notice over it comes down', async () => {
    const [second] = await waitingBehindATurn('second');
    const notice = await waitingNotice(second!);

    await restart();
    await answer('first');

    await promptsAre('second');
    await vi.waitFor(() => expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toContain(notice), WAIT);
    // It isn't told a second time that it's waiting.
    expect(repliesTo(second!).filter((c) => String(c.payload.text).startsWith('⏳'))).toEqual([]);
  });

  it('keeps its place in line, and new messages go behind it', async () => {
    await waitingBehindATurn('second', 'third');

    await restart();
    send('new');
    await answer('first');

    await promptsAre('second');
    await answer('second');
    await promptsAre('second', 'third');
    await answer('third');
    await promptsAre('second', 'third', 'new');
  });

  it('is not sent again by the restart after that', async () => {
    await waitingBehindATurn('second');
    await restart();
    await answer('first');
    await promptsAre('second');

    await restart();
    await pause(700);

    expect(fx.prompts).toEqual([]);
  });

  it('goes as it was edited', async () => {
    const [second] = await waitingBehindATurn('second');
    await edit(second!, 'second, fixed');

    await restart();
    await answer('first');

    await promptsAre('second, fixed');
  });

  it.each([
    ['taken back', (id: number) => tap(`queued:${id}`)],
    ['set aside', (id: number) => tap(`queued:park:${id}`)],
  ])('stays %s', async (_what, settleIt) => {
    const [second] = await waitingBehindATurn('second');
    await settleIt(second!);

    await restart();
    await answer('first');
    await pause(700);

    expect(fx.prompts).toEqual([]);
  });

  describe('that was just handed to Claude with the result of a tool', () => {
    let log: ReturnType<typeof claudeLog>;
    beforeEach(() => { log = claudeLog(); });
    afterEach(() => log.remove());

    /** The bot goes down right after it, and `then` is what claude does before the next one is up. */
    async function handedOver(then: (note: string) => void, options?: Parameters<typeof restart>[0]): Promise<{ id: number; notice: number }> {
      const [id] = await waitingBehindATurn('second');
      const notice = await waitingNotice(id!);
      const { midTurnHookAnswer } = await import('../../src/claude/mid-turn-messages.js');
      log.calls('t1');
      const answered = midTurnHookAnswer(String(CHAT), CHAT, log.hookBody('t1'));
      expect(onDisk()).toEqual(['first', 'second']);
      then(answered!.hookSpecificOutput.additionalContext);
      await restart(options);
      return { id: id!, notice };
    }

    it('is not sent again when it got there, and its notice says so', async () => {
      const { notice } = await handedOver((note) => log.ends('t1', note));
      await vi.waitFor(() => expect(shownIn(notice)).toMatch(/^📨 Passed to Claude/), WAIT);
      await answer('first');
      await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
      expect(fx.prompts).toEqual([]);
    });

    it('is not asked about either, however long that was ago', async () => {
      const { notice } = await handedOver((note) => log.ends('t1', note), { goneFor: 2 * HOUR });
      await vi.waitFor(() => expect(shownIn(notice)).toMatch(/^📨 Passed to Claude/), WAIT);
      expect(textsSent().some((text) => text.startsWith(LEFT_OVER))).toBe(false);
    });

    it('goes after the turn when it did not', async () => {
      await handedOver(() => {
        log.ends('t1');
        log.says('Next file.');
      });
      await answer('first');
      await promptsAre('second');
    });
  });

  it('goes as it was edited while it was set aside, once it has its place back', async () => {
    fx.slowToStop = true;
    const [second] = await waitingBehindATurn('second');
    await tap(`queued:park:${second}`);
    await edit(second!, 'second, but better');
    void tap(`queued:steer:${second}`);
    await vi.waitFor(() => expect(onDisk()).toEqual(['first', 'second, but better']), WAIT);

    fx.slowToStop = false;
    await restart();

    await promptsAre('second, but better');
  });

  it('has its notice taken down by the next bot when its turn started just before', async () => {
    const [second] = await waitingBehindATurn('second');
    const notice = await waitingNotice(second!);
    fx.held = { method: 'deleteMessage', until: new Promise(() => {}) };
    await answer('first');
    await promptsAre('first', 'second');

    fx.held = undefined;
    await restart();

    await vi.waitFor(() => expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toEqual([notice]), WAIT);
    await answer('second');
  });

  it('goes in a branch when that was being opened for it, and not in the running conversation', async () => {
    fx.openBranch = () => new Promise(() => {});
    await start();
    const [second] = await waitingBehindATurn('second');
    const notice = await waitingNotice(second!);
    void tap(`queued:branch:${second}`, notice);
    await vi.waitFor(() => expect(callsTo('answerCallbackQuery')).toHaveLength(1), WAIT);

    const askedFor: (string | undefined)[] = [];
    fx.openBranch = async (_ctx, _key, message) => {
      askedFor.push(message.text);
      (await import('../../src/claude/session-manager.js')).sessionManager.createSession(`${CHAT}:77`, HOME);
      return { threadId: 77, threadKey: `${CHAT}:77`, name: '🌱 topic' };
    };
    await restart();

    // With the turn in the conversation it came from still going on.
    await promptsAre('second');
    expect(askedFor).toEqual(['second']);
    await vi.waitFor(() => expect(shownIn(notice)).toBe('🌱 Asked in a branch instead: 🌱 topic'), WAIT);
    await answer('second');
    await answer('first');
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
    expect(fx.prompts).toEqual(['second']);
  });

  it('gets past the group gate again, which took its mention out the first time', async () => {
    send('@probe_bot first', GROUP);
    await promptsAre('first');
    await waitingNotice(send('@probe_bot second', GROUP));

    await restart();
    await answer('first');

    await promptsAre('second');
  });

  it('goes in place of the turn that was being stopped for it, ahead of what was sent after it', async () => {
    send('first');
    await promptsAre('first');
    fx.slowToStop = true;
    send('/steer second');
    send('third');
    await vi.waitFor(() => expect(onDisk()).toEqual(['first', 'second', 'third']), WAIT);

    fx.slowToStop = false;
    await restart();

    await promptsAre('second');
    await answer('second');
    await promptsAre('second', 'third');
  });
});

describe('/refocus', () => {
  const COMPACT = /^\/compact .*The task: the task$/;
  const compacting = (n = 0) => vi.waitFor(() => {
    expect(fx.prompts[n]).toMatch(COMPACT);
    return fx.prompts[n]!;
  }, WAIT);

  it('compacts and then sends its task, whenever the bot goes down', async () => {
    send('first');
    await promptsAre('first');
    await waitingNotice(send('/refocus the task'));
    await restart();
    await answer('first');
    const compact = await compacting();

    await restart();
    await answer(compact);
    await promptsAre('the task');

    await restart();
    await answer('the task');
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
    expect(fx.prompts).toEqual([]);
  });

  it('keeps what is sent meanwhile behind its task', async () => {
    let landed!: () => void;
    fx.held = { text: /^🎯/, until: new Promise((resolve) => { landed = resolve; }) };
    send('/refocus the task');
    await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringMatching(/^🎯/)), WAIT);
    send('second');
    landed();
    const compact = await compacting();
    send('third');
    await vi.waitFor(() => expect(onDisk()).toEqual([compact, 'second', 'third']), WAIT);

    await restart();
    await answer(compact);

    await promptsAre('the task');
    await answer('the task');
    await promptsAre('the task', 'second');
    await answer('second');
    await promptsAre('the task', 'second', 'third');
  });

  it('sends no task when the compact was stopped', async () => {
    send('/refocus the task');
    await compacting();
    send('/cancel');
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
    await pause(700);

    expect(fx.prompts).toHaveLength(1);
  });
});

describe('a message sent while there was no bot', () => {
  const sentAgo = (ms: number) => ({ date: Math.floor((Date.now() - ms) / 1000) });

  it('goes to Claude when the bot is back', async () => {
    await restart();
    send('second', CHAT, sentAgo(5 * 60_000));

    await promptsAre('second');
  });

  it('goes behind the turn that was under way, and /steer stops that turn, not what comes after', async () => {
    send('first');
    await promptsAre('first');

    await restart();
    send('/steer second');
    send('third');

    await promptsAre('second');
    await answer('second');
    await promptsAre('second', 'third');
  });

  it('is asked about when that was hours ago', async () => {
    await restart();
    const old = send('second', CHAT, sentAgo(3 * HOUR));
    await vi.waitFor(() => expect(repliesTo(old).map((c) => c.payload.text)).toEqual([expect.stringContaining(LEFT_OVER)]), WAIT);
    expect(fx.prompts).toEqual([]);

    await tap(`queued:send:${old}`);
    await promptsAre('second');
  });

  it('goes as it was edited meanwhile', async () => {
    now.config.FORWARD_COMMENT_WAIT_MS = 200;
    const second = send('fix teh bug');
    await edit(second, 'fix the bug');

    await promptsAre('fix the bug');
  });
});

describe('a message that something was waiting for', () => {
  /** Ask a question that takes a typed answer, as Claude does, and give the id of a message sent after it. */
  async function askSomething(): Promise<number> {
    const { ask } = await import('../../src/claude/ask.js');
    const { memoryJournal } = await import('../../src/claude/journal.js');
    const post = async () => {
      const { message_id: messageId } = await now.bot.api.sendMessage(CHAT, 'Which one?');
      return { chatId: CHAT, messageId, text: 'Which one?' };
    };
    let asked!: () => void;
    const posted = new Promise<void>((resolve) => { asked = resolve; });
    void ask(now.bot.api, memoryJournal(), {
      sessionKey: String(CHAT), labels: ['This'], takesText: true, expiredNote: '', post, posted: async () => asked(),
    });
    await posted;
    await pause(0);
    return fx.nextId + 1_000;
  }

  /** Claude waits for the user to send a secret. */
  async function askForSecret(): Promise<void> {
    const { requestSecret } = await import('../../src/claude/secret-request.js');
    const ctx = { chat: { id: CHAT, type: 'private' }, api: now.bot.api } as unknown as Context;
    void requestSecret(ctx, String(CHAT), { name: 'API_KEY', purpose: '', command: 'true', source: 'paste' });
    await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringMatching(/^🔐/)), WAIT);
    await pause(20);
  }

  it('is dealt with once it has the answer, before Telegram has heard of it', async () => {
    const messageId = await askSomething();
    fx.held = { method: 'setMessageReaction', until: new Promise(() => {}) };
    send('the blue one', CHAT, { message_id: messageId });
    await vi.waitFor(() => expect(callsTo('setMessageReaction')).toHaveLength(1), WAIT);
    expect(onDisk()).toEqual([]);

    fx.held = undefined;
    await restart();
    await pause(700);
    expect(fx.prompts).toEqual([]);
  });

  it.each([
    ['/cancel', ['/cancel', 'second'], 'second'],
    ['/steer', ['/steer second'], 'second'],
  ])('is for Claude when that was called off with %s, however slow Telegram is', async (_how, texts, prompt) => {
    await askForSecret();
    fx.held = { method: 'editMessageText', until: new Promise(() => {}) };
    for (const text of texts) send(text, CHAT, later());

    await promptsAre(prompt);
    expect(callsTo('deleteMessage')).toEqual([]);
  });
});

describe('what the bot sends on while /collect is open', () => {
  it('goes to Claude, and not into the collection', async () => {
    const [second] = await waitingBehindATurn('second');
    await tap(`queued:park:${second}`);
    send('/collect');
    await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringMatching(/^📥/)), WAIT);
    await answer('first');

    await tap(`queued:send:${second}`);
    await promptsAre('first', 'second');
  });
});

describe('messages in two chats', () => {
  it('are both handled when Telegram numbered them alike', async () => {
    send('in private', CHAT, { message_id: 777 });
    send('@probe_bot in the group', GROUP, { message_id: 777 });

    await vi.waitFor(() => expect([...fx.prompts].sort()).toEqual(['in private', 'in the group']), WAIT);
  });
});

describe('a turn under way when the bot goes down', () => {
  /** The id of the message a turn follows Claude in, which says "🧠 Thinking..." or the like. */
  const liveMessage = () => vi.waitFor(() => {
    const live = callsTo('sendMessage').find((c) => /\.\.\.$/.test(String(c.payload.text)));
    expect(live?.sentId).toBeDefined();
    return live!.sentId!;
  }, WAIT);

  /** A turn on `text` that Claude has, and the id of its live message. */
  async function underWay(text = 'first'): Promise<number> {
    send(text);
    await promptsAre(text);
    return liveMessage();
  }

  it('goes on under the same message, which gets the answer', async () => {
    const live = await underWay();

    expect(await restart()).toEqual([]);
    await pause(200);
    expect(callsTo('sendMessage')).toEqual([]);

    await answer('first');
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
    expect(shownIn(live)).toBe('answer to first');
    // Only the line that closes a turn.
    expect(textsSent()).toEqual([expect.stringMatching(/^📁/)]);
    expect(fx.prompts).toEqual([]);
  });

  it('goes on through one restart after the other', async () => {
    const live = await underWay();
    for (let i = 0; i < 4; i++) {
      now.closing.beginClosing();
      await now.queue.leaveWaiting();
      await restart();
    }

    await answer('first');

    await vi.waitFor(() => expect(shownIn(live)).toBe('answer to first'), WAIT);
    expect(fx.prompts).toEqual([]);
  });

  it('gets its prompt to Claude after the restart when it had not before', async () => {
    fx.busy = new Promise(() => {});
    send('first');
    const live = await liveMessage();

    fx.busy = undefined;
    await restart();

    await promptsAre('first');
    await answer('first');
    await vi.waitFor(() => expect(shownIn(live)).toBe('answer to first'), WAIT);
  });

  it('is stopped by the next bot when /cancel came just before', async () => {
    fx.slowToStop = true;
    const live = await underWay();
    send('/cancel');
    await vi.waitFor(() => expect(textsSent().some((t) => t.includes('Cancelled'))).toBe(true), WAIT);

    fx.slowToStop = false;
    await restart();

    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
    expect(shownIn(live)).toBe('🛑 Cancelled');
  });

  describe('in a chat that is not in .env', () => {
    afterEach(() => vi.unstubAllEnvs());

    it('goes on for someone let in with /allow', async () => {
      vi.stubEnv('ALLOWED_USER_IDS', '2,3');
      await start();
      (await import('../../src/utils/user-roster.js')).admitUser({ id: CHAT }, 2);
      const live = await underWay();

      await restart();
      await answer('first');

      await vi.waitFor(() => expect(shownIn(live)).toBe('answer to first'), WAIT);
    });

    it('stops looking like one that runs when the chat was let out, and nothing more is said there', async () => {
      const live = await underWay();

      vi.stubEnv('ALLOWED_USER_IDS', '2,3');
      expect(await restart()).toEqual([]);

      expect(shownIn(live)).toBe('⚠️ Interrupted');
      expect(textsSent()).toEqual([]);
      expect(onDisk()).toEqual([]);
    });
  });

  it('is said to be cut off when its claude is gone, with the prompt, and what waited behind it goes', async () => {
    const live = await underWay();
    await waitingNotice(send('second'));

    fx.claudeGone = true;
    expect(await restart()).toEqual([String(CHAT)]);

    expect(textsSent().slice(0, 3)).toEqual([CUT_OFF, '📝 Last prompt:', 'first']);
    expect(shownIn(live)).toBe('⚠️ Interrupted');
    await promptsAre('second');
  });

  it('is given up on when one bot after the other crashes on it', async () => {
    const live = await underWay();
    for (let i = 0; i < 3; i++) await restart({ crashes: true });

    expect(await restart()).toEqual([String(CHAT)]);

    expect(textsSent()).toEqual([CUT_OFF, '📝 Last prompt:', 'first']);
    expect(shownIn(live)).toBe('⚠️ Interrupted');
    expect(onDisk()).toEqual([]);
    expect(fx.prompts).toEqual([]);
  });

  it('is asked about when the bot was gone for long and Claude never got the prompt', async () => {
    fx.busy = new Promise(() => {});
    const first = send('first');
    const live = await liveMessage();

    fx.busy = undefined;
    expect(await restart({ goneFor: 2 * HOUR })).toEqual([]);
    now.queue.armReminders();

    await vi.waitFor(() => expect(repliesTo(first).map((c) => String(c.payload.text)))
      .toEqual([expect.stringContaining(LEFT_OVER)]), WAIT);
    expect(shownIn(live)).toBe('⚠️ Interrupted');
    expect(fx.prompts).toEqual([]);
  });

  it('goes on when a schedule started it, and so does one waiting behind it', async () => {
    const live = await underWay();
    const { startTurn } = await import('../../src/bot/turns.js');
    const { buildSyntheticCtx } = await import('../../src/claude/synthetic-ctx.js');
    const ctx = buildSyntheticCtx({ api: now.bot.api, sessionKey: String(CHAT), syntheticText: 'check the build' });
    void startTurn(ctx, String(CHAT), { prompt: 'check the build', label: 'Scheduled', scheduled: true });
    await vi.waitFor(() => expect(onDisk()).toEqual(['first', 'check the build']), WAIT);

    await restart();
    await answer('first');
    await promptsAre('check the build');
    expect(shownIn(live)).toBe('answer to first');

    await restart();
    expect(onDisk()).toEqual(['check the build']);
    await answer('check the build');
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
    expect(callsTo('editMessageText').map((c) => c.payload.text)).toContain('answer to check the build');
    expect(fx.prompts).toEqual([]);
  });
});

describe('a bot that stops on request', () => {
  it("doesn't let what is waiting through when the turn in front of it ends", async () => {
    await waitingBehindATurn('second');

    now.closing.beginClosing();
    await now.queue.leaveWaiting();
    await answer('first');
    await pause(700);
    expect(fx.prompts).toEqual(['first']);

    // Nor does it post the answer any more. The next one does.
    expect(callsTo('editMessageText').filter((c) => String(c.payload.text).includes('answer to first'))).toEqual([]);
    await restart();
    await promptsAre('second');
    expect(callsTo('editMessageText').filter((c) => String(c.payload.text).includes('answer to first'))).toHaveLength(1);
  });

  it('knows the notice that was on its way, so the next bot can take it down', async () => {
    send('first');
    await promptsAre('first');
    let landed!: () => void;
    fx.held = { text: /^⏳/, until: new Promise((resolve) => { landed = resolve; }) };
    const second = send('second');
    await vi.waitFor(() => expect(repliesTo(second)).toHaveLength(1), WAIT);

    const left = now.queue.leaveWaiting();
    setTimeout(landed, 50);
    await left;
    const notice = repliesTo(second)[0]!.sentId;
    await restart();
    await answer('first');

    await promptsAre('second');
    await vi.waitFor(() => expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toContain(notice), WAIT);
  });
});

describe('messages still being gathered when the bot goes down', () => {
  it('are gathered by the next one', async () => {
    now.config.FORWARD_COMMENT_WAIT_MS = NOT_BEFORE_THE_END;
    fx.commentWaitMs = 200;
    send('which of these is right?');
    send('it is 4', CHAT, FORWARDED);
    send('it is 5', CHAT, FORWARDED);
    await vi.waitFor(() => expect(onDisk()).toEqual(['which of these is right?', 'it is 4', 'it is 5']), WAIT);

    await restart();

    await vi.waitFor(() => expect(fx.prompts).toHaveLength(1), WAIT);
    expect(fx.prompts[0]).toMatch(/^User sent 3 messages together, 2 of them forwarded\./);
    expect(onDisk()).toHaveLength(1);
  });

  it.each([
    ['a long paste', () => { send('x'.repeat(2_500)); send('the tail'); }],
    ['forwards', () => { send('one', CHAT, FORWARDED); send('the tail', CHAT, FORWARDED); }],
  ])('are all still there when the next one goes down too: %s', async (_what, sendThem) => {
    sendThem();
    await vi.waitFor(() => expect(onDisk()).toHaveLength(2), WAIT);
    await restart();
    await pause(100);
    await restart();

    await vi.waitFor(() => expect(fx.prompts).toHaveLength(1), WAIT);
    expect(fx.prompts[0]).toContain('the tail');
  });

  it('are asked about as one when that was long ago', async () => {
    const date = Math.floor((Date.now() - 2 * HOUR) / 1000);
    const lead = send('x'.repeat(2_500), CHAT, { date });
    send('the tail', CHAT, { date });
    await vi.waitFor(() => expect(onDisk()).toHaveLength(2), WAIT);

    await restart({ goneFor: 2 * HOUR });

    await vi.waitFor(() => expect(repliesTo(lead).map((c) => c.payload.text)).toEqual([expect.stringContaining(LEFT_OVER)]), WAIT);
    await pause(1_500);
    expect(textsSent().filter((text) => text.startsWith('🔔'))).toHaveLength(1);
    await tap(`queued:send:${lead}`);
    await promptsAre(`${'x'.repeat(2_500)}\nthe tail`);
  });

  it('go in the order they were sent, also with what was sent while there was no bot', async () => {
    now.config.FORWARD_COMMENT_WAIT_MS = NOT_BEFORE_THE_END;
    fx.commentWaitMs = 100;
    send('first');
    await vi.waitFor(() => expect(onDisk()).toEqual(['first']), WAIT);

    await restart();
    send('second');
    send('third');

    await promptsAre('first');
    await answer('first');
    await promptsAre('first', 'second');
    await answer('second');
    await promptsAre('first', 'second', 'third');
  });

  it('stay together when the one leading them is edited while they wait', async () => {
    now.config.FORWARD_COMMENT_WAIT_MS = 100;
    send('first');
    await promptsAre('first');
    const comment = send('these two');
    send('it is 4', CHAT, FORWARDED);
    await waitingNotice(comment);

    await edit(comment, 'is this right?');
    await answer('first');

    await vi.waitFor(() => expect(fx.prompts).toHaveLength(2), WAIT);
    expect(fx.prompts[1]).toContain('is this right?');
    expect(fx.prompts[1]).toContain('it is 4');
  });

  it('go as they were once in line, and are not gathered with each other', async () => {
    now.config.FORWARD_COMMENT_WAIT_MS = 100;
    fx.commentWaitMs = 100;
    send('first');
    await promptsAre('first');
    const comment = send('these two');
    send('it is 4', CHAT, FORWARDED);
    await waitingNotice(comment);
    const other = send('it is 5', CHAT, FORWARDED);
    await waitingNotice(other);
    expect(onDisk()).toHaveLength(3); // The turn's, and the two waiting.

    await restart();
    await answer('first');

    await vi.waitFor(() => expect(fx.prompts).toHaveLength(1), WAIT);
    expect(fx.prompts[0]).toMatch(/^User sent 2 messages together, 1 of them forwarded\./);
    await answer(fx.prompts[0]!);
    await vi.waitFor(() => expect(fx.prompts).toHaveLength(2), WAIT);
    expect(fx.prompts[1]).toContain('it is 5');
    expect(fx.prompts[1]).not.toContain('it is 4');
  });
});

describe('what is said in a group', () => {
  /** Whether any of these were written down, at any time up to now. */
  let written: (text: string) => boolean;
  beforeEach(() => {
    const seen: string[] = [];
    const watcher = fs.watch(path.join(HOME, '.telecoder'), () => {
      try { seen.push(fs.readFileSync(INBOX, 'utf-8')); } catch { /* being replaced */ }
    });
    onTestFinished(() => watcher.close());
    written = (text) => seen.some((file) => file.includes(text));
    now.config.FORWARD_COMMENT_WAIT_MS = 100;
  });
  const from = (id: number) => ({ from: { id, is_bot: false, first_name: 'g' } });

  it("isn't written down when it's not for the bot", async () => {
    send('shall we have lunch?', GROUP);
    send('look at this one', GROUP, FORWARDED);
    await pause(1_200); // Past the wait for forwards.
    send('@probe_bot let me ask', GROUP, from(99)); // Nobody let them prompt the bot.
    await vi.waitFor(() => expect(textsSent().at(-1)).toMatch(/^👀 You can read along/), WAIT);
    send('@probe_bot what about you?', GROUP);
    await promptsAre('what about you?');

    expect(written('what about you?')).toBe(true);
    for (const text of ['lunch', 'look at this one', 'let me ask']) expect(written(text)).toBe(false);
  });

  it('is kept whole when one of the messages in it mentions the bot', async () => {
    now.config.FORWARD_COMMENT_WAIT_MS = NOT_BEFORE_THE_END;
    fx.commentWaitMs = 200;
    send('@probe_bot which of these is right?', GROUP);
    send('it is 4', GROUP, FORWARDED);
    send('it is 5', GROUP, FORWARDED);

    await restart();

    await vi.waitFor(() => expect(fx.prompts).toHaveLength(1), WAIT);
    expect(fx.prompts[0]).toMatch(/^User sent 3 messages together, 2 of them forwarded\./);
  });

  it('gets to Claude after a restart when it was sent with /steer, with no mention in it', async () => {
    send('@probe_bot first', GROUP);
    await promptsAre('first');
    fx.slowToStop = true;
    send('/steer second', GROUP);
    await vi.waitFor(() => expect(onDisk()).toEqual(['first', 'second']), WAIT);

    fx.slowToStop = false;
    await restart();

    await promptsAre('second');
  });
});

describe('a voice note that is being transcribed when the bot goes down', () => {
  it('is transcribed by the next one, which takes down the message that says so', async () => {
    vi.stubEnv('GROQ_API_KEY', 'test');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    await start();
    const transcribing = () => callsTo('sendMessage').find((c) => c.payload.text === '🎤 Transcribing...')?.sentId;
    fx.held = { method: 'getFile', until: new Promise(() => {}) };
    send('', CHAT, { text: undefined, entities: undefined, voice: { file_id: 'v', file_unique_id: 'v', duration: 3 } });
    await vi.waitFor(() => expect(callsTo('getFile')).toHaveLength(1), WAIT);
    const before = transcribing();

    await restart();

    await vi.waitFor(() => expect(callsTo('getFile')).toHaveLength(1), WAIT);
    expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toEqual([before]);
    expect(transcribing()).not.toBe(before);
  });
});

describe('a message sent while a secret is asked for', () => {
  it('is never written down', async () => {
    fx.secretAsked = true;
    send('hunter2');
    await promptsAre('hunter2');

    expect(fs.readFileSync(INBOX, 'utf-8')).not.toContain('hunter2');
  });
});

describe('an update Telegram hands over twice', () => {
  it('is dealt with once, by the same bot or the next', async () => {
    const update = updateFor('only once');
    deliver(structuredClone(update));
    await promptsAre('only once');
    deliver(structuredClone(update));
    await answer('only once');
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);

    // The bot went down before it could confirm it.
    await restart();
    deliver(structuredClone(update));
    await pause(300);

    expect(fx.prompts).toEqual([]);
  });
});

describe('a bot command', () => {
  it('that was waiting its turn runs once the bot is back', async () => {
    await waitingBehindATurn('/effort');

    await restart();
    await answer('first');

    await vi.waitFor(() => expect(textsSent().some((t) => /effort/i.test(t))).toBe(true), WAIT);
  });

  it("isn't run again when the bot went down during it, as /botrebuild has it do", async () => {
    const welcome = /^👋/;
    fx.held = { text: welcome, until: new Promise(() => {}) };
    send('/start');
    await vi.waitFor(() => expect(textsSent().some((t) => welcome.test(t))).toBe(true), WAIT);
    expect(onDisk()).toEqual([]);

    await restart();
    await pause(300);

    expect(textsSent()).toEqual([]);
  });

  it('that only carries a prompt goes again, or the prompt would be lost', async () => {
    const notice = /^🎯/;
    fx.held = { text: notice, until: new Promise(() => {}) };
    send('/refocus the task');
    await vi.waitFor(() => expect(textsSent().some((t) => notice.test(t))).toBe(true), WAIT);

    fx.held = undefined;
    await restart();

    await vi.waitFor(() => expect(fx.prompts[0]).toMatch(/^\/compact /), WAIT);
  });
});

describe('a side question', () => {
  const ASKING = /asking on the side/;
  const never = new Promise<string>(() => {});

  /** A bot whose claude takes its time over a /btw. */
  async function withBtw(): Promise<void> {
    fx.btw = { asked: [], answer: never };
    await start();
  }

  it('is asked again when a restart cut it off, under the notice it had, and answered once', async () => {
    await withBtw();
    send('/btw which fruit?');
    await vi.waitFor(() => expect(fx.btw!.asked).toEqual(['which fruit?']), WAIT);
    const notice = callsTo('sendMessage').find((c) => ASKING.test(String(c.payload.text)))!.sentId!;

    fx.btw = { asked: [], answer: Promise.resolve('kiwi') };
    await restart();
    await vi.waitFor(() => expect(textsSent().some((t) => t.includes('kiwi'))).toBe(true), WAIT);
    expect(fx.btw.asked).toEqual(['which fruit?']);
    expect(textsSent().filter((t) => ASKING.test(t))).toEqual([]);
    expect(shownIn(notice)).toMatch(/which fruit\? · \d+s/);
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);

    await restart();
    await pause(100);
    expect(textsSent()).toEqual([]);
  });

  it('is not asked again after hours, and its notice says so', async () => {
    await withBtw();
    send('/btw which fruit?');
    await vi.waitFor(() => expect(fx.btw!.asked).toEqual(['which fruit?']), WAIT);
    const notice = callsTo('sendMessage').find((c) => ASKING.test(String(c.payload.text)))!.sentId!;

    fx.btw = { asked: [], answer: never };
    await restart({ goneFor: 2 * HOUR });

    await vi.waitFor(() => expect(shownIn(notice)).toMatch(/^⌛ No longer waiting/), WAIT);
    expect(fx.btw.asked).toEqual([]);
  });

  it('is not asked again when only its answer was still to be posted', async () => {
    await withBtw();
    fx.btw!.answer = Promise.resolve('kiwi');
    fx.held = { text: /kiwi/, until: never.then(() => {}) };
    send('/btw which fruit?');
    await vi.waitFor(() => expect(textsSent().some((t) => t.includes('kiwi'))).toBe(true), WAIT);

    fx.held = undefined;
    fx.btw = { asked: [], answer: never };
    await restart();
    await vi.waitFor(() => expect(textsSent().filter((t) => t.includes('kiwi'))).toHaveLength(1), WAIT);
    expect(fx.btw.asked).toEqual([]);
  });

  it('that was a message waiting in line is asked again as well, and never becomes a prompt', async () => {
    await withBtw();
    const [id] = await waitingBehindATurn('which fruit?');
    await tap(`queued:btw:${id}`);
    await vi.waitFor(() => expect(fx.btw!.asked).toEqual(['which fruit?']), WAIT);

    fx.btw = { asked: [], answer: Promise.resolve('kiwi') };
    await restart();
    await vi.waitFor(() => expect(textsSent().some((t) => t.includes('kiwi'))).toBe(true), WAIT);
    await answer('first');
    await pause(100);
    expect(fx.btw.asked).toEqual(['which fruit?']);
    expect(fx.prompts).toEqual([]);
  });
});

describe('a button tapped during a turn', () => {
  it('does what it says once the bot is back', async () => {
    await waitingBehindATurn();
    void tap('effort:low');
    await vi.waitFor(() => expect(onDisk()).toContain('effort:low'), WAIT);

    await restart();
    await answer('first');

    await vi.waitFor(() => expect(callsTo('editMessageText').some((c) => /low/i.test(String(c.payload.text)))).toBe(true), WAIT);
    expect(onDisk()).toEqual([]);
  });

  it("isn't handled a second time when the bot went down with it in its hands", async () => {
    const saysLow = () => fx.calls.some((c) => /low/i.test(String(c.payload.text)));
    fx.held = { text: /low/i, until: new Promise(() => {}) };
    void tap('effort:low');
    await vi.waitFor(() => expect(saysLow()).toBe(true), WAIT);

    fx.held = undefined;
    await restart();
    await pause(300);

    expect(saysLow()).toBe(false);
  });
});

describe('a button that sends Claude something', () => {
  const taps: [string, () => Promise<{ data: string; prompt: string }>, RegExp][] = [
    ['a suggestion', async () => {
      const { storeSuggestion } = await import('../../src/claude/pending-suggestions.js');
      return { data: `sgt:${storeSuggestion(String(CHAT), 'run the tests')}`, prompt: 'run the tests' };
    }, /^💡/],
    ['a dropped message', async () => {
      const { resendKeyboard } = await import('../../src/bot/handlers/resend.js');
      return { data: resendKeyboard(String(CHAT), { prompt: 'try again' }, CHAT).inline_keyboard[0]![0]!.callback_data, prompt: 'try again' };
    }, /Sent again\.$/],
  ];

  it.each(taps)('sends it when the bot went down with the tap in its hands: %s', async (_what, offer, shown) => {
    const { data, prompt } = await offer();
    // Telegram takes its time to show that it was sent.
    fx.held = { text: shown, until: new Promise(() => {}) };
    void tap(data);
    await vi.waitFor(() => expect(fx.calls.some((c) => shown.test(String(c.payload.text)))).toBe(true), WAIT);
    expect(fx.prompts).toEqual([]);

    fx.held = undefined;
    await restart();

    await promptsAre(prompt);
  });

  it.each(taps)('shows and sends it once, whenever the bot goes down: %s', async (_what, offer, shown) => {
    const { data, prompt } = await offer();
    void tap(data);
    await promptsAre(prompt);

    await restart();
    await answer(prompt);

    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
    expect(fx.prompts).toEqual([]);
    expect(fx.calls.filter((c) => shown.test(String(c.payload.text)))).toEqual([]);
  });
});

describe('a message that waited out more than a restart', () => {
  it('is asked about when the bot was gone for long, and goes on Send', async () => {
    const [second] = await waitingBehindATurn('second');
    const notice = await waitingNotice(second!);

    await restart({ goneFor: 2 * HOUR });
    now.queue.armReminders();
    // Which Claude worked on all that time.
    await answer('first');

    await vi.waitFor(() => expect(repliesTo(second!).map((c) => String(c.payload.text)))
      .toEqual([expect.stringContaining(LEFT_OVER)]), WAIT);
    expect(fx.prompts).toEqual([]);
    expect(callsTo('deleteMessage').map((c) => c.payload.message_id)).toContain(notice);

    await tap(`queued:send:${second}`);
    await promptsAre('second');
  });

  it('is asked about when one bot after the other crashed with it on hand', async () => {
    const [second] = await waitingBehindATurn('second');
    for (let i = 0; i < 3; i++) await restart({ crashes: true });

    await restart();
    now.queue.armReminders();

    await vi.waitFor(() => expect(repliesTo(second!).map((c) => String(c.payload.text)))
      .toEqual([expect.stringContaining('crashed a few times')]), WAIT);
    expect(fx.prompts).toEqual([]);
  });
});
