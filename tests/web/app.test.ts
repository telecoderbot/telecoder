import { describe, expect, it } from 'vitest';
import { ACTION_NAMES, DEFAULT_KEYS } from '../../src/web/app/actions.js';
import { applyItems, prependItems } from '../../src/web/app/conversation.js';
import { bind, isTyping, namesOf, normalizeKeys, showKeys } from '../../src/web/app/keys.js';
import { orderThreads, searchThreads } from '../../src/web/app/search.js';
import type { Item, ItemsMessage, ThreadInfo } from '../../src/web/protocol.js';

describe('keys', () => {
  it('reads shortcuts however they are written', () => {
    expect(normalizeKeys('Shift+Ctrl+Tab')).toBe('ctrl+shift+tab');
    expect(normalizeKeys('ctrl+pgdown')).toBe('ctrl+pagedown');
    expect(normalizeKeys('shift+?')).toBe('?');
    expect(normalizeKeys('ctrl++')).toBe('ctrl++');
    expect(normalizeKeys('F5')).toBe('f5');
    for (const wrong of ['', 'ctrl', 'hyper+a', 'ctrl+nokey']) expect(normalizeKeys(wrong)).toBeUndefined();
  });

  it('names key presses the same way', () => {
    expect(namesOf({ key: 'Tab', ctrlKey: true, altKey: true, shiftKey: true })).toEqual(['ctrl+alt+shift+tab']);
    expect(namesOf({ key: 'K', code: 'KeyK', ctrlKey: true, shiftKey: true })).toEqual(['ctrl+shift+k']);
    expect(namesOf({ key: '?', code: 'Slash', shiftKey: true })).toEqual(['?']);
    expect(namesOf({ key: ' ', shiftKey: true })).toEqual(['shift+space']);
    expect(namesOf({ key: 'Control', ctrlKey: true })).toEqual([]);
    // By its place when alt makes it type something else, but never against the layout.
    expect(namesOf({ key: '∑', code: 'KeyW', altKey: true })).toContain('alt+w');
    expect(namesOf({ key: 'o', code: 'KeyS', ctrlKey: true })).toEqual(['ctrl+o']);
  });

  it('leaves typing alone', () => {
    expect(isTyping({ key: 'j' })).toBe(true);
    expect(isTyping({ key: 'j', ctrlKey: true })).toBe(false);
    expect(isTyping({ key: '@', ctrlKey: true, altKey: true }, true)).toBe(true);
    expect(isTyping({ key: 'F1' })).toBe(false);
  });

  it('puts the user\'s shortcuts on top of the defaults', () => {
    const { commands, problems } = bind(DEFAULT_KEYS, [
      { command: 'next_waiting', keys: 'ctrl+j' }, { command: null, keys: 'Ctrl+B' }, { command: 'fly', keys: 'f2' }, { command: 'search', keys: 'nokey' },
    ]);
    expect(commands.get('ctrl+j')).toBe('next_waiting');
    expect(commands.get('alt+w')).toBe('next_waiting');
    expect(commands.has('ctrl+b')).toBe(false);
    expect(problems).toEqual(['"fly" isn\'t a command', '"nokey" isn\'t a key']);
  });

  it('has a valid default for every action, and no key twice', () => {
    const all = ACTION_NAMES.flatMap((name) => DEFAULT_KEYS[name]!);
    expect(all.map(normalizeKeys)).toEqual(all);
    expect(new Set(all).size).toBe(all.length);
    expect(ACTION_NAMES.every((name) => DEFAULT_KEYS[name]!.length > 0)).toBe(true);
  });

  it('writes them for people', () => {
    expect(showKeys('ctrl+alt+tab')).toBe('Ctrl Alt Tab');
    expect(showKeys('ctrl++')).toBe('Ctrl +');
  });
});

describe('conversation', () => {
  const item = (id: string): Item => ({ id, kind: 'reply', html: id });
  const message = (from: number, ids: string, extra: Partial<ItemsMessage> = {}): ItemsMessage =>
    ({ key: 'k', conversation: 'c', from, items: [...ids].map(item), ...extra });
  const have = { id: 'c', from: 10, items: [...'abc'].map(item) };
  const ids = (applied: ReturnType<typeof applyItems>) => (applied === 'gap' ? 'gap' : applied.items.map((i) => i.id).join(''));

  it('replaces from where a message starts', () => {
    expect(ids(applyItems(have, message(13, 'de')))).toBe('abcde');
    expect(ids(applyItems(have, message(12, 'Cd')))).toBe('abCd');
    expect(ids(applyItems(have, message(11, 'x')))).toBe('ax');
  });

  it('notices what it missed', () => {
    expect(applyItems(have, message(14, 'e'))).toBe('gap');
    expect(applyItems(have, message(13, 'd', { conversation: 'other' }))).toBe('gap');
    expect(applyItems(undefined, message(3, 'd'))).toBe('gap');
  });

  it('starts over when told to, or when what changed is before what it has', () => {
    expect(applyItems(have, message(50, 'z', { reset: true }))).toMatchObject({ from: 50, items: [{ id: 'z' }] });
    expect(applyItems(have, message(4, 'xy'))).toMatchObject({ from: 4, items: [{ id: 'x' }, { id: 'y' }] });
  });

  it('puts older items in front only where they join up', () => {
    expect(prependItems(have, message(8, 'yz'))).toMatchObject({ from: 8, items: [{ id: 'y' }, { id: 'z' }, { id: 'a' }, { id: 'b' }, { id: 'c' }] });
    expect(prependItems(have, message(7, 'yz'))).toBe(have);
  });
});

describe('threads in the list', () => {
  const thread = (name: string, extra: Partial<ThreadInfo> = {}): ThreadInfo => ({
    key: name, name, project: 'mealplan', projectPath: '/w', botId: '1', bot: 'TeleCoder', state: 'idle', lastActivity: 0, prompt: '', reply: '', ...extra,
  });
  const names = (threads: ThreadInfo[]) => threads.map((t) => t.name);

  it('finds every word anywhere, names first', () => {
    const threads = [
      thread('Login page', { reply: 'the café menu is done', lastActivity: 9 }), thread('Café menu'), thread('Other', { prompt: 'menu' }),
    ];
    expect(names(searchThreads(threads, 'menu cafe'))).toEqual(['Café menu', 'Login page']);
    expect(names(searchThreads(threads, 'MEALPLAN menu'))).toEqual(['Café menu', 'Login page', 'Other']);
    expect(searchThreads(threads, 'nothing')).toEqual([]);
  });

  it('puts the threads that wait on top, the longest wait first', () => {
    expect(names(orderThreads([
      thread('old', { lastActivity: 1 }), thread('new', { lastActivity: 9 }),
      thread('w2', { state: 'waiting', since: 5 }), thread('w1', { state: 'waiting', since: 3 }),
    ]))).toEqual(['w1', 'w2', 'new', 'old']);
  });
});
