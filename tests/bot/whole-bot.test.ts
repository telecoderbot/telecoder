/**
 * What the middlewares and handlers make of a message together, which the tests of
 * each of them can't see: mostly of what comes in while they are busy with the
 * message before it. What a restart does to it is in inbox.test.ts.
 */

import { describe, it, expect, onTestFinished, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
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
  askForSecret,
  callsTo,
  edit,
  fx,
  hold,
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
  useWholeBot,
  waitingBehindATurn,
  waitingNotice,
} from '../helpers/whole-bot.js';

useWholeBot();

/** A video, which Claude can't be sent. */
const VIDEO = { text: undefined, entities: undefined, video: { file_id: 'v', file_unique_id: 'v', width: 1, height: 1, duration: 1 } };

/** Send a photo that Telegram takes its time to hand over: until `land` is called. */
function slowPhoto(): { id: number; land: () => void } {
  let land!: () => void;
  const until = new Promise<void>((resolve) => { land = resolve; });
  now.bot.api.config.use(async (prev, method, payload, signal) => (method === 'getFile'
    ? { ok: true, result: { file_id: 'p', file_unique_id: 'p', file_path: 'photos/p.jpg' } } as never
    : prev(method, payload, signal)));
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]), Buffer.alloc(400, 1)]);
  vi.stubGlobal('fetch', vi.fn(async () => { await until; return new Response(jpeg, { status: 200 }); }));
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const id = send('', CHAT, { text: undefined, entities: undefined, caption: 'look', photo: [{ file_id: 'p', file_unique_id: 'p', width: 1, height: 1 }] });
  return { id, land };
}

/** Whether Claude would be handed anything of what waits with the result of a tool, while a turn runs. */
async function handedMidTurn(): Promise<boolean> {
  const { midTurnHookAnswer } = await import('../../src/claude/mid-turn-messages.js');
  const log = claudeLog();
  onTestFinished(() => log.remove());
  log.calls('t1');
  return midTurnHookAnswer(String(CHAT), CHAT, log.hookBody('t1')) !== null;
}

describe('a stop before the message has become a turn', () => {
  /** Each way to be caught there: what is sent, and what lets it go on. */
  const caught: [string, () => Promise<() => void>][] = [
    ['its live message is being posted', async () => {
      const land = hold({ text: /💭/ });
      send('do it');
      await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringMatching(/💭/)), WAIT);
      return land;
    }],
    ['its photo is being fetched', async () => {
      const { land } = slowPhoto();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled(), WAIT);
      return land;
    }],
    ['/refocus says what it is about to do', async () => {
      const land = hold({ text: /^🎯/ });
      send('/refocus the task');
      await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringMatching(/^🎯/)), WAIT);
      return land;
    }],
    ['the memory guard asks about it', async () => {
      now.config.MEMORY_GUARD_MIN_AVAILABLE_MB = 100_000_000;
      send('do it');
      await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringContaining('Memory is tight')), WAIT);
      return () => {};
    }],
  ];

  it.each(caught)('/cancel, while %s', async (_when, catchIt) => {
    const goOn = await catchIt();
    send('/cancel');
    await vi.waitFor(() => expect(textsSent()).toContain('🛑 Cancelled.'), WAIT);
    goOn();
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
    await pause(300);
    expect(fx.prompts).toEqual([]);
  });

  it.each(caught.slice(0, 2))('/steer, while %s', async (_when, catchIt) => {
    const goOn = await catchIt();
    send('/steer do the other thing');
    await pause(100);
    goOn();
    await promptsAre('do the other thing');
  });
});

describe('a message with others that cannot go to Claude by itself, such as a forwarded video', () => {
  /** One that waits behind a turn. */
  async function waitingVideo(): Promise<number> {
    send('first');
    await promptsAre('first');
    return send('', CHAT, { ...VIDEO, ...FORWARDED, caption: 'what the video says' });
  }

  it('says that it waits, and goes when its turn comes', async () => {
    await waitingNotice(await waitingVideo());
    await answer('first');
    await vi.waitFor(() => expect(fx.prompts).toEqual(['first', expect.stringContaining('what the video says')]), WAIT);
  });

  it('is dropped by /cancel', async () => {
    await waitingNotice(await waitingVideo());
    send('/cancel');
    await vi.waitFor(() => expect(textsSent()).toContain('🛑 Cancelled. (1 queued request cleared)'), WAIT);
    await pause(700);
    expect(fx.prompts).toEqual(['first']);
  });

  it('is not overtaken by what is sent after it', async () => {
    await waitingNotice(await waitingVideo());
    await waitingNotice(send('and what do you make of it?'));
    expect(await handedMidTurn()).toBe(false);
  });

  it('is asked about when it was sent long ago', async () => {
    const id = send('', CHAT, { ...VIDEO, ...FORWARDED, caption: 'delete the old backups', date: Math.floor(Date.now() / 1000) - 3 * 3_600 });
    await vi.waitFor(() => expect(repliesTo(id).map((c) => c.payload.text)).toEqual([expect.stringContaining('Still want to send it?')]), WAIT);
    expect(fx.prompts).toEqual([]);
  });
});

describe('a forwarded message that starts with a command', () => {
  it.each([
    ['by itself', () => { send('/clear did not work', CHAT, FORWARDED); }],
    ['with others behind it', () => {
      send('/clear did not work', CHAT, FORWARDED);
      send('it did for me', CHAT, FORWARDED);
    }],
  ])('is something to read: %s', async (_how, sendThem) => {
    sendThem();
    await vi.waitFor(() => expect(fx.prompts).toEqual([expect.stringContaining('/clear did not work')]), WAIT);
    expect(textsSent()).not.toContainEqual(expect.stringMatching(/new conversation/i));
  });
});

describe('messages sent together in a group', () => {
  it('are for the bot when the comment typed after the forwards says so', async () => {
    send('it is 4', GROUP, FORWARDED);
    send('it is 5', GROUP, FORWARDED);
    send('@probe_bot which of these is right?', GROUP);
    await vi.waitFor(() => expect(fx.prompts).toEqual([expect.stringMatching(/^User sent 3 messages together, 2 of them forwarded\./)]), WAIT);
    expect(fx.prompts[0]).toContain('which of these is right?');
    expect(fx.prompts[0]).not.toContain('@probe_bot');
  });
});

describe('while Claude waits for a secret', () => {
  it('takes one that is forwarded, and nothing of it goes to Claude or to disk', async () => {
    send('first');
    await promptsAre('first');
    const { kept } = await askForSecret();
    send('hunter2', CHAT, { ...later(), ...FORWARDED });
    await vi.waitFor(() => expect(kept()).toBe('hunter2'), WAIT);
    expect(callsTo('deleteMessage')).toHaveLength(1);
    expect(onDisk()).toEqual(['first']);

    await answer('first');
    await pause(1_200);
    expect(fx.prompts).toEqual(['first']);
  });

  it('takes one that Telegram split, and what comes behind it goes to Claude after a /cancel', async () => {
    now.config.MESSAGE_BATCH_TIMEOUT_MS = 300;
    const { kept } = await askForSecret({ command: 'printf %s "$SECRET" > "$OUT"; sleep 1' });
    send('a'.repeat(4_096), CHAT, later());
    send('b'.repeat(100), CHAT, later());
    await vi.waitFor(() => expect(kept()).toBe('a'.repeat(4_096) + 'b'.repeat(100)), WAIT);

    send('/cancel');
    send('do this instead', CHAT, later());
    await promptsAre('do this instead');
    expect(callsTo('deleteMessage')).toHaveLength(2);
  });

  it("takes one that is there before the bot has heard that its request is", async () => {
    const land = hold({ text: /^🔐/ });
    const { kept } = await askForSecret();
    send('hunter2', CHAT, later());
    send('/info');
    await pause(300);
    expect(fx.prompts).toEqual([]);
    expect(kept()).toBeUndefined();

    land();
    await vi.waitFor(() => expect(kept()).toBe('hunter2'), WAIT);
    expect(callsTo('deleteMessage')).toHaveLength(1);
    // Which waited behind it.
    await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringMatching(/Session/)), WAIT);
  });

  it('leaves one to Claude that was sent just before the request got there, and what is sent behind it stays there', async () => {
    const land = hold({ text: /^🔐/ });
    await askForSecret();
    send('here is the plan', CHAT, { message_id: fx.nextId - 2 });
    send('', CHAT, { message_id: fx.nextId - 1, text: undefined, location: { latitude: 1, longitude: 2 } });
    await pause(100);
    expect(onDisk()).not.toContain('here is the plan');
    land();
    await promptsAre('here is the plan');
    expect(onDisk()).toContain('here is the plan');
    expect(callsTo('deleteMessage')).toHaveLength(0);
  });

  it("leaves everything to Claude, or to /collect, until there is something to answer", async () => {
    now.config.MESSAGE_BATCH_TIMEOUT_MS = 200;
    await askForSecret({ link: new Promise(() => {}), posted: false });
    send('a'.repeat(4_096));
    send('and the rest');
    await promptsAre(`${'a'.repeat(4_096)}and the rest`);

    send('/collect');
    send('a report', CHAT, FORWARDED);
    await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringContaining('1 message so far')), WAIT);
    expect(fx.prompts).toHaveLength(1);
  });

  it("doesn't take the rest of a long /steer for it", async () => {
    now.config.MESSAGE_BATCH_TIMEOUT_MS = 300;
    const { kept } = await askForSecret();
    const long = 'fix this. '.repeat(300).trim();
    send(`/steer ${long}`, CHAT, later());
    send('and that', CHAT, later());
    await promptsAre(`${long}\nand that`);
    expect(kept()).toBeUndefined();
    expect(callsTo('deleteMessage')).toHaveLength(0);
    expect(onDisk()).toEqual([`${long}\nand that`]);
  });

  it('keeps a long command whole while its request is on its way to the chat', async () => {
    now.config.MESSAGE_BATCH_TIMEOUT_MS = 100;
    const land = hold({ text: /^🔐/ });
    await askForSecret();
    const long = 'fix this. '.repeat(300).trim();
    send(`/steer ${long}`, CHAT, { message_id: fx.nextId - 2 });
    send('and that', CHAT, { message_id: fx.nextId - 1 });
    await pause(300);
    land();
    await promptsAre(`${long}\nand that`);
  });

  it('has the whole of a long command on disk while it waits for the rest', async () => {
    now.config.MESSAGE_BATCH_TIMEOUT_MS = 300;
    await askForSecret();
    const long = 'fix this. '.repeat(300).trim();
    send(`/steer ${long}`, CHAT, later());
    send('and that', CHAT, later());
    await pause(50);

    await restart();
    await promptsAre(`${long}\nand that`);
  });
});

describe('/collect', () => {
  /** The message with the buttons, once there is one that says `text`. */
  const status = (text: string) => vi.waitFor(() => {
    const id = callsTo('sendMessage').find((c) => String(c.payload.text).includes(text))?.sentId;
    expect(id).toBeDefined();
    return id!;
  }, WAIT);
  const collected = () => (JSON.parse(fs.readFileSync(path.join(HOME, '.telecoder', 'collections-123456789.json'), 'utf-8')) as {
    collections: { updates: { message: { text?: string } }[] }[];
  }).collections.flatMap((c) => c.updates.map((u) => u.message.text));

  it('has what is sent right behind it, and not what comes right behind a tap on Send', async () => {
    send('/collect');
    send('one');
    const buttons = await status('1 message so far.');
    expect(collected()).toEqual(['one']);
    expect(fx.prompts).toEqual([]);

    send('two');
    void tap('collect:send', buttons);
    send('a message for Claude');
    await vi.waitFor(() => expect(fx.prompts).toHaveLength(1), WAIT);
    expect(fx.prompts[0]).toMatch(/^User sent 2 messages together\./);
    await answer(fx.prompts[0]!);
    await vi.waitFor(() => expect(fx.prompts.slice(1)).toEqual(['a message for Claude']), WAIT);
    expect(collected()).toEqual([]);
  });

  it('is over with a tap on Discard, before Telegram has heard of it', async () => {
    send('/collect');
    const buttons = await status('Nothing yet.');
    const land = hold({ method: 'answerCallbackQuery' });
    void tap('collect:discard', buttons);
    send('a message for Claude');
    await promptsAre('a message for Claude');
    land();
    expect(collected()).toEqual([]);
  });

  it('takes a tap on Send in the moment its buttons move down, on the ones above and below', async () => {
    for (const tapped of ['the old', 'the new'] as const) {
      fx.calls.length = 0;
      fx.prompts.length = 0;
      send('/collect one');
      const old = await status('1 message so far.');
      send('two');
      const land = hold({ text: /2 messages so far/ });
      await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringContaining('2 messages so far')), WAIT);
      // It's in the chat under this id. The bot has yet to hear so.
      void tap('collect:send', tapped === 'the new' ? fx.nextId : old);
      await vi.waitFor(() => expect(fx.prompts).toEqual([expect.stringMatching(/^User sent 2 messages together\./)]), WAIT);
      land();
      // The new one has nothing to send any more.
      await vi.waitFor(() => expect(callsTo('deleteMessage')).toHaveLength(1), WAIT);
      expect(shownIn(old)).toBe('📤 Sent 2 messages to Claude as one.');
      await answer(fx.prompts[0]!);
    }
  });

  it('takes a tap on what was the status until just now, and none on that of an earlier collection', async () => {
    send('/collect one');
    const old = await status('1 message so far.');
    send('two');
    await status('2 messages so far.');
    await tap('collect:discard', old);
    expect(callsTo('answerCallbackQuery').map((c) => c.payload.text)).toEqual([undefined]);
    expect(collected()).toEqual([]);

    send('/collect three');
    await vi.waitFor(() => expect(collected()).toEqual(['three']), WAIT);
    await vi.waitFor(() => expect(callsTo('sendMessage').filter((c) => String(c.payload.text).includes('1 message so far.'))).toHaveLength(2), WAIT);
    await pause(20);
    await tap('collect:send', old);
    expect(callsTo('answerCallbackQuery').at(-1)!.payload.text).toBe('This collection is over.');
    expect(collected()).toEqual(['three']);
  });

  it('counts an edit, also one to what was typed with the command', async () => {
    const command = send('/collect look at tehse');
    const teh = send('teh first');
    send('second');
    const buttons = await status('3 messages so far.');
    await edit(command, '/collect look at these');
    await edit(teh, 'the first');
    expect(collected()).toEqual(['look at these', 'the first', 'second']);
    await edit(command, '/collect');
    expect(collected()).toEqual(['the first', 'second']);
    await edit(teh, '/clear is the first');

    await tap('collect:send', buttons);
    await vi.waitFor(() => expect(fx.prompts).toEqual([expect.stringMatching(/^User sent 2 messages together\./)]), WAIT);
    expect(fx.prompts[0]).toContain('/clear is the first');
  });

  it('takes messages forwarded in one go each for its own, whatever the first says', async () => {
    send('/collect');
    await status('Nothing yet.');
    send('/clear did not work', CHAT, FORWARDED);
    send('it did for me', CHAT, FORWARDED);
    await status('2 messages so far, all forwarded.');
    expect(collected()).toEqual(['/clear did not work', 'it did for me']);
  });

  it('lets a long /steer go past it whole', async () => {
    now.config.MESSAGE_BATCH_TIMEOUT_MS = 300;
    send('/collect');
    await status('Nothing yet.');
    const long = 'fix this. '.repeat(300).trim();
    send(`/steer ${long}`);
    send('and that');
    await promptsAre(`${long}\nand that`);
    expect(collected()).toEqual([]);
  });

  it('has what was still being gathered when the bot went down', async () => {
    fx.commentWaitMs = 300;
    await start();
    send('/collect');
    await status('Nothing yet.');
    send('one');
    await vi.waitFor(() => expect(onDisk()).toEqual(['one']), WAIT);
    await restart();
    await vi.waitFor(() => expect(collected()).toEqual(['one']), WAIT);
    expect(fx.prompts).toEqual([]);
  });
});

describe('the buttons under a waiting message', () => {
  it('Ask in a branch: a /cancel there stops it before it has become a turn', async () => {
    fx.openBranch = async () => {
      (await import('../../src/claude/session-manager.js')).sessionManager.createSession(`${CHAT}:77`, HOME);
      return { threadId: 77, threadKey: `${CHAT}:77`, name: '🌱 topic' };
    };
    await start();
    send('first');
    await promptsAre('first');
    const { id, land } = slowPhoto();
    await tap(`queued:branch:${id}`, await waitingNotice(id));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled(), WAIT);

    send('/cancel', CHAT, { message_thread_id: 77, is_topic_message: true });

    await vi.waitFor(() => expect(textsSent()).toContain('🛑 Cancelled.'), WAIT);
    land();
    await vi.waitFor(() => expect(onDisk()).toEqual(['first']), WAIT);
    await pause(300);
    expect(fx.prompts).toEqual(['first']);
  });

  it.each([
    ['Take back', (id: number) => { void tap(`queued:${id}`); }],
    ['/cancel', () => { send('/cancel'); }],
  ])('Ask in a branch, and then %s while the thread is being opened: asks nothing, and takes the thread away', async (_how, stop) => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    fx.openBranch = async () => {
      await opened;
      return { threadId: 77, threadKey: `${CHAT}:77`, name: '🌱 topic' };
    };
    await start();
    const [second] = await waitingBehindATurn('second');
    const notice = await waitingNotice(second!);
    void tap(`queued:branch:${second}`, notice);
    await vi.waitFor(() => expect(callsTo('answerCallbackQuery')).toHaveLength(1), WAIT);

    stop(second!);
    await vi.waitFor(() => expect(shownIn(notice)).toMatch(/before it reached Claude/), WAIT);
    open();

    await vi.waitFor(() => expect(callsTo('deleteForumTopic').map((c) => c.payload.message_thread_id)).toEqual([77]), WAIT);
    await pause(300);
    expect(fx.prompts).toEqual(['first']);
    expect(shownIn(notice)).toMatch(/before it reached Claude/);
  });

  it('Ask in a branch, and then Ask me after: one of the two', async () => {
    fx.openBranch = () => new Promise(() => {});
    await start();
    const [second] = await waitingBehindATurn('second');
    const notice = await waitingNotice(second!);
    void tap(`queued:branch:${second}`, notice);
    await vi.waitFor(() => expect(callsTo('answerCallbackQuery')).toHaveLength(1), WAIT);

    await tap(`queued:park:${second}`, notice);

    expect(callsTo('answerCallbackQuery').at(-1)!.payload.text).toBe('Already opening a branch.');
  });

  it('offer no /btw for a comment with forwards behind it, which that would leave out', async () => {
    fx.btw = { asked: [], answer: Promise.resolve('the answer') };
    fx.commentWaitMs = 300;
    await start();
    send('first');
    await promptsAre('first');
    const id = send('what do you make of this?');
    send('the forwarded text', CHAT, FORWARDED);
    const notice = await waitingNotice(id);
    const { inline_keyboard: rows } = repliesTo(id)[0]!.payload.reply_markup as { inline_keyboard: { text: string }[][] };
    expect(rows.flat().map((button) => button.text)).not.toContain('💬 Ask as /btw');

    // On a notice from before an update, it still can be.
    await tap(`queued:btw:${id}`, notice);

    await answer('first');
    await vi.waitFor(() => expect(fx.prompts).toEqual(['first', expect.stringContaining('the forwarded text')]), WAIT);
    expect(fx.btw!.asked).toEqual([]);
  });
});

describe('a tap that sends Claude something, during a turn', () => {
  /** What the button of a 💡 suggestion sends the bot. */
  async function suggestion(text: string): Promise<string> {
    const { storeSuggestion } = await import('../../src/claude/pending-suggestions.js');
    return `sgt:${storeSuggestion(String(CHAT), text)}`;
  }

  let data: string;
  /** One tapped then: the id of the message it is on. */
  async function waitingTap(): Promise<number> {
    send('first');
    await promptsAre('first');
    data = await suggestion('run the tests');
    void tap(data, 4001);
    // Twice, as goes easily with something that doesn't answer at once.
    void tap(data, 4001);
    await vi.waitFor(() => expect(onDisk()).toEqual(['first', data]), WAIT);
    return 4001;
  }

  it('says that it waits, and goes when its turn comes', async () => {
    const notice = await waitingNotice(await waitingTap());
    const { inline_keyboard: rows } = callsTo('sendMessage').find((c) => c.sentId === notice)!.payload.reply_markup as { inline_keyboard: { text: string }[][] };
    expect(rows.flat().map((button) => button.text)).toEqual(['🗑 Take back', '⚡ Interrupt & send']);
    await answer('first');
    await promptsAre('first', 'run the tests');
  });

  it('is dropped by /cancel, and the button still works after that', async () => {
    await waitingNotice(await waitingTap());
    send('/cancel');
    await vi.waitFor(() => expect(textsSent()).toContain('🛑 Cancelled. (1 queued request cleared)'), WAIT);
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
    await pause(300);
    expect(fx.prompts).toEqual(['first']);

    void tap(data, 4001);
    await promptsAre('first', 'run the tests');
  });

  it('is dropped by /steer', async () => {
    await waitingNotice(await waitingTap());
    send('/steer second');
    await promptsAre('first', 'second');
    await answer('second');
    await pause(300);
    expect(fx.prompts).toEqual(['first', 'second']);
  });

  it('can be taken back, and can go in place of the turn', async () => {
    const id = await waitingTap();
    await tap(`queued:${id}`, await waitingNotice(id));
    await answer('first');
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
    expect(fx.prompts).toEqual(['first']);

    send('second');
    await promptsAre('first', 'second');
    void tap(await suggestion('run them again'), 4002);
    await tap('queued:steer:4002', await waitingNotice(4002));
    await promptsAre('first', 'second', 'run them again');
  });

  it('is not overtaken by what is sent after it', async () => {
    await waitingTap();
    await waitingNotice(send('then deploy'));
    expect(await handedMidTurn()).toBe(false);
  });

  it('waits as it did before when it is tapped again after being taken back', async () => {
    const id = await waitingTap();
    await tap(`queued:${id}`, await waitingNotice(id));
    void tap(data, id);
    await vi.waitFor(() => expect(repliesTo(id)).toHaveLength(2), WAIT);
    // It waits behind what came in between.
    send('second');
    send('/cancel');
    await vi.waitFor(() => expect(textsSent()).toContain('🛑 Cancelled. (2 queued requests cleared)'), WAIT);
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
    expect(fx.prompts).toEqual(['first']);
  });

  /** The clock is this far ahead, for the rest of the test. */
  function minutesAhead(minutes: number): void {
    const real = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + minutes * 60_000);
    onTestFinished(() => { clock.mockRestore(); });
  }

  it('goes also when the turn took so long that it could not be tapped any more', async () => {
    await waitingNotice(await waitingTap());
    minutesAhead(31);
    await answer('first');
    await promptsAre('first', 'run the tests');
  });

  it('is turned down at once when it is too late, or a second tap on what is being done', async () => {
    const late = await suggestion('run the tests');
    const used = await suggestion('first');
    void tap(used, 4001);
    await promptsAre('first');
    const turnedDown = () => callsTo('answerCallbackQuery').filter((c) => c.payload.text === 'Suggestion expired or already used');
    void tap(used, 4001);
    await vi.waitFor(() => expect(turnedDown()).toHaveLength(1), WAIT);
    minutesAhead(31);
    void tap(late, 4002);
    await vi.waitFor(() => expect(turnedDown()).toHaveLength(2), WAIT);
    await pause(700);
    expect([...repliesTo(4001), ...repliesTo(4002)].filter((c) => String(c.payload.text).startsWith('⏳'))).toEqual([]);
    expect(onDisk()).toEqual([used]);
  });
});

describe('a message that left the line and is not with Claude yet', () => {
  it('is not overtaken by the one behind it while its photo is fetched', async () => {
    slowPhoto();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled(), WAIT);
    await waitingNotice(send('fix it'));
    // Claude works meanwhile, on what a schedule started.
    expect(await handedMidTurn()).toBe(false);
  });

  it('is not overtaken while it waits for a turn that Claude started itself', async () => {
    fx.busy = new Promise(() => {});
    send('here is the plan');
    await waitingNotice(send('leave out step two'));
    expect(await handedMidTurn()).toBe(false);
  });

  it('is dropped by a /cancel in the moment the bot goes down', async () => {
    const { land } = slowPhoto();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled(), WAIT);
    // It waits behind a turn that a schedule started meanwhile.
    const { startTurn } = await import('../../src/bot/turns.js');
    const { buildSyntheticCtx } = await import('../../src/claude/synthetic-ctx.js');
    void startTurn(buildSyntheticCtx({ api: now.bot.api, sessionKey: String(CHAT), syntheticText: 'the loop' }), String(CHAT), { prompt: 'the loop', label: 'Scheduled', scheduled: true });
    await promptsAre('the loop');
    land();
    await vi.waitFor(() => expect(fs.readFileSync(INBOX, 'utf-8')).toContain('User sent an image.'), WAIT);

    now.closing.beginClosing();
    send('/cancel');
    await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringMatching(/^🛑 Cancelled.*1 queued/)), WAIT);
    await now.queue.leaveWaiting();
    await restart();
    await pause(300);
    expect(fx.prompts).toEqual([]);
    expect(onDisk()).toEqual([]);
  });
});

describe('/cancel just as a message went to Claude with the result of a tool', () => {
  it('says that Claude may have it', async () => {
    const { midTurnHookAnswer } = await import('../../src/claude/mid-turn-messages.js');
    const log = claudeLog();
    onTestFinished(() => log.remove());
    send('first');
    await promptsAre('first');
    const notice = await waitingNotice(send('and the tests'));
    log.calls('t1');
    expect(midTurnHookAnswer(String(CHAT), CHAT, log.hookBody('t1'))).not.toBeNull();
    send('/cancel');
    await vi.waitFor(() => expect(shownIn(notice)).toBe('🛑 Cancelled just as it went to Claude, which may have read it.'), WAIT);
    await vi.waitFor(() => expect(onDisk()).toEqual([]), WAIT);
  });
});

describe('a text that starts with a path', () => {
  // Telegram doesn't take it for a command either.
  const plain = { entities: [] };

  it('is a message for Claude, also when the path starts like a command of the bot', async () => {
    send('first');
    await promptsAre('first');
    const id = send('/users/42 gives a 500', CHAT, plain);
    await waitingNotice(id);
    const { inline_keyboard: rows } = repliesTo(id)[0]!.payload.reply_markup as { inline_keyboard: { text: string }[][] };
    expect(rows.flat().map((button) => button.text)).toContain('🔔 Ask me after');

    await restart({ goneFor: 2 * HOUR });
    now.queue.armReminders();
    await answer('first');
    await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringMatching(/^🔔 I was gone for a while/)), WAIT);
    expect(fx.prompts).toEqual([]);
  });
});

describe('an edit to a message that has not reached Claude', () => {
  it('that was sent with /steer', async () => {
    send('first');
    await promptsAre('first');
    fx.slowToStop = true;
    const id = send('/steer fix teh bug');
    await vi.waitFor(() => expect(onDisk()).toEqual(['first', 'fix teh bug']), WAIT);
    await edit(id, '/steer fix the bug');
    await answer('first');
    await promptsAre('first', 'fix the bug');
  });

  it('that was sent with /collect, after the lot was sent', async () => {
    send('first');
    await promptsAre('first');
    const id = send('/collect teh one');
    await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringContaining('1 message so far')), WAIT);
    void tap('collect:send', callsTo('sendMessage').find((c) => String(c.payload.text).includes('1 message so far'))!.sentId);
    await waitingNotice(id);
    await edit(id, '/collect the one');
    await edit(id, '/collect');
    await answer('first');
    await vi.waitFor(() => expect(fx.prompts).toHaveLength(2), WAIT);
    expect(fx.prompts[1]).toContain('the one');
    expect(fx.prompts[1]).not.toContain('/collect');
  });

  it('that was set aside with /later, and then sent', async () => {
    send('first');
    await promptsAre('first');
    const id = send('/later fix teh bug');
    await vi.waitFor(() => expect(repliesTo(id)).toHaveLength(1), WAIT);
    await answer('first');
    now.queue.armReminders();
    await vi.waitFor(() => expect(textsSent()).toContainEqual(expect.stringContaining('You set this aside')), WAIT);
    send('second');
    await promptsAre('first', 'second');
    await tap(`queued:send:${id}`);
    await vi.waitFor(() => expect(onDisk()).toEqual(['second', 'fix teh bug']), WAIT);

    await edit(id, '/later fix the bug');

    await answer('second');
    await promptsAre('first', 'second', 'fix the bug');
  });

  /** Forwards with a comment typed right behind them, waiting behind a turn. */
  async function waitingForwards(): Promise<{ lead: number; comment: number }> {
    send('first');
    await promptsAre('first');
    const lead = send('the forwarded text', CHAT, FORWARDED);
    const comment = send('waht do you make of this?');
    await waitingNotice(lead);
    return { lead, comment };
  }

  it('that waits with the forwards it was typed behind', async () => {
    const { comment } = await waitingForwards();
    await edit(comment, 'what do you make of this?');
    await answer('first');
    await vi.waitFor(() => expect(fx.prompts).toEqual(['first', expect.stringContaining('what do you make of this?')]), WAIT);
    expect(fx.prompts[1]).toContain('the forwarded text');
    expect(fx.prompts[1]).not.toContain('waht');
  });

  it('that was set aside with those', async () => {
    const { lead, comment } = await waitingForwards();
    await tap(`queued:park:${lead}`, await waitingNotice(lead));
    await edit(comment, 'what do you make of this?');
    await answer('first');
    await tap(`queued:send:${lead}`);
    await vi.waitFor(() => expect(fx.prompts).toEqual(['first', expect.stringContaining('what do you make of this?')]), WAIT);
  });

  it('that is the caption of an album, on a file other than the first', async () => {
    const file = { text: undefined, entities: undefined, document: { file_id: 'd', file_unique_id: 'd', file_name: 'a.txt', mime_type: 'text/plain' } };
    now.bot.api.config.use(async (prev, method, payload, signal) => (method === 'getFile'
      ? { ok: true, result: { file_id: 'd', file_unique_id: 'd', file_path: 'documents/a.txt' } } as never
      : prev(method, payload, signal)));
    vi.stubGlobal('fetch', async () => new Response('hello', { status: 200 }));
    onTestFinished(() => { vi.unstubAllGlobals(); });
    send('first');
    await promptsAre('first');
    const lead = send('', CHAT, file);
    const captioned = send('', CHAT, { ...file, caption: 'read tehse' });
    await waitingNotice(lead);

    await now.bot.handleUpdate({
      update_id: 900_001,
      edited_message: {
        message_id: captioned, date: Math.floor(Date.now() / 1000), edit_date: Math.floor(Date.now() / 1000),
        chat: { id: CHAT, type: 'private', first_name: 'u' }, from: { id: CHAT, is_bot: false, first_name: 'u' },
        ...file, caption: 'read these',
      },
    } as never);

    await answer('first');
    await vi.waitFor(() => expect(fx.prompts).toHaveLength(2), WAIT);
    expect(fx.prompts[1]).toContain('Caption: "read these"');
    expect(fx.prompts[1]).not.toContain('tehse');
    expect(fx.prompts[1]).not.toContain('With its own caption');
  });
});
