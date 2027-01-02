import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { FeedEntry } from '../../src/telegram/chat-feed-file.js';
import { ThreadFeed } from '../../src/web/thread-feed.js';
import { Transcript } from '../../src/web/transcript.js';
import { lines, reply, tool, user } from './fixture.js';

const files: string[] = [];
afterEach(() => { for (const file of files.splice(0)) fs.rmSync(file, { force: true }); });

const START = Date.parse('2026-12-01T10:00:00Z');
const at = (second: number) => ({ timestamp: new Date(START + second * 1000).toISOString() });
let id = 0;
const says = (second: number, text: string, extra: Partial<FeedEntry> = {}): FeedEntry =>
  ({ id: ++id, kind: 'said', sessionKey: '5:1', chatId: 5, at: START + second * 1000, text, rows: [], ...extra });

/** A thread, followed as the app does: only through what it is told of changes. */
async function follow(records: object[], said: FeedEntry[]) {
  const file = path.join(os.tmpdir(), `telecoder-feed-${process.pid}-${++id}.jsonl`);
  files.push(file);
  fs.writeFileSync(file, lines(records));
  const transcript = new Transcript(file);
  await transcript.refresh();
  const feed = new ThreadFeed(transcript, said);
  const app = feed.items(0);
  const told: number[] = [];
  const take = (from: number | undefined) => {
    if (from === undefined) return;
    told.push(from);
    app.splice(from, Infinity, ...feed.items(from));
  };
  transcript.onChange((from) => take(feed.update({ from })));
  const texts = (items = app) => items.map((item) => item.html?.replace(/<[^>]+>/g, '') ?? `${item.tools!.length} tools`);
  return {
    feed, told, texts,
    say: (...entries: FeedEntry[]) => take(feed.update({ said: entries })),
    add: async (...more: object[]) => { fs.appendFileSync(file, lines(more)); await transcript.refresh(); },
    /** The app has what is there, whatever way it got it. */
    inSync: () => expect(texts()).toEqual(texts(feed.items(0))),
  };
}

describe('a thread with what the bot says in it', () => {
  it('counts the prompts ahead of a part, and not what the bot said', async () => {
    const { feed } = await follow(
      [user('one', at(0)), reply('two', at(10)), user('five', at(40)), reply('six', at(50))],
      [says(20, '/model', { kind: 'command' }), says(20, 'four'), says(60, 'seven')],
    );
    expect(Array.from({ length: feed.length + 1 }, (_, from) => feed.part(from).promptsBefore)).toEqual([0, 1, 1, 1, 1, 2, 2, 2]);
  });

  it('has everything in the order it was said, without what is from before the conversation', async () => {
    const { feed, texts } = await follow(
      [user('one', at(0)), reply('two', at(10)), user('five', at(40)), reply('six', at(50))],
      [says(-5, 'old'), says(20, '/model', { kind: 'command' }), says(20, 'four'), says(60, 'seven')],
    );
    expect(texts()).toEqual(['one', 'two', '/model', 'four', 'five', 'six', 'seven']);
    expect(feed.length).toBe(7);
    for (let from = 0; from <= 7; from++) {
      for (let to = from; to <= 7; to++) expect(texts(feed.items(from, to))).toEqual(texts().slice(from, to));
    }
    expect([0, 3, 4, 7].map((from) => feed.firstSaid(from))).toEqual([2, 3, 6, undefined]);
    expect(feed.items(3, 4)[0]).toMatchObject({ kind: 'said' });
  });

  it('tells only what changed', async () => {
    const thread = await follow([user('one', at(0)), reply('two', at(10))], []);
    const [a, b] = [says(20, 'a'), says(30, 'b', { rows: [[{ text: 'Go', data: 'go:1' }]] })];
    thread.say(a);
    thread.say(a, b);
    thread.inSync();
    expect(thread.told).toEqual([2, 3]);
    // The log was a moment behind.
    await thread.add(tool('Bash', { command: 'x' }), reply('late', at(25)));
    expect(thread.texts()).toEqual(['one', 'two', '1 tools', 'a', 'late', 'b']);
    thread.inSync();
  });

  it('follows edits, what is taken away, and a conversation that grows below it', async () => {
    const thread = await follow([user('one', at(0))], [says(5, 'a'), says(6, 'b')]);
    const [a, b] = [says(5, 'a'), says(6, 'b')];
    thread.say(a, b);
    thread.say(a, { ...b, text: 'B' });
    thread.inSync();
    expect(thread.told.at(-1)).toBe(2);
    thread.say(a);
    thread.inSync();
    expect(thread.told.at(-1)).toBe(2);
    await thread.add(reply('two', at(10)));
    expect(thread.texts()).toEqual(['one', 'a', 'two']);
    expect(thread.told.at(-1)).toBe(2);
    const times = thread.told.length;
    thread.say(a);
    expect(thread.told).toHaveLength(times);
    thread.say();
    expect(thread.texts()).toEqual(['one', 'two']);
    thread.inSync();
  });

  it('is there before the first prompt, and has no buttons to press in a group', () => {
    const feed = new ThreadFeed(undefined, [says(0, 'hello', { chatId: -100, rows: [[{ text: 'Go', data: 'go' }], [{ text: 'Docs', url: 'https://a.b' }]] })]);
    expect(feed.items(0)).toEqual([expect.objectContaining({ kind: 'said', rows: [[{ text: 'Docs', url: 'https://a.b' }]] })]);
  });
});
