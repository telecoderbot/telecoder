import { describe, expect, it } from 'vitest';
import { ACTION_NAMES, DEFAULT_KEYS } from '../../src/web/app/actions.js';
import { applyItems, prependItems } from '../../src/web/app/conversation.js';
import { clock } from '../../src/web/app/dom.js';
import { Drafts, DRAFTS } from '../../src/web/app/drafts.js';
import { findWords } from '../../src/web/app/find-words.js';
import { bind, isForBox, isTyping, namesOf, normalizeKeys, showKeys } from '../../src/web/app/keys.js';
import { describeNew, newThreadIn, projectOfNew, threadLike } from '../../src/web/app/new-thread.js';
import { describePending, Pending } from '../../src/web/app/pending.js';
import { abbreviate, colourProjects, nameProjects, projectsOf } from '../../src/web/app/projects.js';
import { describeState, isWorking, orderThreads, searchThreads, wantYou } from '../../src/web/app/search.js';
import { findCommands, typedCommand } from '../../src/web/app/slash-commands.js';
import type { Item, ItemsMessage, ThreadInfo } from '../../src/web/protocol.js';

describe('the time of what you sent', () => {
  it('has the day in front only when that is not today', () => {
    const now = new Date(2026, 11, 2, 0, 5).getTime();
    expect(clock(new Date(2026, 11, 2, 0, 1).getTime(), now)).toMatch(/^\D*(?:12|0?0|24):01\D*$/);
    expect(clock(new Date(2026, 11, 1, 23, 58).getTime(), now)).toMatch(/\b1\b.*:58/);
  });
});

describe('finding what a reply asks', () => {
  const found = (text: string, words: string) => {
    const at = findWords(text, words);
    return at && text.slice(at.start, at.end);
  };

  it('finds a quote of the markdown in the text as it is drawn', () => {
    expect(found('Done.Want me to push it to main (see the docs)? Or not.', 'Want me to **push it** to `main` (see [the docs](https://example.com/a1))?')).toBe('Want me to push it to main (see the docs)?');
    expect(found('Your turn:\n  Is it 👍 or not?', '2. Is it 👍  or not')).toBe('Is it 👍 or not?');
  });

  it('takes the last of two, and nothing that is not there or too short to tell', () => {
    expect(findWords('Push it? No: push it?', 'push it?')).toEqual({ start: 13, end: 21 });
    expect(found('Want me to push?', 'Want me to commit?')).toBeUndefined();
    expect(found('So, ok?', 'ok?')).toBeUndefined();
  });
});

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
    ({ key: 'k', conversation: 'c', from, items: [...ids].map(item), promptsBefore: 0, ...extra });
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

  it('knows how many prompts are ahead of what it has, whatever part it is told of', () => {
    const prompt = (id: string): Item => ({ id, kind: 'prompt', html: id });
    // Two of the three it has are prompts, and a copy from an older app doesn't say what was before.
    const kept = { id: 'c', from: 10, items: [prompt('a'), item('b'), prompt('c')] };
    expect(applyItems(kept, message(13, 'd', { promptsBefore: 7 }))).toMatchObject({ from: 10, promptsBefore: 5 });
    expect(applyItems(kept, message(12, 'd', { promptsBefore: 6 }))).toMatchObject({ from: 10, promptsBefore: 5 });
    expect(applyItems(kept, message(50, 'z', { promptsBefore: 20, reset: true }))).toMatchObject({ from: 50, promptsBefore: 20 });
    expect(prependItems(kept, message(8, 'yz', { promptsBefore: 4 }))).toMatchObject({ from: 8, promptsBefore: 4 });
  });

  it('puts older items in front only where they join up', () => {
    expect(prependItems(have, message(8, 'yz'))).toMatchObject({ from: 8, items: [{ id: 'y' }, { id: 'z' }, { id: 'a' }, { id: 'b' }, { id: 'c' }] });
    expect(prependItems(have, message(7, 'yz'))).toBe(have);
  });
});

const thread = (name: string, extra: Partial<ThreadInfo> = {}): ThreadInfo => ({
  key: name, name, project: 'mealplan', projectPath: '/w', botId: '1', bot: 'TeleCoder', state: 'idle', lastActivity: 0, prompt: '', reply: '', ...extra,
});

describe('a new thread', () => {
  const there = (key: string, extra: Partial<ThreadInfo> = {}) => thread(key, { projectPath: '/w:x', ...extra });
  const threads = [there('1/5:10', { lastActivity: 9 }), there('2/5:10', { lastActivity: 5 }), there('2/5:11', { lastActivity: 20, deleted: true }), there('3/-7:1', { lastActivity: 30 }), thread('4/5:1', { projectPath: '/other', lastActivity: 40 })];

  it('is with the bot of the thread you were in, or else of the one used last there', () => {
    const like = (open?: string) => {
      const key = newThreadIn('/w:x', threads, open, 7);
      expect(projectOfNew(key)).toBe('/w:x');
      return threadLike(threads, key)?.key;
    };
    expect([like('2/5:10'), like('2/5:11'), like(newThreadIn('/w:x', threads, '2/5:10', 6)), like(), like('3/-7:1'), like('4/5:1')])
      .toEqual(['2/5:10', '2/5:10', '2/5:10', '1/5:10', '1/5:10', '1/5:10']);
    expect(threadLike(threads, 'new:/w:x')?.key).toBe('1/5:10');
    expect([projectOfNew('new:/w:x'), projectOfNew('1/5:10'), threadLike(threads, newThreadIn('/gone', threads, undefined))]).toEqual(['/w:x', undefined, undefined]);
  });

  it('goes by what you wrote in it', () => {
    const key = newThreadIn('/w:x', threads, undefined, 7);
    expect(describeNew(key, threads, '', [])).toMatchObject({ name: 'New thread', lastActivity: 7, onItsWay: false });
    expect(describeNew(key, threads, '\n fix it \nplease', [])).toMatchObject({ name: 'fix it', progress: undefined });
    const sent = { id: 'a', key, text: 'first', state: 'sending', waits: false, after: 0 } as const;
    expect(describeNew(key, threads, 'next', [sent])).toMatchObject({ name: 'first', progress: 'Sending…', onItsWay: true });
    expect(describeNew(key, threads, '', [{ ...sent, state: 'failed', problem: 'No.' }])).toMatchObject({ progress: 'Not sent. No.', onItsWay: false });
  });
});

describe('drafts', () => {
  it('of several tabs don\'t undo each other', () => {
    const kept = new Map<string, string>([[DRAFTS, '{"a":"one","b":"two"}']]);
    const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
    const [here, there] = [new Drafts(storage), new Drafts(storage)];
    here.set('a', 'one more');
    there.set('b', '');
    there.set('c', ' ');
    there.save();
    here.refresh();
    expect([here.get('a'), here.keys()]).toEqual(['one more', ['a']]);
    here.save();
    expect(JSON.parse(kept.get(DRAFTS)!)).toEqual({ a: 'one more', c: ' ' });
    // One that has nothing to add writes nothing, also when it goes after the rest was forgotten.
    here.forget();
    there.save();
    expect(kept.get(DRAFTS)).toBe('{}');
  });
});

describe('projects', () => {
  it('are directories, so two checkouts of one are two, told apart by where they are', () => {
    expect([...nameProjects(['/dev/shop', '/dev/old/shop', '/dev/blog', '/x/old/shop']).values()]).toEqual(['dev/shop', 'dev/old/shop', 'blog', 'x/old/shop']);
    expect(projectsOf([thread('a', { projectPath: '/a/shop' }), thread('b', { projectPath: '/b/shop' }), thread('c', { projectPath: '/a/shop' })])
      .map((project) => project.name)).toEqual(['a/shop', 'b/shop']);
  });

  it('go by the name of the bot that is for them, when that says which one it is', () => {
    const names = (...threads: ThreadInfo[]) => projectsOf(threads).map(({ name, short }) => `${short} ${name}`);
    const jobs = thread('a', { projectPath: '/dev/sjs-ops', projectBot: 'Smart Job Seeker' });
    expect(names(jobs, thread('b', { projectPath: '/dev/blog' }))).toEqual(['Bl blog', 'SJ Smart Job Seeker']);
    expect(names(jobs, thread('b', { projectPath: '/dev/blog', projectBot: 'Smart Job Seeker' }))).toEqual(['Bl blog', 'SO sjs-ops']);
    expect(names(thread('a', { projectPath: '/dev/x', projectBot: 'blog' }), thread('b', { projectPath: '/dev/blog' }))).toEqual(['Bl blog', 'X x']);
    expect(searchThreads([jobs], 'job seeker')).toEqual([jobs]);
    expect(searchThreads([jobs], 'mealplan')).toEqual([jobs]);
  });

  it('have two letters and a colour of their own', () => {
    expect(['telecoder', 'sjs-ops', 'agent-browser', 'a/myShop', 'x', '.dotfiles', '3d_print', '--'].map(abbreviate))
      .toEqual(['Te', 'SO', 'AB', 'MS', 'X', 'Do', '3P', '?']);
    const paths = Array.from({ length: 12 }, (_, i) => `/dev/project-${i}`);
    expect(new Set(colourProjects(paths).values()).size).toBe(12);
    expect(colourProjects([...paths].reverse())).toEqual(new Map([...colourProjects(paths)]));
    expect(colourProjects([...paths, '/z']).size).toBe(13);
  });

  it('say what goes on in them', () => {
    const [blog, shop] = projectsOf([
      thread('a', { projectPath: '/shop', state: 'asks' }), thread('b', { projectPath: '/shop', state: 'waiting' }), thread('c', { projectPath: '/blog', state: 'working' }),
      thread('d', { projectPath: '/blog', state: 'open' }),
    ]);
    expect(blog).toMatchObject({ name: 'blog', needsYou: 0, stopped: false, working: true });
    expect(shop).toMatchObject({ name: 'shop', needsYou: 2, stopped: true, working: false });
  });

  it('go by their latest activity, a question from Claude included, and then by name', () => {
    const paths = (...threads: ThreadInfo[]) => projectsOf(threads).map((project) => project.path);
    const threads = [
      thread('a', { projectPath: '/a', lastActivity: 5 }), thread('b1', { projectPath: '/b', lastActivity: 1 }), thread('b2', { projectPath: '/b', lastActivity: 9 }),
      thread('c', { projectPath: '/c', lastActivity: 5 }), thread('d', { projectPath: '/d', lastActivity: 20, deleted: true }),
    ];
    expect(paths(...threads)).toEqual(['/b', '/a', '/c', '/d']);
    expect(paths(...threads, thread('c2', { projectPath: '/c', lastActivity: 2, state: 'waiting', since: 10 }))).toEqual(['/c', '/b', '/a', '/d']);
  });
});

describe('threads in the list', () => {
  const names = (threads: ThreadInfo[]) => threads.map((t) => t.name);

  it('finds every word anywhere, names first', () => {
    const threads = [
      thread('Login page', { reply: 'the café menu is done', lastActivity: 9 }), thread('Café menu'), thread('Other', { prompt: 'menu' }),
    ];
    expect(names(searchThreads(threads, 'menu cafe'))).toEqual(['Café menu', 'Login page']);
    expect(names(searchThreads(threads, 'MEALPLAN menu'))).toEqual(['Café menu', 'Login page', 'Other']);
    expect(searchThreads(threads, 'nothing')).toEqual([]);
  });

  it('puts the threads that wait on top, the longest wait first, and then the latest activity', () => {
    expect(names(orderThreads([
      thread('old', { lastActivity: 1 }), thread('new', { lastActivity: 9 }),
      thread('w2', { state: 'waiting', since: 5 }), thread('w1', { state: 'waiting', since: 3 }),
    ]))).toEqual(['w1', 'w2', 'new', 'old']);
  });

  it('knows which want something from you, the ones that are stuck without it first', () => {
    expect(names(wantYou([
      thread('asked', { state: 'asks', lastActivity: 9 }), thread('stuck', { state: 'waiting', since: 5 }), thread('stuck longest', { state: 'waiting', since: 3 }), thread('done', { state: 'done' }),
      thread('gone', { state: 'asks', deleted: true }),
    ]))).toEqual(['stuck longest', 'stuck', 'asked']);
    expect(describeState({ state: 'waiting', detail: 'question' })).toBe('Waits on you: question');
    expect(describeState({ state: 'done' })).toBe('Finished');
    expect(describeState({ state: 'idle' })).toBe('');
  });

  it('counts a question you put off no longer, and keeps it in its place by time', () => {
    const later = [thread('stuck', { state: 'waiting', detail: 'question', since: 3, lastActivity: 1, putOff: true }), thread('asked', { state: 'asks', lastActivity: 2, putOff: true })];
    const all = [...later, thread('new', { lastActivity: 9 }), thread('waits', { state: 'waiting', since: 5 })];
    expect(wantYou(all).map(({ name }) => name)).toEqual(['waits']);
    expect(orderThreads(all).map(({ name }) => name)).toEqual(['waits', 'new', 'asked', 'stuck']);
    expect(later.map(describeState)).toEqual(['For later: question', 'For later']);
    expect(projectsOf(later)[0]).toMatchObject({ needsYou: 0, stopped: false });
  });

  it('says that there is a question and that something still runs', () => {
    const asks = thread('a', { state: 'asks', meanwhile: 'background task' });
    const missed = thread('b', { state: 'waiting', detail: 'question, timed out', meanwhile: 'working' });
    expect(describeState(asks)).toBe('Asked you something · background task');
    expect(describeState(missed)).toBe('Waits on you: question, timed out · still working');
    expect([asks, missed, thread('c', { state: 'asks' })].map(isWorking)).toEqual([false, true, false]);
    expect(projectsOf([asks])[0]).toMatchObject({ needsYou: 1, stopped: false, working: true });
  });
});

describe('the message box', () => {
  it('keeps what is for typing, and leaves the rest to the thread', () => {
    const plain = (key: string) => ({ key });
    for (const key of ['a', ' ', 'ArrowLeft', 'Backspace', '?', 'Tab']) expect(isForBox(plain(key), true)).toBe(true);
    for (const key of ['Enter', 'PageUp', 'PageDown', 'F1', 'Escape']) expect(isForBox(plain(key), false)).toBe(false);
    for (const key of ['ArrowUp', 'ArrowDown', 'Home', 'End']) {
      expect([isForBox(plain(key), true), isForBox(plain(key), false)]).toEqual([false, true]);
      expect(isForBox({ key, shiftKey: true }, false)).toBe(true);
    }
    expect(isForBox({ key: 'Home', ctrlKey: true }, false)).toBe(true);
    expect(isForBox({ key: 'ArrowDown', altKey: true }, false)).toBe(false);
    expect(isForBox({ key: '@', ctrlKey: true, altKey: true }, false, true)).toBe(true);
  });
});

describe('messages on their way', () => {
  const prompt = (id: string, html: string): Item => ({ id, kind: 'prompt', html });
  const make = () => new Pending(() => {}, (html) => html);
  const texts = (pending: Pending) => pending.of('k').map(({ text }) => text);

  it('go once the conversation has them, not for an older one with the same words', () => {
    const pending = make();
    const before = { id: 'c', from: 10, items: [prompt('1', 'yeah')] };
    pending.add('k', 'yeah', before, false);
    pending.arrived('k', before);
    expect(texts(pending)).toEqual(['yeah']);
    pending.arrived('k', { ...before, items: [...before.items, { id: 'r', kind: 'reply', html: 'yeah' }] });
    expect(texts(pending)).toEqual(['yeah']);
    pending.arrived('k', { ...before, items: [...before.items, prompt('2', 'yeah')] });
    expect(texts(pending)).toEqual([]);
  });

  it('are told apart when Claude got several in one go', () => {
    const pending = make();
    for (const text of ['one', 'two\n words', 'one', 'on']) pending.add('k', text, undefined, true);
    pending.arrived('k', { id: 'c', from: 0, items: [prompt('1', 'one\n\ntwo words')] });
    expect(texts(pending)).toEqual(['one', 'on']);
  });

  it('say how it is going', () => {
    const pending = make();
    const id = pending.add('k', 'x', undefined, true);
    const says = () => describePending(pending.of('k')[0]!);
    expect(says()).toBe('Sending…');
    pending.sent(id, 'prompt');
    expect(says()).toBe('Claude gets it at its next step');
    pending.failed(id, 'No connection');
    expect(says()).toBe('Not sent. No connection');
    pending.retry(id);
    pending.sent(id, 'command');
    expect(says()).toBe('The bot has it');
  });
});

describe('slash commands', () => {
  it('are typed at the very start, and a path is none', () => {
    expect(typedCommand('/', 1)).toEqual({ name: '', end: 1 });
    expect(typedCommand('/mod', 4)).toEqual({ name: 'mod', end: 4 });
    expect(typedCommand('/model opus', 3)).toEqual({ name: 'mo', end: 6 });
    expect(typedCommand('/my-plugin:a-skill\nmore', 18)).toEqual({ name: 'my-plugin:a-skill', end: 18 });
    for (const [text, cursor] of [['/model ', 7], ['/model', 0], ['/home/rik', 5], ['see /model', 10], [' /model', 7], ['', 0]] as const) {
      expect(typedCommand(text, cursor)).toBeUndefined();
    }
  });

  it('are found by name, alias and what they do, the likeliest first', () => {
    const commands = [
      { name: 'model', description: 'Switch AI model' }, { name: 'mode', description: 'How much Claude asks' },
      { name: 'clear', description: 'Start a new conversation', aliases: ['reset', 'new'] }, { name: 'shells', description: 'List & kill background shells' },
      { name: 'threadkeep' }, { name: 'ctx:mode-check' }, { name: 'resume', description: 'Resume a session' },
    ];
    const names = (typed: string) => findCommands(commands, typed).map(({ name, starts }) => (starts ? `${name}!` : name));
    expect(names('')).toEqual(commands.map(({ name }) => name));
    expect(names('mod')).toEqual(['model!', 'mode!', 'ctx:mode-check']);
    expect(names('mode')).toEqual(['mode!', 'model!', 'ctx:mode-check']);
    expect(names('MODEL')).toEqual(['model!']);
    expect(names('res')).toEqual(['resume!', 'reset!']);
    expect(findCommands(commands, 'res')[1]!.command.name).toBe('clear');
    // Not marked, so Enter doesn't send it.
    expect(names('kill')).toEqual(['shells']);
    expect(names('keep')).toEqual(['threadkeep']);
    expect(names('ki')).toEqual([]);
    expect(names('nothing')).toEqual([]);
  });
});
