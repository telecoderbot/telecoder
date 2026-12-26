import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context } from 'grammy';
import type { Message } from 'grammy/types';
import { ALBUM_WAIT_MS, createAlbumMiddleware } from '../../src/bot/middleware/album-collector.js';
import { albumParts } from '../../src/bot/middleware/gathered.js';
import { markSecondPass } from '../../src/bot/middleware/second-pass.js';
import { albumPrompt } from '../../src/bot/handlers/album.handler.js';
import { summarizeUserPrompt } from '../../src/telegram/prompt-label.js';

function partCtx(messageId: number, extra: Partial<Message> = {}, groupId: string | null = 'g1', from = 7): Context {
  const message = {
    message_id: messageId, date: 0, chat: { id: 1 }, from: { id: from },
    document: { file_id: `f${messageId}`, file_unique_id: `u${messageId}` },
    media_group_id: groupId ?? undefined, ...extra,
  };
  return { chat: { id: 1 }, from: { id: from }, message, update: { update_id: messageId, message } } as unknown as Context;
}

function textCtx(messageId: number, text: string, from = 7): Context {
  const message = { message_id: messageId, date: 0, chat: { id: 1 }, from: { id: from }, text };
  return { chat: { id: 1 }, from: { id: from }, message } as unknown as Context;
}

describe('album collector', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('lets a message that is no file through at once', async () => {
    const next = vi.fn(async () => {});
    await createAlbumMiddleware()(textCtx(1, 'hello'), next);
    expect(next).toHaveBeenCalledOnce();
  });

  it('lets a file sent alone through once no other has followed it', async () => {
    const next = vi.fn(async () => {});
    const alone = partCtx(1, {}, null);
    const done = createAlbumMiddleware()(alone, next);
    await vi.advanceTimersByTimeAsync(ALBUM_WAIT_MS - 1);
    expect(next).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(next).toHaveBeenCalledOnce();
    expect(albumParts(alone.message)).toBeUndefined();
  });

  it('hands on the first part carrying the others', async () => {
    const collect = createAlbumMiddleware();
    const next = vi.fn(async () => {});
    const first = partCtx(1);

    const done = collect(first, next);
    await collect(partCtx(2), next);
    await vi.advanceTimersByTimeAsync(ALBUM_WAIT_MS / 2);
    await collect(partCtx(3), next);
    // The wait starts over with each part.
    await vi.advanceTimersByTimeAsync(ALBUM_WAIT_MS - 1);
    expect(next).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(next).toHaveBeenCalledOnce();
    expect(albumParts(first.message)?.map((m) => m.message_id)).toEqual([2, 3]);
  });

  it('gathers files sent together without "Group items", the comment on the last', async () => {
    const collect = createAlbumMiddleware();
    const next = vi.fn(async () => {});
    const first = partCtx(1, {}, null);
    const last = partCtx(2, { photo: [{ file_id: 'p', file_unique_id: 'p', width: 1, height: 1 }], document: undefined, caption: 'compare these' }, null);

    const done = collect(first, next);
    await collect(last, next);
    await vi.advanceTimersByTimeAsync(ALBUM_WAIT_MS);
    await done;

    expect(next).toHaveBeenCalledOnce();
    expect(albumParts(first.message)?.map((m) => [m.message_id, m.caption])).toEqual([[2, 'compare these']]);
  });

  it('leaves the caption on the file it was typed on', async () => {
    const collect = createAlbumMiddleware();
    const next = vi.fn(async () => {});
    const first = partCtx(1);
    const second = partCtx(2, { caption: '@bot compare these', caption_entities: [{ type: 'mention', offset: 0, length: 4 }] });

    const done = collect(first, next);
    await collect(second, next);
    await vi.advanceTimersByTimeAsync(ALBUM_WAIT_MS);
    await done;

    expect(albumParts(first.message)?.map((m) => m.caption)).toEqual(['@bot compare these']);
    expect(first.message!.caption).toBeUndefined();
  });

  it('takes the groups one send was split into as one', async () => {
    const collect = createAlbumMiddleware();
    const next = vi.fn(async () => {});
    const a = partCtx(1, {}, 'a');
    const b = partCtx(2, {}, 'b');

    const done = collect(a, next);
    await collect(b, next);
    await vi.advanceTimersByTimeAsync(ALBUM_WAIT_MS);
    await done;

    expect(next).toHaveBeenCalledOnce();
    expect(albumParts(a.message)?.map((m) => m.message_id)).toEqual([2]);
  });

  it('keeps the files of different senders, and of different threads, apart', async () => {
    const collect = createAlbumMiddleware();
    const next = vi.fn(async () => {});
    const mine = partCtx(1, {}, null, 7);
    const theirs = partCtx(2, {}, null, 8);
    const elsewhere = partCtx(3, { is_topic_message: true, message_thread_id: 5 }, null, 7);

    const done = [collect(mine, next), collect(theirs, next), collect(elsewhere, next)];
    await vi.advanceTimersByTimeAsync(ALBUM_WAIT_MS);
    await Promise.all(done);

    expect(next).toHaveBeenCalledTimes(3);
    for (const ctx of [mine, theirs, elsewhere]) expect(albumParts(ctx.message)).toBeUndefined();
  });

  it('sends the files held on ahead of whatever else their sender sends', async () => {
    const collect = createAlbumMiddleware();
    const order: number[] = [];
    const next = (id: number) => async () => { order.push(id); };
    const file = partCtx(1, {}, null);

    const done = collect(file, next(1));
    const text = collect(textCtx(2, 'and another thing'), next(2));
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([done, text]);

    expect(order).toEqual([1, 2]);
    // The wait is over: a file now starts a lot of its own.
    const later = partCtx(3, {}, null);
    const laterDone = collect(later, next(3));
    await vi.advanceTimersByTimeAsync(ALBUM_WAIT_MS);
    await laterDone;
    expect(order).toEqual([1, 2, 3]);
    expect(albumParts(file.message)).toBeUndefined();
  });

  it('keeps the order of what arrives at once behind the files', async () => {
    const collect = createAlbumMiddleware();
    const order: number[] = [];
    const next = (id: number) => async () => { order.push(id); };

    const all = [
      collect(partCtx(1), next(1)),
      collect(partCtx(2), next(2)),
      collect(textCtx(3, '/clear'), next(3)),
      collect(textCtx(4, 'and now this'), next(4)),
      collect(partCtx(5), next(5)),
    ];
    await vi.advanceTimersByTimeAsync(ALBUM_WAIT_MS);
    await Promise.all(all);
    expect(order).toEqual([1, 3, 4, 5]);
  });

  it("doesn't take files for one lot that were sent apart, though they get here at once", async () => {
    const collect = createAlbumMiddleware();
    const next = vi.fn(async () => {});
    const [first, second] = [partCtx(1), partCtx(2, { date: 60 })];

    const done = [collect(first, next), collect(second, next)];
    await vi.advanceTimersByTimeAsync(ALBUM_WAIT_MS);
    await Promise.all(done);

    expect(next).toHaveBeenCalledTimes(2);
    for (const ctx of [first, second]) expect(albumParts(ctx.message)).toBeUndefined();
  });

  it('lets the files go when their sender taps something, which goes behind them', async () => {
    const collect = createAlbumMiddleware();
    const order: string[] = [];
    const tap = { chat: { id: 1 }, from: { id: 7 }, callbackQuery: { data: 'x' }, update: {} } as unknown as Context;

    const done = [collect(partCtx(1), async () => { order.push('file'); }), collect(tap, async () => { order.push('tap'); })];
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(done);

    expect(order).toEqual(['file', 'tap']);
  });

  it('sends a gathered album on at once when it comes back through', async () => {
    const next = vi.fn(async () => {});
    const replayed = partCtx(1, { album: [{ message_id: 2 }] } as Partial<Message>);
    markSecondPass(replayed.update);
    await createAlbumMiddleware()(replayed, next);
    expect(next).toHaveBeenCalledOnce();
  });
});

describe('albumPrompt', () => {
  it('lists every file, with the caption once', () => {
    const prompt = albumPrompt([
      { name: 'Photo', kind: 'image', path: '/up/a.jpg' },
      { name: 'Photo', kind: 'image', path: '/up/b.png', caption: 'the old one' },
      { name: 'spec.pdf', kind: 'file', path: '/up/spec.pdf' },
      { name: 'clip.mp4', skipped: "video isn't supported" },
    ], 'which matches the spec?');

    expect(prompt).toBe([
      'User sent 4 files together.',
      '1. Photo, saved at: /up/a.jpg',
      '2. Photo, saved at: /up/b.png',
      '   With its own caption: "the old one"',
      '3. spec.pdf, saved at: /up/spec.pdf',
      "4. clip.mp4, not available: video isn't supported",
      'Caption: "which matches the spec?"',
      'The images are attached as vision input — you can see them directly. Use the Read tool for the other files. For PDFs use Read with `pages` for large files.',
      'They were sent as one message, so take them together. If the caption includes a question or request, answer it. Otherwise say briefly what they are and ask what they want done with them.',
    ].join('\n'));
  });

  it('asks for Read alone when there are no images', () => {
    const prompt = albumPrompt([
      { name: 'a.txt', kind: 'file', path: '/up/a.txt' },
      { name: 'b.txt', kind: 'file', path: '/up/b.txt' },
    ], undefined);
    expect(prompt).toContain('Caption: (none)\nUse the Read tool to read their contents.');
  });

  it('shows up in the prompt lists as the files and the caption', () => {
    const prompt = albumPrompt([
      { name: 'Photo', kind: 'image', path: '/up/a.jpg' },
      { name: 'Photo', kind: 'image', path: '/up/b.jpg' },
    ], 'spot the difference');
    expect(summarizeUserPrompt(prompt)).toBe('📎 2 files — spot the difference');
  });
});
