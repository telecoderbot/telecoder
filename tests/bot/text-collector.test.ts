import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context } from 'grammy';
import type { Message, Update } from 'grammy/types';

vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return { ...actual, config: { ...actual.config, FORWARD_COMMENT_WAIT_MS: 700, MESSAGE_BATCH_TIMEOUT_MS: 1500 } };
});
const secret = vi.hoisted(() => ({ text: undefined as string | undefined }));
vi.mock('../../src/claude/secret-request.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/claude/secret-request.js')>(),
  mayBeSecret: (_key: string, message: Message) => message.text === secret.text,
}));

import { registerBotCommandName } from '../../src/claude/command-parser.js';
import { acceptTypedAnswers } from '../../src/claude/typed-answer.js';
import { bundleParts, wasSplit } from '../../src/bot/middleware/gathered.js';
import { markSecondPass } from '../../src/bot/middleware/second-pass.js';
import { FORWARD_GAP_MS, createTextMiddleware } from '../../src/bot/middleware/text-collector.js';
import { SPLIT_PART_MIN_LENGTH } from '../../src/telegram/split-text.js';

function msgCtx(messageId: number, extra: Partial<Message> = {}, from = 1): Context {
  const message = { message_id: messageId, date: 0, chat: { id: 1, type: 'private' }, ...extra };
  return { chat: { id: 1 }, from: { id: from }, message, update: { update_id: messageId, message } } as unknown as Context;
}

const text = (id: number, t: string, from = 1) => msgCtx(id, { text: t }, from);
const forward = (id: number, t: string, from = 1) =>
  msgCtx(id, { text: t, forward_origin: { type: 'hidden_user', date: 0, sender_user_name: 'Ada' } }, from);
const tap = (from = 1) => ({
  chat: { id: 1 }, from: { id: from }, callbackQuery: { data: 'x', message: { message_id: 9, chat: { id: 1 } } }, update: {},
}) as unknown as Context;
const long = (start = '') => start.padEnd(SPLIT_PART_MIN_LENGTH, '.');

beforeEach(() => {
  vi.useFakeTimers();
  secret.text = undefined;
});
afterEach(() => vi.useRealTimers());

/** Sends each at the same moment, and gives what went on within `ms`, in order. */
async function atOnce(contexts: Context[], ms: number): Promise<Context[]> {
  const collect = createTextMiddleware();
  const went: Context[] = [];
  for (const ctx of contexts) void collect(ctx, async () => { went.push(ctx); });
  await vi.advanceTimersByTimeAsync(ms);
  return [...went];
}

describe('a long text that Telegram split', () => {
  it('goes on as one, the last part however short, and one that starts like a path', async () => {
    const collect = createTextMiddleware();
    const next = vi.fn(async () => {});
    const first = text(1, long('a paste'));

    const done = collect(first, next);
    await collect(text(2, '/home/rik/b'), next);
    await vi.advanceTimersByTimeAsync(1_400);
    await collect(text(3, 'c'), next);
    await vi.advanceTimersByTimeAsync(1_400);
    expect(next).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(next).toHaveBeenCalledOnce();
    expect(first.message!.text).toBe(`${long('a paste')}\n/home/rik/b\nc`);
    expect(wasSplit(first.message!)).toBe(true);
  });

  it('gets nothing in between where it was cut right through', async () => {
    const url = text(1, long('https://example.com/?q='));
    const words = text(2, `some words and ${'x'.repeat(4_081)}`);
    expect(words.message!.text).toHaveLength(4_096);
    await atOnce([url, text(3, 'the_rest')], 1_500);
    await atOnce([words, text(4, 'xxx')], 1_500);
    expect(url.message!.text).toBe(`${long('https://example.com/?q=')}the_rest`);
    expect(words.message!.text).toBe(`some words and ${'x'.repeat(4_084)}`);
  });

  it('goes on alone when no part follows, with nothing on it that says otherwise', async () => {
    const lone = text(1, long());
    expect(await atOnce([lone], 1_500)).toEqual([lone]);
    expect(wasSplit(lone.message!)).toBe(false);
    expect(bundleParts(lone.message)).toBeUndefined();
  });

  it('keeps what the entities of each part point at', async () => {
    const first = msgCtx(1, { text: long(), entities: [{ type: 'bold', offset: 0, length: 3 }] });
    const second = msgCtx(2, { text: 'see src', entities: [{ type: 'code', offset: 4, length: 3 }] });
    await atOnce([first, second], 1_500);
    const { text: whole = '', entities = [] } = first.message!;
    expect(entities.map(({ type, offset, length }) => [type, whole.slice(offset, offset + length)]))
      .toEqual([['bold', '...'], ['code', 'src']]);
  });

  it('can be what a command says', async () => {
    const steer = text(1, long('/steer '));
    expect(await atOnce([steer, text(2, 'and the rest')], 1_500)).toEqual([steer]);
    expect(steer.message!.text).toBe(`${long('/steer ')}\nand the rest`);
  });

  it("isn't made of what was sent long after it, though it all gets here at once", async () => {
    const first = msgCtx(1, { text: long(), date: 100 });
    const later = msgCtx(2, { text: 'something else', date: 103 });
    expect(await atOnce([first, later], 1_500)).toEqual([first, later]);
    expect(wasSplit(first.message!)).toBe(false);
  });

  it('ends at a command of the bot, which goes behind it', async () => {
    registerBotCommandName('cancel');
    const contexts = [text(1, long()), text(2, '/cancel')];
    expect(await atOnce(contexts, 0)).toEqual(contexts);
  });

  it("stays whole when a secret is asked for as it's sent", async () => {
    secret.text = 'the rest of it';
    const paste = text(1, long('see '));
    expect(await atOnce([paste, text(2, 'the rest of it')], 1_500)).toEqual([paste]);
    expect(paste.message!.text).toBe(`${long('see ')}\nthe rest of it`);
  });

  it('can be the comment on forwards', async () => {
    const comment = text(1, long('compare these. '));
    const contexts = [comment, text(2, 'thanks'), forward(3, 'one'), forward(4, 'two')];
    expect(await atOnce(contexts, 1_500)).toEqual([comment]);
    expect(comment.message!.text).toBe(`${long('compare these. ')}\nthanks`);
    expect(bundleParts(comment.message)?.map((m) => m.message_id)).toEqual([3, 4]);
  });
});

describe('messages forwarded together', () => {
  it('go on with the comment sent just ahead of them', async () => {
    const collect = createTextMiddleware();
    const next = vi.fn(async () => {});
    const comment = text(1, 'what do you make of these?');

    const done = collect(comment, next);
    await vi.advanceTimersByTimeAsync(300);
    await collect(forward(2, 'one'), next);
    await collect(forward(3, 'two'), next);
    await vi.advanceTimersByTimeAsync(FORWARD_GAP_MS - 1);
    expect(next).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(next).toHaveBeenCalledOnce();
    expect(bundleParts(comment.message)?.map((m) => m.message_id)).toEqual([2, 3]);
  });

  it('take in what is typed among them', async () => {
    const first = forward(1, 'one');
    expect(await atOnce([first, text(2, 'and summarise them')], FORWARD_GAP_MS)).toEqual([first]);
    expect(bundleParts(first.message)?.map((m) => m.text)).toEqual(['and summarise them']);
  });

  it('are not taken for one lot when they were not sent as one', async () => {
    const [morning, noon] = [forward(1, 'one'), forward(2, 'two')];
    noon.message!.date = 3_600;
    expect(await atOnce([morning, noon], FORWARD_GAP_MS)).toEqual([morning, noon]);
    expect([morning, noon].map((ctx) => bundleParts(ctx.message))).toEqual([[], []]);
  });

  it('leave a text alone that no forward follows', async () => {
    const plain = text(1, 'hello');
    expect(await atOnce([plain], 700)).toEqual([plain]);
    expect(bundleParts(plain.message)).toBeUndefined();
  });

  it('have an empty bundle when there is just one', async () => {
    const lone = forward(1, 'fyi');
    await atOnce([lone], FORWARD_GAP_MS);
    expect(bundleParts(lone.message)).toEqual([]);
  });

  it.each([
    ['a command', '/model'],
    ['a ! line', '!ls'],
  ])("aren't waited for by %s, or gathered under it", async (_what, line) => {
    const contexts = [text(1, line), forward(2, 'one')];
    expect(await atOnce(contexts, FORWARD_GAP_MS - 1)).toEqual([contexts[0]]);
    expect(await atOnce(contexts, FORWARD_GAP_MS)).toEqual(contexts);
    expect(bundleParts(contexts[0]!.message)).toBeUndefined();
  });

  it.each([
    ['typed', (t: string) => text(2, t)],
    ['forwarded', (t: string) => forward(2, t)],
    ['long', () => text(2, long())],
  ])("don't hold up or take in what may be a secret: %s", async (_how, send) => {
    const key = send('hunter2');
    secret.text = key.message!.text;
    expect(await atOnce([key], 0)).toEqual([key]);
    expect(bundleParts(key.message)).toBeUndefined();

    const first = forward(1, 'one');
    if (key.message!.forward_origin) return;
    expect(await atOnce([first, key], 0)).toEqual([first, key]);
    expect(bundleParts(first.message)).toEqual([]);
  });

  it("aren't waited for by the answer to a question", async () => {
    const close = acceptTypedAnswers({ sessionKey: '1', chatId: 1, messageId: 5, take: () => true });
    const reply = text(6, 'the second one');
    expect(await atOnce([reply], 0)).toEqual([reply]);
    close();
  });
});

describe('what one person sends and taps', () => {
  it.each([
    ['texts', ['first', 'second', 'third', 'fourth']],
    ['a text and commands', ['first', '/clear', '/model']],
    ['a command between texts', ['first', '/clear', 'second', 'third']],
    ['a long text and commands', [long('a'), '/clear', 'second']],
    ['a long text and a command passed on to Claude', [long('a'), '/compact', 'second']],
  ])('stays in order when it arrives at once: %s', async (_what, texts) => {
    registerBotCommandName('clear');
    registerBotCommandName('model');
    registerBotCommandName('compact', { forwardsToAgent: true });
    const contexts = texts.map((t, i) => text(i + 1, t));
    expect(await atOnce(contexts, 1_500)).toEqual(contexts);
  });

  it.each([
    ['a photo', msgCtx(2, { photo: [] })],
    ['a voice note', msgCtx(2, { voice: { file_id: 'v', file_unique_id: 'v', duration: 1 } })],
    ['a tap', tap()],
  ])('goes behind what was held, which waits no longer: %s', async (_what, second) => {
    for (const held of [text(1, 'first'), text(1, long()), forward(1, 'one')]) {
      expect(await atOnce([held, second], 0)).toEqual([held, second]);
    }
  });

  it('has nothing to do with what others send', async () => {
    const mine = text(1, 'mine', 1);
    const theirs = forward(2, 'theirs', 2);
    const tapped = tap(3);
    expect(await atOnce([mine, theirs, tapped], FORWARD_GAP_MS)).toEqual([tapped, mine, theirs]);
    expect(bundleParts(mine.message)).toBeUndefined();
    expect(bundleParts(theirs.message)).toEqual([]);
  });

  it('goes on at once when it comes back through', async () => {
    const again = text(1, long());
    markSecondPass(again.update as Update);
    const next = vi.fn(async () => {});
    await createTextMiddleware()(again, next);
    expect(next).toHaveBeenCalledOnce();
  });
});
