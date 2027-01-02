/** The copies of what the bot sends as a file, for the web app. */

import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { InputFile } from 'grammy';
import { CHAT, HOME, callsTo, now, restart, useWholeBot } from '../helpers/whole-bot.js';

useWholeBot();

const KEY = String(CHAT);
const feed = async () => (await import('../../src/telegram/chat-feed.js')).feedOf(KEY).filter(({ file }) => file);
const folder = () => path.join(HOME, '.telecoder', fs.readdirSync(path.join(HOME, '.telecoder')).find((name) => name.startsWith('chat-files-'))!);
const copies = () => fs.readdirSync(folder()).sort();
const sendFile = (name: string, text = name, extra = {}) => now.bot.api.sendDocument(CHAT, new InputFile(Buffer.from(text), name), extra);

describe('a file the bot sends', () => {
  it('is kept as it was for as long as its entry is, for its owner only', async () => {
    await sendFile('a.txt', 'one', { caption: 'Here' });
    await sendFile('b.txt', 'two');
    const [a, b] = await feed();
    expect(a).toMatchObject({ kind: 'said', text: 'Here', file: { name: 'a.txt', size: 3, id: expect.stringMatching(/^[0-9a-f]{32}$/) } });
    expect(b!.text).toBe('');
    expect(fs.readFileSync(path.join(folder(), a!.file!.id!), 'utf8')).toBe('one');
    expect(fs.statSync(folder()).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(folder(), a!.file!.id!)).mode & 0o777).toBe(0o600);
    expect(callsTo('sendDocument')).toHaveLength(2);
    await now.bot.api.deleteMessage(CHAT, a!.id);
    expect(copies()).toEqual([b!.file!.id]);
  });

  it('leaves nothing behind when a crash came between the copy and its entry', async () => {
    await sendFile('a.txt');
    fs.writeFileSync(path.join(folder(), 'f'.repeat(32)), 'left');
    await restart();
    await sendFile('b.txt');
    expect(copies()).toEqual((await feed()).map(({ file }) => file!.id).sort());
    expect(copies()).toHaveLength(2);
  });

  it('makes room for new ones by letting go of the oldest copies', async () => {
    const { addToFeed, keepFile } = await import('../../src/telegram/chat-feed.js');
    const add = async (name: string, size: number) => addToFeed({
      kind: 'said', sessionKey: KEY, chatId: CHAT, text: '', rows: [], file: { ...await keepFile(name, Buffer.from(name)), size },
    });
    await add('old', 300 * 1024 * 1024);
    await add('new', 300 * 1024 * 1024);
    expect((await feed()).map(({ file }) => [file!.name, file!.id !== undefined])).toEqual([['old', false], ['new', true]]);
    expect(copies()).toHaveLength(1);
    for (let i = 0; i < 150; i++) addToFeed({ kind: 'said', sessionKey: KEY, chatId: CHAT, text: `${i}`, rows: [] });
    expect(copies()).toEqual([]);
  });

  it('still goes to Telegram without a copy, and nowhere when only the app has the thread', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const write = vi.spyOn(fs.promises, 'writeFile').mockRejectedValue(new Error('disk full'));
    try {
      await sendFile('a.txt');
      expect((await feed())[0]!.file).toEqual({ name: 'a.txt' });
      expect(callsTo('sendDocument')).toHaveLength(1);
      const { makeOwnThread } = await import('../../src/telegram/own-threads.js');
      await expect(sendFile('b.txt', 'b', { message_thread_id: makeOwnThread(CHAT) })).rejects.toThrow('disk full');
    } finally {
      write.mockRestore();
    }
    expect(await feed()).toHaveLength(1);
  });
});
