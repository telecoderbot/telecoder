import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import {
  NotNowError, setMessageTaker, setPutOffListener, setStatusSource, setTapTaker, setWebThreads, startWatchServer, stopWatchServer, type ThreadStatus, type WebMessage, type WebTap,
} from '../../src/claude/pty-watch.js';
import { createWebServer, isLocalHost, TAIL_ITEMS, type WebServer } from '../../src/web/server.js';
import type { ItemsMessage, ThreadsMessage } from '../../src/web/protocol.js';
import { PutOff } from '../../src/web/put-off.js';
import type { StoredThread } from '../../src/web/threads.js';
import { TOKEN_FILE_NAME, webToken } from '../../src/web/token.js';
import { BOT, PROJECT, makeFixture, reply, user, type Fixture } from './fixture.js';

let fixture: Fixture;
let web: WebServer;
let socketPath: string;
const TOKEN = 'k'.repeat(43);
const threads = [
  { id: 1, title: 'Long', records: Array.from({ length: 200 }, (_, i) => (i % 2 ? reply(`r${i}`) : user(`u${i}`))) },
  { id: 2, title: 'Short', records: [user('hi'), reply('hello')] },
  { id: 3, title: 'Gone', records: [user('old')], deleted: true },
];

const homes = new Map<string, string>();
let shown: Set<string> | undefined;

beforeEach(async () => {
  homes.clear();
  shown = undefined;
  fixture = makeFixture(threads);
  socketPath = path.join(fixture.dir, 'web.sock');
  web = createWebServer({
    appDir: path.join(fixture.dir, 'app'), token: TOKEN, stateDir: fixture.dir, watchDir: path.join(fixture.dir, 'watch'), botNames: () => new Map([[BOT, 'Kitchen']]), shownBots: () => shown, botHomes: () => homes, settleMs: 0, build: 'build-1',
  });
  await new Promise<void>((resolve) => web.server.listen(socketPath, resolve));
});
afterEach(async () => {
  await web.close();
  stopWatchServer();
  setStatusSource(null);
  setMessageTaker(null);
  setTapTaker(null);
  setPutOffListener(null);
  setWebThreads(null);
  fixture.remove();
});

function request(url: string, { method = 'GET', body, headers = {} }: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const sent = http.request({
      socketPath, path: url, method, agent: false,
      headers: { host: 'localhost:8722', authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    }, (response) => {
      let text = '';
      response.on('data', (data) => { text += data; });
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, text }));
    });
    sent.on('error', reject);
    sent.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const post = async <T>(url: string, body: unknown) => JSON.parse((await request(url, { method: 'POST', body })).text) as T;

/** An app's event stream. */
async function listen(client: string) {
  const messages: Array<{ event: string; data: any }> = [];
  let text = '';
  const sent = http.request({ socketPath, path: `/api/events?client=${client}&token=${TOKEN}`, agent: false, headers: { host: 'localhost' } });
  sent.end();
  sent.on('error', () => {});
  const response = await new Promise<http.IncomingMessage>((resolve) => sent.on('response', resolve));
  response.on('error', () => {});
  response.on('data', (data) => {
    text += data;
    const blocks = text.split('\n\n');
    text = blocks.pop()!;
    for (const block of blocks) {
      const [, event, json] = /^event: (.*)\ndata: (.*)$/.exec(block) ?? [];
      if (event) messages.push({ event, data: JSON.parse(json!) });
    }
  });
  const next = async (event: string, matches: (data: any) => boolean = () => true) => {
    for (let i = 0; i < 300; i++) {
      const at = messages.findIndex((message) => message.event === event && matches(message.data));
      if (at !== -1) return messages.splice(at, 1)[0]!.data;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`No ${event}; got ${JSON.stringify(messages).slice(0, 500)}`);
  };
  return { next, messages, close: () => sent.destroy() };
}

const key = (id: number) => `${BOT}/5:${id}`;

describe('the web server', () => {
  it('answers only to localhost, and gives data only to its own pages', async () => {
    expect(['localhost', 'localhost:8722', '127.0.0.1:1', '[::1]:80'].every(isLocalHost)).toBe(true);
    expect([undefined, 'evil.example', 'localhost.evil.example', '127.0.0.1.evil.example:80'].some(isLocalHost)).toBe(false);
    expect((await request('/api/events?client=abcdefgh', { headers: { host: 'evil.example:8722' } })).status).toBe(403);
    const open = { method: 'POST', body: { key: key(2) } };
    expect((await request('/api/open', open)).status).toBe(200);
    for (const site of ['cross-site', 'same-site', 'none']) {
      expect((await request('/api/open', { ...open, headers: { 'sec-fetch-site': site } })).status).toBe(403);
    }
    expect((await request('/api/open', { ...open, headers: { 'content-type': 'text/plain' } })).status).toBe(415);
  });

  it('leaves out the threads of a bot that isn\'t one of those to show', async () => {
    shown = new Set(['another']);
    const app = await listen('abcdefgh');
    await app.next('bots');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(JSON.stringify(app.messages)).not.toContain(key(2));
    expect((await request('/api/open', { method: 'POST', body: { key: key(2) } })).status).toBe(404);
    app.close();
    shown = new Set([BOT]);
    const again = await listen('abcdefgi');
    await again.next('threads', (data) => JSON.stringify(data).includes(key(2)));
    again.close();
  });

  it('gives data only to who has the key', async () => {
    const open = { method: 'POST', body: { key: key(2) } };
    const none = await request('/api/open', { ...open, headers: { authorization: '' } });
    expect(none.status).toBe(401);
    expect(none.text).not.toContain('hello');
    for (const authorization of ['Bearer wrong', `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`, TOKEN, `Basic ${TOKEN}`]) {
      expect((await request('/api/open', { ...open, headers: { authorization } })).status).toBe(401);
    }
    // In the address it opens the stream of events and nothing else.
    expect((await request(`/api/open?token=${TOKEN}`, { ...open, headers: { authorization: '' } })).status).toBe(401);
    expect((await request('/api/events?client=abcdefgh&token=wrong', { headers: { authorization: '' } })).status).toBe(401);
    expect((await request('/api/events?client=abcdefgh', { headers: { authorization: '' } })).status).toBe(401);
    // What the app asks to find out whether its key still fits.
    expect((await request('/api/check')).status).toBe(204);
    expect((await request('/api/check', { headers: { authorization: 'Bearer old' } })).status).toBe(401);
  });

  it('keeps one key between runs, in a file only its user can read', () => {
    const token = webToken(fixture.dir);
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(webToken(fixture.dir)).toBe(token);
    const file = path.join(fixture.dir, TOKEN_FILE_NAME);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    // Not a key: a new one takes its place, closed again.
    fs.writeFileSync(file, 'short\n');
    fs.chmodSync(file, 0o644);
    const next = webToken(fixture.dir);
    expect(next).not.toBe(token);
    expect(next).toMatch(/^[\w-]{43}$/);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.rmSync(file);
    expect(webToken(fixture.dir)).not.toBe(next);
  });

  it('serves the app\'s files and nothing else', async () => {
    fs.mkdirSync(path.join(fixture.dir, 'app', 'app'), { recursive: true });
    fs.mkdirSync(path.join(fixture.dir, 'app', 'static'));
    fs.writeFileSync(path.join(fixture.dir, 'app', 'app', 'main.js'), 'js');
    fs.writeFileSync(path.join(fixture.dir, 'app', 'static', 'index.html'), 'page');
    // Without the key too: the page has to load to take the key from its link.
    const page = await request('/', { headers: { authorization: '' } });
    expect(page.text).toBe('page');
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect((await request('/app/main.js')).text).toBe('js');
    for (const url of ['/sessions-700.json', '/app/../../sessions-700.json', '/app/%2e%2e/%2e%2e/sessions-700.json', '/app/main.js.map', '/constructor']) {
      expect((await request(url)).status).toBe(404);
    }
  });

  it('lists the threads, and tells what changes', async () => {
    const app = await listen('client-one');
    const { all } = await app.next('threads') as ThreadsMessage;
    expect(all!.map((thread) => [thread.name, thread.project, thread.bot, thread.deleted ?? false])).toEqual([
      ['Long', 'mealplan', 'Kitchen', false], ['Short', 'mealplan', 'Kitchen', false], ['Gone', 'mealplan', 'Kitchen', true],
    ]);
    fixture.write([threads[0]!, { ...threads[1]!, title: 'Renamed' }]);
    const change = await app.next('threads') as ThreadsMessage;
    expect(change.changed!.map((thread) => thread.name)).toContain('Renamed');
    expect(change.removed).toEqual([key(3)]);
    app.close();
  });

  it('lists a deleted thread with when that was, unless its conversation goes on in another one', async () => {
    fixture.write([threads[0]!, threads[1]!, { ...threads[2]!, deletedAt: 1234 }]);
    const app = await listen('client-one');
    const { all } = await app.next('threads') as ThreadsMessage;
    expect(all!.find((thread) => thread.key === key(3))).toMatchObject({ deleted: true, deletedAt: 1234 });
    fixture.write([threads[0]!, { ...threads[1]!, conversationOf: 3 }, { ...threads[2]!, deletedAt: 1234 }]);
    const { removed } = await app.next('threads') as ThreadsMessage;
    expect(removed).toEqual([key(3)]);
    app.close();
  });

  it('has the bot restore a deleted thread, and passes on why it won\'t', async () => {
    const restore = (body: object) => request('/api/restore', { method: 'POST', body });
    expect((await restore({ key: key(3) })).status).toBe(503);
    setStatusSource({ botId: BOT, read: () => ({ threads: [], unjudged: 0 }), judge: async () => true, details: () => undefined });
    await startWatchServer('kitchen_bot', path.join(fixture.dir, 'watch'));
    const app = await listen('client-one');
    await app.next('threads');
    let problem: string | undefined = 'Its folder is gone: /work/mealplan';
    setWebThreads({
      start: async () => { throw new Error('no'); }, putInTelegram: async () => '',
      restore: async (its) => {
        expect(its).toBe('5:3');
        if (problem) throw new Error(problem);
        // What it is then: a thread that Telegram doesn't have, under the id it had there.
        fs.writeFileSync(path.join(fixture.dir, `own-threads-${BOT}.json`), JSON.stringify({ threads: { '5:3': {} }, messages: {} }));
        fixture.write([threads[0]!, threads[1]!, { ...threads[2]!, deleted: false }]);
      },
    });
    // Once the server has found the bot.
    await vi.waitFor(async () => expect(await restore({ key: key(3) })).toMatchObject({ status: 409, text: problem }), { timeout: 5000 });
    problem = undefined;
    expect((await restore({ key: key(3) })).status).toBe(200);
    const { changed } = await app.next('threads', (data: ThreadsMessage) => Boolean(data.changed?.some((thread) => thread.key === key(3)))) as ThreadsMessage;
    const restored = changed!.find((thread) => thread.key === key(3))!;
    expect(restored.onlyHere).toBe(true);
    expect(restored.deleted).toBeUndefined();
    expect(restored.link).toBeUndefined();
    expect((await restore({})).status).toBe(400);
    app.close();
  });

  it('calls a bot what Telegram calls it', async () => {
    const app = await listen('client-one');
    await app.next('threads');
    fs.writeFileSync(path.join(fixture.dir, `setmyname-lastsent-${BOT}.json`), JSON.stringify({ name: 'Chef' }));
    const { changed } = await app.next('threads', (data: ThreadsMessage) => data.changed !== undefined) as ThreadsMessage;
    expect(new Set(changed!.map((thread) => thread.bot))).toEqual(new Set(['Chef']));
    app.close();
  });

  it('says which bot a project has of its own, if it has one', async () => {
    homes.set(BOT, PROJECT);
    const app = await listen('client-one');
    const { all } = await app.next('threads') as ThreadsMessage;
    expect(all!.map((thread) => thread.projectBot)).toEqual(['Kitchen', 'Kitchen', 'Kitchen']);
    homes.set('701', PROJECT);
    const { changed } = await app.next('threads', (data: ThreadsMessage) => data.changed !== undefined) as ThreadsMessage;
    expect(changed!.map((thread) => thread.projectBot)).toEqual([undefined, undefined, undefined]);
    app.close();
  });

  it('has the picture of a bot for its project, and hears of a new one', async () => {
    homes.set(BOT, PROJECT);
    const file = path.join(fixture.dir, `bot-photo-${BOT}.json`);
    fs.writeFileSync(file, JSON.stringify({ id: 'one', jpeg: 'AAAA' }));
    const app = await listen('client-one');
    expect(await app.next('icons')).toEqual({ [PROJECT]: 'data:image/jpeg;base64,AAAA' });
    fs.writeFileSync(file, JSON.stringify({ id: 'two', jpeg: 'BBBBBBBB' }));
    expect(await app.next('icons', (icons) => icons[PROJECT] !== 'data:image/jpeg;base64,AAAA')).toEqual({ [PROJECT]: 'data:image/jpeg;base64,BBBBBBBB' });
    fs.writeFileSync(file, JSON.stringify({ id: 'three', jpeg: '");color:red' }));
    expect(await app.next('icons')).toEqual({});
    app.close();
  });

  it('goes by the last message in a thread, when that is after the start of its turn', async () => {
    const app = await listen('client-one');
    const { all } = await app.next('threads') as ThreadsMessage;
    const before = all!.find((thread) => thread.key === key(1))!.lastActivity;
    const last = Date.now();
    fs.writeFileSync(path.join(fixture.dir, `thread-activity-${BOT}.json`), JSON.stringify({ threads: { '5:2': last, '5:1': before - 1000 } }));
    const { changed } = await app.next('threads', (data: ThreadsMessage) => data.changed !== undefined) as ThreadsMessage;
    expect(changed!.map((thread) => [thread.key, thread.lastActivity])).toEqual([[key(2), last]]);
    app.close();
  });

  it('opens a thread at its end, and gives the rest when asked', async () => {
    const opened = await post<ItemsMessage>('/api/open', { key: key(1) });
    expect(opened).toMatchObject({ from: 200 - TAIL_ITEMS, reset: true });
    expect(opened.items).toHaveLength(TAIL_ITEMS);
    const older = await post<ItemsMessage>('/api/older', { key: key(1), conversation: opened.conversation, before: opened.from, limit: 30 });
    expect(older.from).toBe(50);
    expect(older.items).toHaveLength(30);
    const prompts = (items: ItemsMessage['items']) => items.filter((item) => item.kind === 'prompt').length;
    expect(older.promptsBefore).toBeGreaterThan(0);
    expect(opened.promptsBefore).toBe(older.promptsBefore + prompts(older.items));
    // With the last item in hand, only that one and what follows come back.
    const again = await post<ItemsMessage>('/api/open', { key: key(1), conversation: opened.conversation, last: 199, lastId: opened.items.at(-1)!.id });
    expect(again).toMatchObject({ from: 199 });
    expect(again.reset).toBeUndefined();
    expect((await request('/api/open', { method: 'POST', body: { key: `${BOT}/../x` } })).status).toBe(404);
  });

  it('sends what is added to the open thread, and only to who has it open', async () => {
    const [a, b] = [await listen('client-aaa'), await listen('client-bbb')];
    await post('/api/open', { key: key(1), client: 'client-aaa' });
    await post('/api/open', { key: key(2), client: 'client-aaa' });
    fixture.append(1, reply('not seen'));
    fixture.append(2, reply('more'));
    const message = await a.next('items') as ItemsMessage;
    expect(message).toMatchObject({ key: key(2), from: 2, items: [{ html: '<p>more</p>' }] });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect([...a.messages, ...b.messages].filter((m) => m.event === 'items')).toEqual([]);
    a.close();
    b.close();
  });

  it('shows what the bots say their threads are doing', async () => {
    let busy: ThreadStatus[] = [{ key: '5:2', state: 'waiting', detail: 'question', since: 7 }];
    setStatusSource({ botId: BOT, read: () => ({ threads: busy, unjudged: 0 }), judge: async () => true });
    await startWatchServer('kitchen_bot', path.join(fixture.dir, 'watch'));
    const app = await listen('client-one');
    const has = (state: string) => (data: ThreadsMessage) => (data.changed ?? data.all)!.some((thread) => thread.key === key(2) && thread.state === state);
    const waiting = await app.next('threads', has('waiting')) as ThreadsMessage;
    expect((waiting.changed ?? waiting.all)!.find((thread) => thread.key === key(2))).toMatchObject({
      detail: 'question', since: 7, link: 'https://t.me/kitchen_bot/2',
    });
    busy = [{ key: '5:2', state: 'working' }];
    await app.next('threads', has('working'));
    stopWatchServer();
    await app.next('threads', has('idle'));
    app.close();
  });

  it('puts off what a thread asks, until it asks something else', async () => {
    const question = (id: number) => ({ id, text: 'Which one?', rows: [[{ text: 'A', data: 'q:a:0' }]] });
    let now: ThreadStatus[] = [{ key: '5:2', state: 'waiting', detail: 'question', since: 7, questions: [question(1)] }];
    setStatusSource({ botId: BOT, read: () => ({ threads: now, unjudged: 0 }), judge: async () => true });
    await startWatchServer('kitchen_bot', path.join(fixture.dir, 'watch'));
    const app = await listen('client-one');
    const is = (state: string, putOff?: true) => app.next('threads', (data: ThreadsMessage) =>
      (data.changed ?? data.all)!.some((thread) => thread.key === key(2) && thread.state === state && thread.putOff === putOff));
    const putOff = async (on: boolean) => (await request('/api/put-off', { method: 'POST', body: { key: key(2), putOff: on } })).status;
    await is('waiting');
    const heard: string[] = [];
    setPutOffListener((its) => heard.push(its));
    expect(await putOff(true)).toBe(200);
    await vi.waitFor(() => expect(heard).toEqual(['5:2']));
    await is('waiting', true);
    expect(await putOff(false)).toBe(200);
    await is('waiting');
    await putOff(true);
    await is('waiting', true);

    // Nobody answered in time: its buttons go, and it is still the same one.
    now = [{ key: '5:2', state: 'waiting', detail: 'question, timed out', since: 7 }];
    await is('waiting', true);
    // Another question next to it.
    now = [{ key: '5:2', state: 'waiting', detail: 'question', since: 7, questions: [question(1), question(2)] }];
    await is('waiting');

    now = [{ key: '5:2', state: 'asks' }];
    await is('asks');
    await putOff(true);
    await is('asks', true);
    // Also for a server that starts anew.
    const kept = new PutOff(fixture.dir);
    const asks = { info: { key: key(2), state: 'asks' }, lastTurn: '' } as StoredThread;
    const { lastTurn } = JSON.parse(fs.readFileSync(path.join(fixture.dir, `sessions-${BOT}.json`), 'utf8')).sessions['5:2'].map((entry: { lastActivity: string }) => ({ lastTurn: entry.lastActivity }))[0];
    expect([kept.has({ ...asks, lastTurn }), kept.has({ ...asks, lastTurn: 'a later one' })]).toEqual([true, false]);

    now = [{ key: '5:2', state: 'working' }];
    await is('working');
    expect(await putOff(true)).toBe(409);
    app.close();
  });

  it('has a bot judge its finished threads, once', async () => {
    let unjudged = 1;
    let asked = 0;
    setStatusSource({
      botId: BOT,
      read: () => ({ threads: unjudged ? [] : [{ key: '5:2', state: 'asks' }], unjudged }),
      judge: async () => { asked++; unjudged = 0; return true; },
    });
    await startWatchServer('kitchen_bot', path.join(fixture.dir, 'watch'));
    const app = await listen('client-one');
    // It looks every two seconds.
    await app.next('threads', (data: ThreadsMessage) => !!data.changed?.some((thread) => thread.key === key(2) && thread.state === 'asks'));
    expect(asked).toBe(1);
    app.close();
  });

  it('says that a conversation is gone once its log is, and no longer that it asked something', async () => {
    const said = { id: 3_000_000_001, chatId: 5, sessionKey: '5:2', at: Date.now(), kind: 'said', text: 'Kitchen restarted', entities: [], rows: [] };
    fs.writeFileSync(path.join(fixture.dir, `chat-feed-${BOT}.json`), JSON.stringify({ entries: [said] }));
    let now: ThreadStatus[] = [{ key: '5:2', state: 'asks', quote: 'Push it?' }];
    setStatusSource({ botId: BOT, read: () => ({ threads: now, unjudged: 0 }), judge: async () => true });
    await startWatchServer('kitchen_bot', path.join(fixture.dir, 'watch'));
    const app = await listen('client-one');
    const becomes = (state: string) => app.next('threads', (data: ThreadsMessage) => !!data.changed?.some((thread) => thread.key === key(2) && thread.state === state && thread.quote === (state === 'asks' ? 'Push it?' : undefined)));
    await becomes('asks');
    expect((await post<ItemsMessage>('/api/open', { key: key(2) })).missing).toBeUndefined();
    fs.rmSync(fixture.file(2));
    await becomes('idle');
    // A new server, as this one has the conversation in memory.
    await web.close();
    web = createWebServer({ appDir: path.join(fixture.dir, 'app'), token: TOKEN, stateDir: fixture.dir, watchDir: path.join(fixture.dir, 'watch'), build: 'build-1' });
    await new Promise<void>((resolve) => web.server.listen(socketPath, resolve));
    const gone = await post<ItemsMessage>('/api/open', { key: key(2) });
    expect(gone.missing).toBe(true);
    expect(gone.items.map((item) => item.html)).toEqual([expect.stringContaining('Kitchen restarted')]);
    app.close();
  });

  it('hands what you type to the bot, and says when that is done with it', async () => {
    const send = (body: object) => request('/api/send', { method: 'POST', body });
    const message = { id: 'message-1', key: key(2), text: 'hello\nthere', client: 'client-one' };
    const app = await listen('client-one');
    // No bot yet, and then one that isn't done starting: the app tries again on a 503.
    expect((await send(message)).status).toBe(503);
    setStatusSource({ botId: BOT, read: () => ({ threads: [], unjudged: 0 }), judge: async () => true });
    await startWatchServer('kitchen_bot', path.join(fixture.dir, 'watch'));
    await vi.waitFor(async () => expect((await send(message)).text).toContain("isn't answering"), { timeout: 5000 });

    let done!: () => void;
    const taken: WebMessage[] = [];
    setMessageTaker(async (got) => {
      taken.push(got);
      if (got.text === 'no') throw new Error('Not here.');
      return { as: 'prompt', handled: new Promise((resolve) => { done = resolve; }) };
    });
    expect(JSON.parse((await send(message)).text)).toEqual({ as: 'prompt' });
    expect(taken).toEqual([{ id: 'message-1', key: '5:2', text: 'hello\nthere' }]);
    expect(app.messages.some(({ event }) => event === 'handled')).toBe(false);
    done();
    expect(await app.next('handled')).toEqual({ id: 'message-1' });

    const refused = await send({ ...message, text: 'no' });
    expect([refused.status, refused.text]).toEqual([409, 'Not here.']);
    expect((await send({ ...message, text: ' \n' })).status).toBe(400);
    expect((await send({ ...message, text: 'x'.repeat(50_001) })).status).toBe(400);
    // The longest there can be, of what takes the most room.
    expect((await send({ ...message, text: '\u0001'.repeat(40_000) })).status).toBe(200);
    expect((await send({ ...message, key: `${BOT}/5:404` })).status).toBe(404);
    expect((await request('/api/send', { method: 'POST', body: message, headers: { authorization: '' } })).status).toBe(401);
    app.close();
  });

  it('says first which build it is', async () => {
    const app = await listen('client-one');
    expect(await app.next('hello')).toEqual({ build: 'build-1' });
    app.close();
  });

  it('shows what a bot asks, and hands it the button you press', async () => {
    const question = { id: 9, text: 'Pick <one>', plan: '- step', rows: [[{ text: 'Pear', data: 'q:ab:0' }]] };
    let asks: ThreadStatus[] = [{ key: '5:2', state: 'waiting', questions: [question] }];
    setStatusSource({ botId: BOT, read: () => ({ threads: asks, unjudged: 0 }), judge: async () => true });
    await startWatchServer('kitchen_bot', path.join(fixture.dir, 'watch'));
    const app = await listen('client-one');
    const of = (data: ThreadsMessage) => (data.changed ?? data.all)!.find((thread) => thread.key === key(2));
    const told = await app.next('threads', (data: ThreadsMessage) => !!of(data)?.questions) as ThreadsMessage;
    expect(of(told)!.questions).toEqual([{
      id: 9, rows: question.rows, html: '<div class="plan item"><ul><li>step</li></ul></div><div class="plain">Pick &lt;one&gt;</div>',
    }]);

    const tap = (body: object = {}) => request('/api/tap', { method: 'POST', body: { key: key(2), question: 9, data: 'q:ab:0', ...body } });
    expect((await tap()).status).toBe(503); // the bot is starting
    const taken: WebTap[] = [];
    setTapTaker(async (got) => {
      if (got.data === 'late') throw new Error('This question is closed.');
      if (got.data === 'closing') throw new NotNowError('The bot is restarting.');
      taken.push(got);
      asks = [];
      return { text: 'Noted', handled: Promise.resolve() };
    });
    expect(JSON.parse((await tap()).text)).toEqual({ text: 'Noted' });
    expect(taken).toEqual([{ key: '5:2', message: 9, data: 'q:ab:0' }]);
    await app.next('threads', (data: ThreadsMessage) => !!data.changed?.some((thread) => thread.key === key(2) && !thread.questions));
    const late = await tap({ data: 'late' });
    expect([late.status, late.text]).toEqual([409, 'This question is closed.']);
    expect((await tap({ data: 'closing' })).status).toBe(503);
    expect((await tap({ question: 'x' })).status).toBe(400);
    expect((await request('/api/tap', { method: 'POST', body: {}, headers: { authorization: '' } })).status).toBe(401);
    app.close();
  });

  it('gets more of the threads that are open, and only of those', async () => {
    const asked: string[] = [];
    setStatusSource({
      botId: BOT, read: () => ({ threads: [], unjudged: 0 }), judge: async () => true,
      details: (of) => { asked.push(of); return { effort: 'max', tasks: 2 }; },
    });
    const app = await listen('client-one');
    await post('/api/open', { key: key(2), client: 'client-one' });
    // The bot comes up after the thread was opened.
    await startWatchServer('kitchen_bot', path.join(fixture.dir, 'watch'));
    const has = (id: number) => (data: ThreadsMessage) => !!data.changed?.some((thread) => thread.key === key(id) && thread.details?.effort === 'max');
    await app.next('threads', has(2));
    expect(new Set(asked)).toEqual(new Set(['5:2']));
    await post('/api/open', { key: key(1), client: 'client-one' });
    const moved = await app.next('threads', has(1)) as ThreadsMessage;
    expect(moved.changed!.find((thread) => thread.key === key(2))?.details).toBeUndefined();
    app.close();
  });

  it('says which bots run a build without status', async () => {
    await startWatchServer('old_bot', path.join(fixture.dir, 'watch'));
    const app = await listen('client-one');
    await app.next('bots', (data) => data.silent.includes('old_bot'));
    app.close();
  });

  it('passes on the shortcuts file as it is edited', async () => {
    const app = await listen('client-one');
    expect((await app.next('shortcuts')).shortcuts).toEqual([]);
    const file = path.join(fixture.dir, 'web-shortcuts.json');
    fs.writeFileSync(file, '// mine\n[{ "command": "search", "keys": "ctrl+f" }]');
    expect((await app.next('shortcuts', (data) => data.shortcuts.length > 0)).shortcuts).toEqual([{ command: 'search', keys: 'ctrl+f' }]);
    fs.writeFileSync(file, '[');
    expect((await app.next('shortcuts', (data) => data.error)).shortcuts).toEqual([]);
    app.close();
  });
});

describe('the status request on the watch socket', () => {
  it('is answered at once, and again only on a change', async () => {
    let busy: ThreadStatus[] = [];
    setStatusSource({ botId: BOT, read: () => ({ threads: busy, unjudged: 0 }), judge: async () => true });
    const file = await startWatchServer('kitchen_bot', path.join(fixture.dir, 'watch'));
    const socket = net.createConnection(file!);
    let text = '';
    socket.on('data', (data) => { text += data; });
    socket.write('{"op":"status"}\n');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(text.trim().split('\n').map((line) => JSON.parse(line))).toEqual([{ type: 'status', bot: 'kitchen_bot', botId: BOT, threads: [], unjudged: 0 }]);
    busy = [{ key: '5:1', state: 'working' }];
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(text.trim().split('\n')).toHaveLength(2);
    socket.destroy();
  });
});
