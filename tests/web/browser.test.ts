/**
 * The web app in a real browser. Being fast is the reason it exists, so a
 * change that makes switching threads slow fails here.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import type { AddressInfo } from 'net';
import * as path from 'path';
import {
  setCommandLister, setMessageTaker, setStatusSource, setTapTaker, setWebThreads, startWatchServer, stopWatchServer, type ThreadStatus, type WebMessage, type WebTap,
} from '../../src/claude/pty-watch.js';
import { createWebServer, type WebServer } from '../../src/web/server.js';
import { CHROME, openChrome, type Page } from '../helpers/chrome.js';
import { BOT, makeFixture, reply, tool, user, type Fixture } from './fixture.js';

/** The target. It is what a person takes for "at once". */
const SWITCH_MS = 50;
const TOKEN = 'k'.repeat(43);
const THREADS = 25;

const paragraph = 'The **parser** now reads `config.json` once and keeps it, so [the docs](https://example.com) are right again. '.repeat(4);
const exchange = (i: number) => [
  user(`Question ${i}: why does the import fail?`),
  reply(`Looking at it.\n\n- first ${i}\n- second\n\n${paragraph}`),
  ...Array.from({ length: 5 }, (_, n) => tool('Bash', { command: `npm run step-${n}` })),
  reply(`## Done ${i}\n\n${paragraph}\n\n\`\`\`ts\nconst a = ${i};\n\`\`\`\n\n| a | b |\n| - | - |\n| 1 | ${i} |`),
];
/** How far the open thread is from its end. */
const TO_END = '(() => { const s = document.querySelector(".scroller:not(.away)"); return s.scrollHeight - s.clientHeight - s.scrollTop; })()';
const threads = Array.from({ length: THREADS }, (_, t) => ({
  id: t + 1, title: `Thread ${t + 1}`, project: t < 15 ? '/work/mealplan' : t < 20 ? '/work/sjs-ops' : '/old/mealplan', records: Array.from({ length: 100 }, (_, i) => exchange(i)).flat(),
}));

const lost = { id: 90, title: 'Lost and found', records: [user('where is it')], deleted: true };

describe.skipIf(!CHROME)('the web app in a browser', () => {
  let fixture: Fixture;
  let web: WebServer;
  let startWeb: (build: string, port?: number) => Promise<void>;
  let page: Page;
  const sent: WebMessage[] = [];
  const status: ThreadStatus[] = [];
  const taps: WebTap[] = [];
  let suggestion: string | undefined;
  const homes = new Map<string, string>();

  beforeAll(async () => {
    fixture = makeFixture([...threads, lost]);
    const appDir = path.join(fixture.dir, 'app');
    execFileSync(process.execPath, ['scripts/build-web.mjs', appDir]);
    setStatusSource({ botId: BOT, read: () => ({ threads: [...status], unjudged: 0 }), judge: async () => true, details: () => ({ tasks: 1, suggestion }) });
    setMessageTaker(async (message) => {
      if (message.text === 'refuse this') throw new Error('Not now, thanks.');
      sent.push(message);
      return { as: 'prompt', handled: new Promise(() => {}) };
    });
    await startWatchServer('kitchen_bot', path.join(fixture.dir, 'watch'));
    startWeb = async (build, port = 0) => {
      web = createWebServer({ appDir, token: TOKEN, build, botHomes: () => homes, stateDir: fixture.dir, watchDir: path.join(fixture.dir, 'watch') });
      await new Promise<void>((resolve) => web.server.listen(port, '127.0.0.1', resolve));
    };
    await startWeb('build-1');
    page = await openChrome(`http://localhost:${(web.server.address() as AddressInfo).port}/#${TOKEN}`);
    await page.until(`document.querySelectorAll('.row').length === 15 && document.querySelector('.item')`);
  }, 60_000);
  afterAll(async () => {
    await page?.close();
    await web?.close();
    stopWatchServer();
    setStatusSource(null);
    setMessageTaker(null);
    setCommandLister(null);
    setTapTaker(null);
    setWebThreads(null);
    fixture?.remove();
  }, 30_000);

  const title = () => page.evaluate<string>('document.getElementById("title").textContent');
  const position = () => page.evaluate<string>('document.getElementById("position").textContent');
  const settle = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));
  const goTo = (project: string) => page.evaluate(`document.querySelector('.tile[data-path="${project}"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
  const topItem = () => page.evaluate<string>(`(() => {
    const pane = document.querySelector('.scroller:not(.away)').getBoundingClientRect();
    const item = [...document.querySelectorAll(".scroller:not(.away) .item")].find((i) => i.getBoundingClientRect().bottom > pane.top + 1);
    return JSON.stringify([item.textContent.slice(0, 40), Math.round(item.getBoundingClientRect().top)]);
  })()`);

  it(`switches threads within ${SWITCH_MS} ms`, async () => {
    // Let what is fetched ahead arrive, as it has by the time a person starts.
    await settle(2000);
    await page.evaluate('performance.clearMeasures()');
    for (let i = 0; i < THREADS * 2; i++) {
      // Through the threads of every project.
      if (i % 10 === 9) await page.press('Tab', ['ctrl']);
      else await page.press('ArrowDown', ['alt']);
      await settle(40);
    }
    const times = JSON.parse(await page.evaluate<string>(
      'JSON.stringify(performance.getEntriesByName("switch", "measure").map((m) => m.duration))')) as number[];
    await goTo('/work/mealplan');
    times.sort((a, b) => a - b);
    expect(times.length).toBeGreaterThan(THREADS);
    const [median, slow] = [times[Math.floor(times.length / 2)]!, times[Math.floor(times.length * 0.9)]!];
    console.log(`Switching threads: median ${median.toFixed(0)} ms, 90% within ${slow.toFixed(0)} ms`);
    expect(median).toBeLessThan(SWITCH_MS);
    // A busy machine makes a few slow; a slow app makes them all slow.
    expect(slow).toBeLessThan(SWITCH_MS * 2);
  }, 30_000);

  it('draws a thread that is working as one row like the others', async () => {
    const heights = () => page.evaluate<string>('JSON.stringify([...document.querySelectorAll(".row")].slice(0, 2).map((row) => Math.round(row.getBoundingClientRect().height)))');
    status.push({ key: '5:1', state: 'working' }, { key: '5:2', state: 'done' });
    await page.until('document.querySelector(".row.working") && document.querySelector(".row.done")');
    const [working, done] = JSON.parse(await heights());
    expect(working).toBe(done);
    status.length = 0;
    await page.until('!document.querySelector(".row.working")');
  });

  it('shows a bot\'s picture as the icon of its project, and its letters without one', async () => {
    const file = path.join(fixture.dir, `bot-photo-${BOT}.json`);
    const icon = '(() => { const i = document.querySelector(\'.tile[data-path="/work/sjs-ops"] .icon\'); return [i.textContent, getComputedStyle(i).backgroundImage]; })()';
    const before = await page.evaluate(icon);
    homes.set(BOT, '/work/sjs-ops');
    fs.writeFileSync(file, JSON.stringify({ id: 'one', jpeg: '/9j/4AAQ' }));
    await page.until('document.querySelector(".icon.picture")');
    expect(await page.evaluate(icon)).toEqual(['', 'url("data:image/jpeg;base64,/9j/4AAQ")']);
    fs.rmSync(file);
    await page.until('!document.querySelector(".icon.picture")');
    homes.clear();
    await page.until('document.querySelector(\'.tile[data-path="/work/sjs-ops"] .label\').textContent === "sjs-ops"');
    expect(await page.evaluate(icon)).toEqual(before);
  });

  it('goes through projects, and back to the thread you had open in each', async () => {
    const project = () => page.evaluate<string>('document.getElementById("project").textContent');
    const tiles = 'JSON.stringify([...document.querySelectorAll(".tile")].map((t) => t.querySelector(".icon").textContent + " " + t.querySelector(".label").textContent))';
    expect(JSON.parse(await page.evaluate(tiles))).toEqual(['Me work/mealplan', 'SO sjs-ops', 'Me old/mealplan']);
    await page.press('2', ['ctrl'], 'Digit2');
    expect(await project()).toBe('sjs-ops');
    expect(await page.evaluate('document.querySelectorAll(".row").length')).toBe(5);
    await page.press('3', ['alt'], 'Digit3');
    expect(await title()).toBe('Thread 18');
    await page.press('Tab', ['ctrl']);
    expect(await project()).toBe('old/mealplan');
    await page.press('1', ['alt'], 'Digit1');
    expect(await title()).toBe('Thread 21');
    // Past the last one it starts over, and so do the threads in a project.
    await page.press('Tab', ['ctrl', 'alt', 'shift']);
    expect(await title()).toBe('Thread 25');
    await page.press('Tab', ['ctrl']);
    expect(await project()).toBe('work/mealplan');
    await page.press('Tab', ['ctrl']);
    expect([await project(), await title()]).toEqual(['sjs-ops', 'Thread 18']);
    // Something happens in the last project, and it goes to the top. You stay where you are.
    status.push({ key: '5:23', state: 'waiting', since: Date.now() });
    await page.until('document.querySelectorAll(".tile")[0].textContent.includes("old/mealplan")');
    expect([await project(), await title()]).toEqual(['sjs-ops', 'Thread 18']);
    status.length = 0;
    await page.until('document.querySelectorAll(".tile")[0].textContent.includes("work/mealplan")');
    expect(await title()).toBe('Thread 18');
  });

  it('keeps the projects scrolled up, as far as the one you are in stays in view', async () => {
    const project = () => page.evaluate<string>('document.getElementById("project").textContent');
    const scrolled = () => page.evaluate<number>('document.getElementById("projects").scrollTop');
    // How far the chosen one is from the bottom edge.
    const room = () => page.evaluate<number>('Math.round(document.getElementById("projects").getBoundingClientRect().bottom - document.querySelector(".tile.chosen").getBoundingClientRect().bottom)');
    const mouse = (x: number, y: number) => page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await page.press('1', ['ctrl'], 'Digit1');
    // Room for one and a half.
    await page.evaluate('document.getElementById("projects").style.height = "115px"');
    await settle();
    expect(await scrolled()).toBe(0);
    await page.press('3', ['ctrl'], 'Digit3');
    expect(await project()).toBe('old/mealplan');
    const down = await scrolled();
    expect(down).toBeGreaterThan(0);
    expect(await room()).toBe(8);
    await page.press('2', ['ctrl'], 'Digit2');
    expect(await scrolled()).toBeLessThan(down);
    expect(await room()).toBe(8);
    // It moves to the top, and the list with it.
    status.push({ key: '5:18', state: 'waiting', since: Date.now() });
    await page.until('document.querySelector(".tile").classList.contains("chosen")');
    expect(await scrolled()).toBe(0);
    status.length = 0;
    await page.until('!document.querySelector(".tile").classList.contains("chosen")');
    expect(await room()).toBe(8);
    // With the mouse you can look further down, until it leaves.
    await page.press('1', ['ctrl'], 'Digit1');
    await mouse(40, 50);
    await page.evaluate('document.getElementById("projects").scrollTop = 60');
    await settle();
    expect(await scrolled()).toBe(60);
    await mouse(600, 300);
    await settle();
    expect(await scrolled()).toBe(0);
    await page.evaluate('document.getElementById("projects").style.height = ""');
  });

  it('shows what is added at the end, and holds your place when you read further up', async () => {
    await page.press('1', ['alt'], 'Digit1');
    expect(await title()).toBe('Thread 1');
    await settle();
    fixture.append(1, reply('Fresh from the log'));
    await page.until('document.querySelector(".scroller:not(.away) .item:last-child").textContent.includes("Fresh from the log")');
    expect(await page.evaluate(TO_END)).toBeLessThan(2);

    for (let i = 0; i < 3; i++) await page.press('PageUp');
    await settle(200);
    const before = await topItem();
    fixture.append(1, reply(`Another\n\n${paragraph}`), tool('Read', { file_path: '/a' }));
    await page.until('document.querySelector(".scroller:not(.away) .item:last-child").textContent.includes("Read")');
    await settle();
    expect(await topItem()).toBe(before);

    await page.press('2', ['alt'], 'Digit2');
    await page.press('q', ['alt']);
    expect(await title()).toBe('Thread 1');
    await settle();
    expect(await topItem()).toBe(before);
    await page.press('End', ['ctrl']);
    expect(await page.evaluate(TO_END)).toBeLessThan(2);
  }, 20_000);

  it('keeps the message box ready, whatever happens around it', async () => {
    const focused = () => page.evaluate<string>('document.activeElement.id');
    const typed = () => page.evaluate<string>('document.getElementById("message").value');
    expect(await focused()).toBe('message');
    await page.type('half a thou');
    // Things come in, for this thread and for the list.
    fixture.append(1, reply('Something new'));
    await page.until('document.querySelector(".scroller:not(.away) .item:last-child").textContent.includes("Something new")');
    await page.type('ght');
    expect([await focused(), await typed()]).toEqual(['message', 'half a thought']);
    // Another thread has its own, and this one is here when you're back.
    await page.press('2', ['alt'], 'Digit2');
    expect([await focused(), await typed()]).toEqual(['message', '']);
    await page.press('q', ['alt']);
    expect([await focused(), await typed()]).toEqual(['message', 'half a thought']);
    // After the palette, a search and a click in the conversation too.
    await page.press('F1');
    await page.press('Escape');
    expect(await focused()).toBe('message');
    await page.press('k', ['ctrl']);
    expect(await focused()).toBe('search');
    await page.press('Escape');
    expect(await focused()).toBe('message');
    const click = (type: string) => page.send('Input.dispatchMouseEvent', { type, x: 1200, y: 400, button: 'left', clickCount: 1 });
    await click('mousePressed');
    await click('mouseReleased');
    expect(await focused()).toBe('message');
    // With text selected the focus is elsewhere, until you type.
    await page.evaluate('document.activeElement.blur(), document.getSelection().selectAllChildren(document.querySelector(".scroller:not(.away) .item:last-child"))');
    await page.press('x');
    expect(await focused()).toBe('message');
    await page.evaluate('document.getElementById("message").select()');
    await page.press('Backspace');
    await page.evaluate('document.execCommand("delete")');
    expect(await typed()).toBe('');
  }, 20_000);

  it('sends with Enter, shows it at once, and swaps it for the one in the log', async () => {
    const tail = () => page.evaluate<string>('document.querySelector(".scroller:not(.away) .tail").innerText');
    for (let i = 0; i < 3; i++) await page.press('PageUp');
    await settle(200);
    expect(await page.evaluate(TO_END)).toBeGreaterThan(500);
    expect(await page.evaluate('document.getElementById("to-end").hidden')).toBe(false);

    await page.type('first line');
    await page.press('Enter', ['shift']);
    await page.type('and *second*');
    await page.press('Enter');
    expect(await tail()).toContain('first line\nand *second*');
    expect(await page.evaluate('document.getElementById("message").value')).toBe('');
    // Sending goes to the end, where you see it.
    expect(await page.evaluate(TO_END)).toBeLessThan(2);
    await page.until('document.querySelector(".pending .how").textContent === "Sent"');
    expect(sent.at(-1)).toMatchObject({ key: '5:1', text: 'first line\nand *second*' });
    // The same words twice are two messages.
    await page.type('again');
    await page.press('Enter');
    await page.type('again');
    await page.press('Enter');
    fixture.append(1, user('<pasted_content id="a1">\nfirst line\nand *second*\n</pasted_content id="a1">'), reply('Right.'), user('again'));
    await page.until('document.querySelectorAll(".scroller:not(.away) .pending").length === 1');
    expect(await page.evaluate('document.querySelector(".scroller:not(.away) .content .item:last-child").textContent')).toBe('again');
    expect(await page.evaluate(TO_END)).toBeLessThan(2);
    fixture.append(1, user('again'));
    await page.until('!document.querySelector(".pending")');

    // With the time in its corner: of what you sent, and not in the text of it.
    const times = '(() => { const of = (kind) => document.querySelector(`.scroller:not(.away) .content .item.${kind}`); return [getComputedStyle(of("prompt"), "::before").content, of("prompt").title, getComputedStyle(of("reply"), "::before").content]; })()';
    expect(await page.evaluate(times)).toEqual([expect.stringMatching(/^"(?=.*\b1\b).*:\d\d.*"$/), '', 'none']);

    // One the bot turns down can go back in the box.
    await page.type('refuse this');
    await page.press('Enter');
    await page.until('document.querySelector(".pending.failed")');
    expect(await tail()).toContain('Not sent. Not now, thanks.');
    await page.evaluate('document.querySelector("[data-pending=edit]").click()');
    expect(await page.evaluate('document.getElementById("message").value')).toBe('refuse this');
    expect(await page.evaluate('document.querySelector(".pending") === null')).toBe(true);
    await page.evaluate('(() => { const box = document.getElementById("message"); box.select(); document.execCommand("delete"); })()');
  }, 20_000);

  it('shows the next prompt Claude Code suggests, and takes it with a key or a click', async () => {
    const box = () => page.evaluate<string[]>('[document.getElementById("message").value, document.getElementById("message").placeholder]');
    const offered = () => page.evaluate('!document.getElementById("use-suggestion").hidden');
    const empty = () => page.evaluate('(() => { const box = document.getElementById("message"); box.select(); document.execCommand("delete"); })()');
    const placeholder = (text: string) => page.until(`document.getElementById("message").placeholder === ${JSON.stringify(text)}`);
    expect(await offered()).toBe(false);
    suggestion = 'run the tests';
    await placeholder(suggestion);
    expect(await offered()).toBe(true);
    expect(await page.evaluate('document.getElementById("use-suggestion").textContent')).toBe('Use Tab');
    // Enter in an empty box sends nothing.
    const before = sent.length;
    await page.press('Enter');
    expect(await box()).toEqual(['', suggestion]);

    for (const key of ['Tab', 'ArrowRight']) {
      await page.press(key);
      expect(await box()).toEqual([suggestion, suggestion]);
      expect(await offered()).toBe(false);
      await empty();
      expect(await offered()).toBe(true);
    }
    await page.evaluate('document.getElementById("use-suggestion").click()');
    expect(await page.evaluate('document.activeElement.id')).toBe('message');
    await page.type(' again');
    expect((await box())[0]).toBe('run the tests again');
    expect(sent.length).toBe(before);

    // Once something is sent it is gone, also while the bot still has it.
    await page.press('Enter');
    expect(await box()).toEqual(['', 'Message Claude']);
    status.push({ key: '5:1', state: 'done' });
    await page.until('document.querySelector(".row.done")');
    expect(await box()).toEqual(['', 'Message Claude']);
    expect(await offered()).toBe(false);
    fixture.append(1, user('run the tests again'));
    await page.until('!document.querySelector(".pending")');
    suggestion = 'commit this';
    await placeholder(suggestion);
    suggestion = undefined;
    status.length = 0;
    await placeholder('Message Claude');
    // Tab is the browser's again.
    await page.press('Tab');
    expect((await box())[0]).toBe('');
    await page.evaluate('document.getElementById("message").focus()');
  }, 20_000);

  it('completes slash commands as you type', async () => {
    const box = 'document.getElementById("message")';
    const value = () => page.evaluate<string>(`${box}.value`);
    const listed = () => page.evaluate<string[]>('[...document.querySelectorAll("#slash-commands:not([hidden]) .call")].map((c) => c.textContent)');
    const marked = () => page.evaluate<string | null>('document.querySelector("#slash-commands:not([hidden]) .cursor .call")?.textContent ?? null');
    const clear = () => page.evaluate(`(() => { ${box}.select(); document.execCommand("delete"); })()`);
    const asked: string[] = [];
    let arrive!: () => void;
    const arrives = new Promise<void>((resolve) => { arrive = resolve; });
    setCommandLister(async (key) => {
      asked.push(key);
      await arrives;
      return { commands: [
        { name: 'model', description: 'Switch AI model' }, { name: 'mode', description: 'How much Claude asks' },
        { name: 'shells', description: 'List & kill background shells' }, { name: 'compact', description: 'Free up <context>', hint: '<instructions>' },
        ...Array.from({ length: 40 }, (_, i) => ({ name: `tool-${i}`, description: 'Long '.repeat(60) })),
      ] };
    });
    sent.length = 0;
    // Typing doesn't wait for the list, and the list comes for what is there by then.
    await page.type('/mo');
    expect(await listed()).toEqual([]);
    arrive();
    await page.until('document.querySelector("#slash-commands .suggestion")');
    expect(await listed()).toEqual(['/model', '/mode']);
    expect(await marked()).toBe('/model');
    await page.press('ArrowDown');
    expect(await marked()).toBe('/mode');
    await page.press('ArrowUp');
    // While the list is open these are for it, and Ctrl+N starts no thread.
    await page.press('n', ['ctrl'], 'KeyN');
    expect(await marked()).toBe('/mode');
    await page.press('n', ['ctrl'], 'KeyN');
    expect(await marked()).toBe('/model');
    await page.press('p', ['ctrl'], 'KeyP');
    expect([await marked(), await value()]).toEqual(['/mode', '/mo']);
    await page.press('p', ['ctrl'], 'KeyP');
    await page.press('Tab');
    expect([await value(), await listed()]).toEqual(['/model ', []]);
    await page.type('opus');
    await page.press('Enter');
    await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ text: '/model opus' }));

    // Enter fills in the one that is marked, and then sends it.
    await page.type('/comp');
    expect(await listed()).toEqual(['/compact <instructions>']);
    await page.press('Enter');
    expect([await value(), await listed(), sent.length]).toEqual(['/compact ', [], 1]);
    await page.press('Enter');
    await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ text: '/compact' }));
    expect([await value(), await listed()]).toEqual(['', []]);
    // With the whole name typed it sends at once, unless the arrows went to another.
    await page.type('/mode');
    await page.press('ArrowDown');
    await page.press('Enter');
    expect([await value(), sent.length]).toEqual(['/model ', 2]);
    await clear();
    await page.type('/mode');
    expect(await marked()).toBe('/mode');
    await page.press('Enter');
    await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ text: '/mode' }));
    // One that fits only by what it does isn't, and then what you typed goes.
    await page.type('/kill');
    expect([await listed(), await marked()]).toEqual([['/shells'], null]);
    await page.press('Enter');
    await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ text: '/kill' }));

    // All of them at a slash. The list stays within the window, and the arrows go round.
    await page.type('/');
    expect(await listed()).toHaveLength(44);
    await page.press('ArrowUp');
    expect(await marked()).toBe('/tool-39');
    const inside = `(() => { const list = document.getElementById("slash-commands").getBoundingClientRect(), row = document.querySelector("#slash-commands .cursor").getBoundingClientRect();
      return list.top > 0 && row.top >= list.top && row.bottom <= list.bottom && list.bottom <= ${box}.getBoundingClientRect().top && document.querySelector("#slash-commands").scrollWidth <= list.width; })()`;
    expect(await page.evaluate(inside)).toBe(true);
    // Closed with Escape it stays so, until the next command.
    await page.press('Escape');
    await page.type('mo');
    expect(await listed()).toEqual([]);
    await clear();
    await page.type('/mo');
    expect(await listed()).toEqual(['/model', '/mode']);
    // A click fills it in, and the box keeps the focus.
    await page.evaluate('document.querySelectorAll(".suggestion")[0].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))');
    expect([await value(), await page.evaluate('document.activeElement.id')]).toEqual(['/model ', 'message']);
    await clear();
    // Another thread has its own text, and no list for it.
    await page.type('/mo');
    await page.press('2', ['alt'], 'Digit2');
    expect(await listed()).toEqual([]);
    await page.press('q', ['alt']);
    expect([await value(), await listed()]).toEqual(['/mo', ['/model', '/mode']]);
    await clear();
    await page.type('/home/rik');
    expect(await listed()).toEqual([]);
    await clear();
    expect(new Set(asked)).toEqual(new Set(['5:1']));
    fixture.append(1, user('/model opus'), user('/compact'), user('/mode'), user('/kill'));
    await page.until('!document.querySelector(".pending")');
  }, 20_000);

  it('shows what Claude asks with its buttons, and answers with a click or a key', async () => {
    const buttons = () => page.evaluate<string[]>('[...document.querySelectorAll("#questions button")].map((b) => b.firstChild.textContent)');
    const shown = 'document.getElementById("questions").hidden === false';
    let says: string | undefined;
    setTapTaker(async (tap) => {
      taps.push(tap);
      if (tap.data === 'q:a:1') status.length = 0;
      return { text: says, handled: Promise.resolve() };
    });
    status.push({
      key: '5:1', state: 'waiting', detail: 'question',
      questions: [{ id: 7, text: 'Pick a fruit', rows: [[{ text: 'Apple', data: 'q:a:0' }, { text: 'Pear', data: 'q:a:1' }], [{ text: 'Cancel', data: 'q:a:x' }]] }],
    });
    await page.until(shown);
    expect(await buttons()).toEqual(['Apple', 'Pear', 'Cancel']);
    expect(await page.evaluate('document.querySelector("#questions kbd").textContent')).toBe('Ctrl Alt 1');
    // The thread gets smaller for it, and moves up a frame later.
    await page.until(`${TO_END} < 2`);
    // The box stays yours to type in.
    await page.type('own answer');
    expect(await page.evaluate('document.getElementById("message").value')).toBe('own answer');

    says = 'Not that one';
    await page.evaluate('document.querySelector("#questions button").click()');
    await page.until('document.querySelector("#questions .said").textContent === "Not that one"');
    expect(await page.evaluate('document.querySelector("#questions .pressed").textContent')).toContain('Apple');
    await page.until('!document.querySelector("#questions button:disabled")', 10_000);
    says = undefined;
    await page.press('2', ['ctrl', 'alt'], 'Digit2');
    await page.until('document.getElementById("questions").hidden');
    expect(taps).toEqual([{ key: '5:1', message: 7, data: 'q:a:0' }, { key: '5:1', message: 7, data: 'q:a:1' }]);
    expect(await page.evaluate('document.activeElement.id')).toBe('message');

    // What can only be answered in Telegram is said to be there.
    status.push({ key: '5:1', state: 'waiting', detail: 'poll' });
    await page.until(`${shown} && document.getElementById("questions").textContent.includes("in Telegram: poll")`);
    status.length = 0;
    await page.until('document.getElementById("questions").hidden');
    await page.evaluate('(() => { const box = document.getElementById("message"); box.select(); document.execCommand("delete"); })()');
  }, 30_000);

  it('puts a question off and brings it back, with a click or a key', async () => {
    const badge = 'document.querySelector(".tile.chosen .badge").textContent';
    const button = 'document.getElementById("put-off")';
    expect(await page.evaluate(`${button}.hidden`)).toBe(true);
    status.push({ key: '5:1', state: 'asks' });
    await page.until(`${badge} === "1" && ${button}.textContent === "Not now"`);
    await page.evaluate(`${button}.click()`);
    await page.until(`${badge} === "" && document.querySelector(".row.open.put-off") && document.getElementById("state").textContent === "For later"`);
    expect(await page.evaluate('document.activeElement.id')).toBe('message');
    await page.press('l', ['alt'], 'KeyL');
    await page.until(`${badge} === "1" && document.querySelector(".row.open.asks")`);
    status.length = 0;
    await page.until(`${button}.hidden`);
  });

  it('highlights the words that ask you something or leave you something to do, for as long as they do', async () => {
    const marks = (name: string) => `[...(CSS.highlights.get("${name}") ?? [])].map(String).join()`;
    const marked = marks('asked');
    fixture.append(1, user('and now?'), reply('Shall I **push** it to `main`?\n\nThe tests pass.'));
    await page.until('document.querySelector(".scroller:not(.away) .content").lastElementChild.textContent.includes("The tests pass.")');
    status.push({ key: '5:1', state: 'asks', quote: 'Shall I **push** it to `main`?' });
    await page.until(`${marked} === "Shall I push it to main?"`);
    // The line in the margin is as high as the words, also when the window gets narrower.
    const beside = (name: string) => `(() => {
      const item = document.querySelector('.scroller:not(.away) .item[data-marked="${name}"]');
      const [range] = CSS.highlights.get("${name}") ?? [];
      if (!item || !range) return false;
      const line = getComputedStyle(item, '::after');
      const words = range.getBoundingClientRect();
      const top = item.getBoundingClientRect().top + parseFloat(line.top);
      return Math.abs(top - words.top) < 1 && Math.abs(parseFloat(line.height) - words.height) < 1;
    })()`;
    await page.until(beside('asked'));
    const height = await page.evaluate<number>('[...CSS.highlights.get("asked")][0].getBoundingClientRect().height');
    await page.evaluate('document.querySelector(".scroller:not(.away) .content").style.width = "150px"');
    await page.until(`${beside('asked')} && [...CSS.highlights.get("asked")][0].getBoundingClientRect().height > ${height}`);
    await page.evaluate('document.querySelector(".scroller:not(.away) .content").style.width = ""');
    // Another thread has its own, or none.
    await page.press('ArrowDown', ['alt']);
    expect(await page.evaluate(marked)).toBe('');
    await page.press('ArrowUp', ['alt']);
    await page.until(`${marked} === "Shall I push it to main?"`);
    // In one that asks nothing it looks different.
    status.splice(0, 1, { key: '5:1', state: 'open', quote: 'The tests pass.' });
    await page.until(`${marked} === "" && ${marks('to-do')} === "The tests pass." && ${beside('to-do')}`);
    status.length = 0;
    await page.until(`${marks('to-do')} === "" && !document.querySelector("[data-marked]")`);
  }, 20_000);

  it('shows what the bot says itself, and presses its buttons', async () => {
    const entry = { kind: 'said', sessionKey: '5:1', chatId: 5, messageId: 9 };
    const model = (text: string, ...labels: string[]) => ({
      ...entry, id: 3e9 + 1, at: Date.now(), text, rows: [labels.map((label) => ({ text: label, data: `model:${label}` })), [{ text: 'Docs', url: 'https://example.com' }]],
    });
    const say = (...entries: object[]) => fs.writeFileSync(path.join(fixture.dir, `chat-feed-${BOT}.json`), JSON.stringify({ entries }));
    const command = { ...entry, id: 3e9, kind: 'command', at: Date.now(), text: '/model', rows: [] };
    await goTo('/work/mealplan');
    await page.press('1', ['alt'], 'Digit1');
    expect(await title()).toBe('Thread 1');
    const last = 'document.querySelector(".scroller:not(.away) .content").lastElementChild';
    say(command, model('On <Opus>', 'Sonnet', 'Haiku'));
    await page.until(`${last}.matches(".item.said")`);
    expect(await page.evaluate(`${last}.querySelector(".plain").textContent + "|" + ${last}.previousElementSibling.textContent`)).toBe('On <Opus>|/model');
    expect(await page.evaluate(`${last}.querySelector("a.button").href`)).toBe('https://example.com/');
    await page.until(`Math.abs(${TO_END}) < 2`);

    taps.length = 0;
    setTapTaker(async (tap) => {
      taps.push(tap);
      say(command, model('On Sonnet', 'Opus', 'Haiku'));
      return { text: 'Model set', handled: Promise.resolve() };
    });
    await page.evaluate(`${last}.querySelector("button").click()`);
    await page.until(`${last}.querySelector(".plain").textContent === "On Sonnet"`);
    expect(taps).toEqual([{ key: '5:1', message: 3e9 + 1, data: 'model:Sonnet' }]);
    say();
    await page.until(`!${last}.matches(".item.said")`);
  });

  it('starts a thread with its first message, and puts it in Telegram when asked', async () => {
    const OWN = 3_000_000_001;
    const started: WebMessage[] = [];
    let arrive!: () => void;
    const arrives = new Promise<void>((resolve) => { arrive = resolve; });
    const inTelegram = (telegram?: number) => fs.writeFileSync(path.join(fixture.dir, `own-threads-${BOT}.json`), JSON.stringify({
      threads: { [`5:${OWN}`]: { startedBy: 'x', ...(telegram ? { telegram } : {}) } }, messages: {},
    }));
    let refuse = true;
    const fresh = { id: OWN, title: 'Fresh start', project: '/work/sjs-ops', minutesAgo: 0, records: [user('hello there')] };
    setWebThreads({
      start: async (message) => {
        started.push(message);
        await arrives;
        inTelegram();
        fixture.write([...threads, fresh]);
        return { as: 'prompt', key: `5:${OWN}`, handled: new Promise(() => {}) };
      },
      putInTelegram: async (key) => {
        expect(key).toBe(`5:${OWN}`);
        if (refuse) throw new Error('Threads are off for this bot in Telegram.');
        inTelegram(812);
        return 'https://t.me/kitchen_bot/812';
      },
      restore: async () => {},
    });
    const box = 'document.getElementById("message")';
    const waiting = () => page.evaluate<string[]>('[...document.querySelectorAll(".scroller:not(.away) .pending .plain")].map((p) => p.textContent)');
    await goTo('/work/sjs-ops');
    await page.evaluate(`[...document.querySelectorAll('.row')].find((row) => row.textContent.includes('Thread 17')).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
    expect(await title()).toBe('Thread 17');
    await page.press('n', ['ctrl', 'alt']);
    expect(await title()).toBe('New thread');
    expect(await page.evaluate('document.getElementById("where").textContent')).toContain('/work/sjs-ops');
    expect(await page.evaluate(`document.activeElement === ${box}`)).toBe(true);
    // What you write there stays while you look something up.
    await page.type('hello there');
    await page.press('q', ['alt']);
    expect(await title()).toBe('Thread 17');
    await page.press('q', ['alt']);
    expect(await title()).toBe('New thread');
    expect(await page.evaluate(`${box}.value`)).toBe('hello there');
    await page.press('Enter');
    await page.type('and more');
    await page.press('Enter');
    await page.type('half a sent');
    expect(await waiting()).toEqual(['hello there', 'and more']);
    sent.length = 0;
    arrive();
    await page.until('document.getElementById("title").textContent === "Fresh start"');
    // Any thread there with the same bot and person will do, so the one used last.
    expect(started).toEqual([expect.objectContaining({ key: '5:16', text: 'hello there' })]);
    await page.until(`document.querySelectorAll(".scroller:not(.away) .pending").length === 2`);
    await vi.waitFor(() => expect(sent).toEqual([expect.objectContaining({ key: `5:${OWN}`, text: 'and more' })]));
    expect(await page.evaluate(`${box}.value`)).toBe('half a sent');
    expect(await page.evaluate(`document.activeElement === ${box}`)).toBe(true);
    // Claude Code's log has the first by now.
    fs.writeFileSync(fixture.file(OWN), `${JSON.stringify({ ...user('hello there'), timestamp: new Date().toISOString() })}\n`);
    await page.until(`document.querySelectorAll(".scroller:not(.away) .pending").length === 1 && document.querySelector(".scroller:not(.away) .item.prompt:not(.pending)")`);

    await page.evaluate('window.open = (url) => { window.opened = url; }');
    expect(await page.evaluate('document.getElementById("where").textContent')).toContain('not in Telegram');
    await page.press('o', ['alt']);
    await page.until('document.getElementById("problem").textContent.includes("Threads are off")');
    refuse = false;
    await page.press('o', ['alt']);
    await page.until('window.opened === "https://t.me/kitchen_bot/812"');
    await page.until('document.getElementById("telegram").href === "https://t.me/kitchen_bot/812"');
    expect(await page.evaluate('document.getElementById("problem").hidden')).toBe(true);
    // A new one there starts empty.
    await page.press('n', ['ctrl', 'alt']);
    expect(await title()).toBe('New thread');
    expect(await page.evaluate(`${box}.value`)).toBe('');
    expect(await waiting()).toEqual([]);
    fs.rmSync(fixture.file(OWN));
    fixture.write([...threads, lost]);
    await goTo('/work/mealplan');
    await page.until('document.querySelector(".row:not(.new)").textContent.startsWith("Thread 1")');
    await page.press('1', ['alt'], 'Digit1');
    expect(await title()).toBe('Thread 1');
  }, 15_000);

  it('has the threads you are about to start in the list, for as long as there is something in them', async () => {
    const fresh = () => page.evaluate<string[]>('[...document.querySelectorAll(".row.new")].map((row) => [...row.querySelectorAll(".name, .draft")].map((e) => e.textContent).filter(Boolean).join("|"))');
    const box = () => page.evaluate<string>('document.getElementById("message").value');
    const at = (row: string, event: string) => page.evaluate(`${row}.dispatchEvent(new MouseEvent('${event}', { bubbles: true }))`);
    const named = (name: string) => `[...document.querySelectorAll('.row')].find((row) => row.querySelector('.name').textContent === '${name}')`;
    const another = () => page.press('n', ['ctrl', 'alt']);
    await page.press('1', ['ctrl'], 'Digit1');
    await at(named('Thread 1'), 'mousedown');
    status.push({ key: '5:3', state: 'waiting', since: Date.now() });
    await page.until('document.querySelector(".row").matches(".waiting")');

    await another();
    expect(await fresh()).toEqual(['New thread']);
    // Below what waits on you, and above the rest.
    expect(await page.evaluate('document.querySelectorAll(".row")[1].matches(".new.open")')).toBe(true);
    status.length = 0;
    await page.until('!document.querySelector(".row.waiting")');
    await another();
    expect(await fresh()).toEqual(['New thread']);
    await page.press('q', ['alt']);
    expect([await title(), await fresh()]).toEqual(['Thread 1', []]);

    await another();
    await page.type('fix the oven\nit is cold');
    expect(await fresh()).toEqual(['fix the oven|Draft']);
    await another();
    await page.type('   ');
    await page.press('q', ['alt']);
    expect([await box(), await fresh()]).toEqual(['fix the oven\nit is cold', ['fix the oven|Draft']]);
    await another();
    await page.type('buy flour');
    expect(await fresh()).toEqual(['buy flour|Draft', 'fix the oven|Draft']);
    await page.press('ArrowDown', ['alt']);
    expect(await box()).toBe('fix the oven\nit is cold');

    // Esc goes to the thread you came from, past the other drafts, and keeps what you typed.
    await page.press('Escape');
    expect([await title(), await fresh()]).toEqual(['Thread 1', ['buy flour|Draft', 'fix the oven|Draft']]);
    await page.press('Escape');
    expect(await title()).toBe('Thread 1');
    await another();
    await page.press('Escape');
    expect([await title(), await fresh()]).toEqual(['Thread 1', ['buy flour|Draft', 'fix the oven|Draft']]);
    await at(named('fix the oven'), 'mousedown');

    // A project opens where you left it, and a page too.
    await page.press('Tab', ['ctrl']);
    expect(await title()).not.toBe('New thread');
    expect(await fresh()).toEqual([]);
    await page.press('Tab', ['ctrl', 'shift']);
    expect(await box()).toBe('fix the oven\nit is cold');
    await page.send('Page.reload');
    await page.until('document.querySelectorAll(".row.new").length === 2');
    expect(await box()).toBe('fix the oven\nit is cold');

    // What you left in a thread that is there shows as well.
    await at(named('Thread 2'), 'mousedown');
    await page.type('wait, also');
    expect(await page.evaluate(`${named('Thread 2')}.querySelector('.draft').textContent`)).toBe('');
    await at(named('buy flour'), 'mousedown');
    expect(await page.evaluate(`${named('Thread 2')}.querySelector('.draft').textContent`)).toBe('Draft');

    // Another tab has its own say, and leaves the rest as it is.
    await settle(500);
    await page.evaluate(`(async () => {
      const tab = document.body.appendChild(document.createElement('iframe'));
      const drafts = JSON.parse(localStorage.getItem('telecoder:drafts'));
      const key = Object.keys(drafts).find((key) => drafts[key] === 'buy flour');
      tab.contentWindow.localStorage.setItem('telecoder:drafts', JSON.stringify({ ...drafts, [key]: 'buy sugar', '700/5:4': 'from there' }));
      tab.remove();
    })()`);
    await page.until('document.getElementById("message").value === "buy sugar"');
    expect(await fresh()).toEqual(['buy sugar|Draft', 'fix the oven|Draft']);
    await page.type(' too');
    await settle(500);
    expect(Object.values(JSON.parse(await page.evaluate('localStorage.getItem("telecoder:drafts")'))))
      .toEqual(expect.arrayContaining(['buy sugar too', 'fix the oven\nit is cold', 'from there', 'wait, also']));

    // One that doesn't start stays, with what you sent.
    setWebThreads({ start: async () => { throw new Error('The oven is off.'); }, putInTelegram: async () => '', restore: async () => {} });
    await page.press('Enter');
    await page.until('document.querySelector(".row.new .about").textContent.includes("The oven is off.")');
    await at(named('Thread 1'), 'mousedown');
    expect(await fresh()).toEqual(['buy sugar too', 'fix the oven|Draft']);

    await at(`${named('fix the oven')}.querySelector('.discard')`, 'mousedown');
    await at(`${named('fix the oven')}.querySelector('.discard')`, 'click');
    expect([await title(), await fresh()]).toEqual(['Thread 1', ['buy sugar too']]);
    await at(named('buy sugar too'), 'mousedown');
    await at(`${named('buy sugar too')}.querySelector('.discard')`, 'click');
    expect([await title(), await box(), await fresh()]).toEqual(['Thread 1', '', []]);
    for (const name of ['Thread 2', 'Thread 4', 'Thread 1']) {
      await at(named(name), 'mousedown');
      await page.evaluate('(() => { document.getElementById("message").select(); document.execCommand("delete"); })()');
    }
    expect(await page.evaluate('[...document.querySelectorAll(".draft")].some((mark) => mark.textContent)')).toBe(false);
    await goTo('/work/mealplan');
    // The refused start is one the browser logs.
    page.errors.length = 0;
  }, 30_000);

  it('says what the thread runs on and how full it is, as it goes', async () => {
    const bar = () => page.evaluate<string[]>('[...document.querySelectorAll("#status > :not([hidden])")].map((e) => e.textContent)');
    fixture.append(1, { type: 'assistant', uuid: 'usage-1', effort: 'high', message: {
      role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'thinking', thinking: '…' }],
      usage: { input_tokens: 1000, cache_read_input_tokens: 340_000, output_tokens: 1000 },
    } });
    await page.until('document.querySelector("#status .model").textContent === "opus-5-6"');
    expect(await bar()).toEqual(['opus-5-6', 'high effort', '34% context, 342k of 1.0M', '1 task']);
    expect(await page.evaluate('document.querySelector("#status .gauge i").style.width')).toBe('34%');
    expect(await page.evaluate('document.querySelector("#status .context").dataset.health')).toBe('high');
  });

  it('follows the thread as it grows fast, and stops only when you scroll up', async () => {
    for (let i = 0; i < 15; i++) {
      fixture.append(1, reply(`Part ${i}\n\n${paragraph.repeat(i % 4 + 1)}`));
      await settle(60);
    }
    await page.until('document.querySelector(".scroller:not(.away) .item:last-child").textContent.includes("Part 14")');
    await settle();
    expect(await page.evaluate(TO_END)).toBeLessThan(2);
    // A box that gets taller doesn't cover the end.
    await page.type('a\nb\nc\nd\ne');
    await settle();
    expect(await page.evaluate(TO_END)).toBeLessThan(2);
    await page.evaluate('(() => { const box = document.getElementById("message"); box.select(); document.execCommand("delete"); })()');

    await page.press('PageUp');
    await settle(200);
    const before = await topItem();
    fixture.append(1, reply('While you read'));
    await page.until('document.getElementById("to-end").classList.contains("unseen")');
    expect(await topItem()).toBe(before);
    await page.evaluate('document.getElementById("to-end").click()');
    await settle();
    expect(await page.evaluate(TO_END)).toBeLessThan(2);
    expect(await page.evaluate('document.getElementById("to-end").hidden')).toBe(true);
  }, 20_000);

  /** A middle click beside the text, where no link can be, and then the mouse this much further down. */
  const middleClickAndMove = async (on: Page, by: number, { x = 480, y = 450 } = {}) => {
    await mouse(on, 'mouseMoved', x, y);
    await click(on, x, y, 'middle');
    for (let n = 1; n <= 5; n++) await mouse(on, 'mouseMoved', x, y + (by * n) / 5);
  };
  const mouse = (on: Page, type: string, x: number, y: number, button = 'none') =>
    on.send('Input.dispatchMouseEvent', { type, x, y, button, clickCount: type === 'mouseMoved' ? 0 : 1 });
  const click = async (on: Page, x: number, y: number, button: string) => {
    await mouse(on, 'mousePressed', x, y, button);
    await mouse(on, 'mouseReleased', x, y, button);
  };
  /** The same, with the button still down. */
  const middleHoldAndMove = async (on: Page, by: number, { x = 480, y = 450 } = {}) => {
    await mouse(on, 'mouseMoved', x, y);
    await mouse(on, 'mousePressed', x, y, 'middle');
    for (let n = 1; n <= 5; n++) await on.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: y + (by * n) / 5, button: 'middle', buttons: 4 });
  };
  const TOP = 'document.querySelector(".scroller:not(.away)").scrollTop';
  const MARKER = 'document.querySelector(".autoscroll")';
  const standsStill = async () => {
    await page.until(`!${MARKER}`);
    // What you see, and not scrollTop: that changes as the heights above turn out different from the guess.
    const seen = '(() => { const item = document.elementFromPoint(800, 450).closest(".item, .content"); window.seen ??= item; return Math.round(window.seen.getBoundingClientRect().top); })()';
    await page.evaluate('window.seen = undefined');
    await settle(50);
    const at = await page.evaluate<number>(seen);
    await settle(200);
    expect(Math.abs(await page.evaluate<number>(seen) - at)).toBeLessThan(2);
  };

  it('scrolls with the mouse after a middle click, until a click, a key or the wheel', async () => {
    await page.press('End', ['ctrl']);
    await page.until(`${TO_END} < 2`);
    const end = await page.evaluate<number>(TOP);
    const title = await page.evaluate('document.getElementById("title").textContent');

    // Slow, close to where you clicked. It counts as leaving the end all the same.
    await middleClickAndMove(page, -20);
    await page.until(`${TO_END} > 45`);
    await page.until('!document.getElementById("to-end").hidden');
    await middleClickAndMove(page, 0);
    await standsStill();

    await middleClickAndMove(page, -150);
    await page.until(`${TOP} < ${end - 800}`);
    // On a thread in the list: this click stops the scrolling and opens nothing.
    await click(page, 200, 300, 'left');
    await standsStill();
    expect(await page.evaluate('document.getElementById("title").textContent')).toBe(title);

    const up = await page.evaluate<number>(TOP);
    await middleClickAndMove(page, 150);
    await page.until(`${TOP} > ${up + 200}`);
    await page.press('Escape');
    await standsStill();

    // Held down: letting go stops it, and the click that comes of that doesn't start it again.
    const from = await page.evaluate<number>(TOP);
    await middleHoldAndMove(page, -150);
    await page.until(`${MARKER} && ${TOP} < ${from - 300}`);
    await mouse(page, 'mouseReleased', 480, 300, 'middle');
    await standsStill();
    expect(await page.evaluate(MARKER)).toBeNull();

    await middleClickAndMove(page, 0);
    await page.until(MARKER);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 800, y: 450, deltaX: 0, deltaY: -50 });
    await page.until(`!${MARKER}`);

    // On a link it opens a tab, and in the message box it pastes.
    const link = await page.evaluate<{ x: number; y: number }>(`(() => {
      const shown = [...document.querySelectorAll('.scroller:not(.away) a[href]')].map((a) => a.getClientRects()[0]).find((r) => r && r.top > 150 && r.bottom < 700);
      return { x: shown.x + 5, y: shown.y + 5 };
    })()`);
    const notStarted = `(() => { document.elementFromPoint(${link.x}, ${link.y}).dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })); return ${MARKER}; })()`;
    expect(await page.evaluate(notStarted)).toBeNull();
    const box = await page.evaluate<{ x: number; y: number }>('(() => { const { x, y } = document.getElementById("message").getBoundingClientRect(); return { x: x + 20, y: y + 10 }; })()');
    await middleClickAndMove(page, -100, box);
    expect(await page.evaluate(MARKER)).toBeNull();
    expect(page.errors).toEqual([]);
    // It did, if an earlier test had something selected.
    await page.evaluate('(() => { const box = document.getElementById("message"); box.value = ""; box.dispatchEvent(new Event("input", { bubbles: true })); })()');
    await page.press('End', ['ctrl']);
  }, 30_000);

  it('leaves that to a browser that does it itself', async () => {
    const other = await openChrome(`${await page.evaluate<string>('location.origin')}/#${TOKEN}`, { flags: ['--enable-features=MiddleClickAutoscroll'] });
    try {
      await other.until('document.querySelector(".scroller:not(.away) .item")');
      await settle(500);
      const end = await other.evaluate<number>(TOP);
      await other.evaluate(`window.markers = 0; new MutationObserver(() => { if (${MARKER}) window.markers++; }).observe(document.body, { childList: true })`);
      await middleClickAndMove(other, -150);
      await other.until(`${TOP} < ${end - 500}`);
      expect(await other.evaluate('window.markers')).toBe(0);

      // Held down too, fast and slow, and where it can't go any further.
      for (const by of [-150, -24, 24, 150]) {
        await click(other, 480, 450, 'left');
        await other.press(by < 0 ? 'End' : 'Home', ['ctrl']);
        await settle(300);
        for (const way of [-by, by]) {
          const before = await other.evaluate<number>(TOP);
          await middleHoldAndMove(other, way);
          if (way === by) await other.until(`Math.abs(${TOP} - ${before}) > 20`);
          else await settle(300);
          await settle(300);
          await mouse(other, 'mouseReleased', 480, 450 + way, 'middle');
          await settle(50);
        }
      }
      expect(await other.evaluate('window.markers')).toBe(0);
      expect(other.errors).toEqual([]);
    } finally {
      await other.close();
    }
  }, 30_000);

  it('goes back to the very start of a long thread', async () => {
    // It counts what it has yet to get from the server too.
    expect(await page.evaluate('document.querySelector(".scroller:not(.away) .item").textContent.startsWith("Question 0:")')).toBe(false);
    const [at, of] = (await position()).split(' / ').map(Number);
    expect(of).toBeGreaterThanOrEqual(100);
    expect(at).toBe(of);
    await page.press('Home', ['ctrl']);
    await page.until('document.querySelector(".scroller:not(.away) .item").textContent.startsWith("Question 0:")');
    await settle(200);
    expect(JSON.parse(await topItem())[0]).toMatch(/^Question 0:/);
    expect(await position()).toBe(`1 / ${of}`);
    await page.press('n', ['alt']);
    await settle();
    expect(JSON.parse(await topItem())[0]).toMatch(/^Question 1:/);
    await page.press('p', ['alt']);
    await settle();
    expect(JSON.parse(await topItem())[0]).toMatch(/^Question 0:/);
  }, 20_000);

  it('jumps between your prompts with the buttons beside the thread', async () => {
    const shown = async () => JSON.parse(await page.evaluate<string>(
      'JSON.stringify([...document.querySelectorAll("#jumps button")].filter((b) => getComputedStyle(b).visibility === "visible").map((b) => b.id))'));
    const click = async (id: string) => {
      await page.evaluate(`document.getElementById("${id}").click()`);
      await settle(200);
    };
    // At the very start, where the test before this one left it.
    expect(await shown()).toEqual(['to-next', 'to-end']);
    const of = await page.evaluate<number>('document.querySelectorAll(".scroller:not(.away) .content .item.prompt").length');
    expect(await position()).toBe(`1 / ${of}`);
    await click('to-next');
    expect(JSON.parse(await topItem())[0]).toMatch(/^Question 1:/);
    expect(await position()).toBe(`2 / ${of}`);
    expect(await shown()).toEqual(['to-start', 'to-previous', 'to-next', 'to-end']);
    await click('to-end');
    expect(await page.evaluate(TO_END)).toBeLessThan(2);
    expect(await shown()).toEqual(['to-start', 'to-previous']);
    expect(await position()).toBe(`${of} / ${of}`);
    const above = await page.evaluate<string>(`(() => {
      const pane = document.querySelector('.scroller:not(.away)');
      const top = pane.getBoundingClientRect().top;
      return [...pane.querySelectorAll('.content .item.prompt')].filter((p) => p.getBoundingClientRect().top < top - 4).at(-1).textContent.slice(0, 40);
    })()`);
    await click('to-previous');
    expect(JSON.parse(await topItem())[0]).toBe(above);
    expect(await position()).toBe(await page.evaluate(`(() => {
      const pane = document.querySelector('.scroller:not(.away)');
      const prompts = [...pane.querySelectorAll('.content .item.prompt')];
      const at = prompts.findIndex((p) => p.getBoundingClientRect().top >= pane.getBoundingClientRect().top);
      return (at + 1) + ' / ' + prompts.length;
    })()`));
    expect(await shown()).toEqual(['to-start', 'to-previous', 'to-next', 'to-end']);
    await click('to-start');
    expect(JSON.parse(await topItem())[0]).toMatch(/^Question 0:/);
    expect(await shown()).toEqual(['to-next', 'to-end']);
    expect(await page.evaluate('document.getElementById("to-previous").title')).toBe('Previous prompt of yours (Alt P)');
    expect(await page.evaluate('document.getElementById("to-start").title')).toBe('Go to the start of the thread (Alt Shift P)');
    // The keys for it work while you are typing something too.
    await page.type('half a message');
    for (const [start, end, mods] of [['P', 'N', ['alt', 'shift']], ['Home', 'End', ['alt']]] as const) {
      await page.press(end, [...mods]);
      await settle(200);
      expect(await page.evaluate(TO_END)).toBeLessThan(2);
      await page.press(start, [...mods]);
      await settle(200);
      expect(JSON.parse(await topItem())[0]).toMatch(/^Question 0:/);
    }
    expect(await page.evaluate('document.getElementById("message").value')).toBe('half a message');
    await page.evaluate('(() => { const box = document.getElementById("message"); box.select(); document.execCommand("delete"); })()');
    // A tap leaves the keyboard of a phone down, a click gets you back to typing.
    const focused = (pointerType: string) => page.evaluate(`(() => {
      document.activeElement.blur();
      document.getElementById("to-end").dispatchEvent(new PointerEvent("click", { bubbles: true, pointerType: "${pointerType}" }));
      return document.activeElement.id;
    })()`);
    expect(await focused('touch')).toBe('');
    expect(await focused('mouse')).toBe('message');
  }, 20_000);

  it('finds a thread as you type, a deleted one too', async () => {
    await page.press('k', ['ctrl']);
    await page.type('lost found');
    await page.until('document.querySelectorAll(".row").length === 1');
    await page.press('Enter');
    expect(await title()).toBe('Lost and found');
    await page.until('document.querySelector(".scroller:not(.away) .item")?.textContent === "where is it"');
    expect(await page.evaluate('document.getElementById("search").value')).toBe('');
  });

  it('says that a conversation is gone, above what the bot said since', async () => {
    const open = await title();
    const cleared = { id: 91, title: 'Cleared out', project: '/old/mealplan', records: [] };
    fixture.write([...threads, lost, cleared]);
    const feed = path.join(fixture.dir, `chat-feed-${BOT}.json`);
    const before = fs.existsSync(feed) ? fs.readFileSync(feed, 'utf8') : undefined;
    const said = { id: 3_900_000_001, chatId: 5, sessionKey: `5:${cleared.id}`, at: Date.now(), kind: 'said', text: 'Kitchen restarted', rows: [] };
    fs.writeFileSync(feed, JSON.stringify({ entries: [said] }));
    await page.press('k', ['ctrl']);
    await page.type('cleared out');
    await page.until('document.querySelectorAll(".row").length === 1');
    await page.press('Enter');
    await page.until('document.querySelector(".scroller:not(.away) .item")?.textContent === "Kitchen restarted"');
    const shown = () => page.evaluate<string>('document.querySelector(".scroller:not(.away)").textContent');
    expect(await shown()).toMatch(/^This conversation is no longer on the server[^]*Kitchen restarted\s*$/);
    // It stays when the bot says more.
    fs.writeFileSync(feed, JSON.stringify({ entries: [said, { ...said, id: said.id + 1, text: 'And again' }] }));
    await page.until('document.querySelectorAll(".scroller:not(.away) .item").length === 2');
    expect(await shown()).toMatch(/^This conversation is no longer on the server[^]*And again\s*$/);
    if (before === undefined) fs.rmSync(feed);
    else fs.writeFileSync(feed, before);
    fixture.write([...threads, lost]);
    await page.press('k', ['ctrl']);
    await page.type(open);
    await page.until('document.querySelectorAll(".row").length === 1');
    await page.press('Enter');
    expect(await title()).toBe(open);
  });

  it('goes on to the next thread when you delete the open one, from where it was in the list', async () => {
    const openThread = async (name: string) => {
      await page.press('k', ['ctrl']);
      await page.type(name);
      await page.press('Enter');
      expect(await title()).toBe(name);
    };
    const top = (name: string) => page.until(`document.querySelector('.row .name').textContent === '${name}'`);
    const write = (id: number, change: object) => fixture.write([...threads.map((thread) => (thread.id === id ? { ...thread, ...change } : thread)), lost]);
    await openThread('Thread 12');
    await page.type('/threaddelete');
    await page.press('Enter');
    // The question whether you're sure puts it on top.
    write(12, { minutesAgo: 0 });
    await top('Thread 12');
    expect(await title()).toBe('Thread 12');
    write(12, { minutesAgo: 0, deleted: true });
    await page.until('document.getElementById("title").textContent !== "Thread 12"');
    expect(await title()).toBe('Thread 13');
    expect(await page.evaluate('[...document.querySelectorAll(".row .name")].some((name) => name.textContent === "Thread 12")')).toBe(false);

    // The last one has none below it.
    await openThread('Thread 15');
    await page.type('/threaddelete -y');
    await page.press('Enter');
    write(15, { deleted: true });
    await page.until('document.getElementById("title").textContent !== "Thread 15"');
    expect(await title()).toBe('Thread 14');

    // One that is deleted somewhere else stays open: you may be reading it.
    write(14, { deleted: true });
    await page.until('document.getElementById("where").textContent.includes("deleted")');
    expect(await title()).toBe('Thread 14');
    fixture.write([...threads, lost]);
    await page.until('!document.getElementById("where").textContent.includes("deleted")');
  }, 20_000);

  it('has the deleted threads of the project in a section of their own, and restores one', async () => {
    const two = [{ ...lost, deletedAt: Date.now() - 60_000 }, { ...threads[13]!, deleted: true, deletedAt: Date.now() - 3_600_000 }];
    const write = (...gone: object[]) => fixture.write([...threads.filter((thread) => !gone.some((one) => (one as typeof thread).id === thread.id)), ...gone as typeof threads]);
    const names = () => page.evaluate<string[]>('[...document.querySelectorAll(".row.deleted .name")].map((name) => name.textContent)');
    const section = '.section';
    await page.press('k', ['ctrl']);
    await page.type('thread 3');
    await page.press('Enter');
    write(...two);
    await page.until(`document.querySelector('${section} .count')?.textContent === '2'`);
    expect(await names()).toEqual([]);
    // In sight, without scrolling to the end of the list.
    const inSight = () => page.evaluate<boolean>(`(() => {
      const [list, section] = [document.getElementById('list'), document.querySelector('${section}')].map((e) => e.getBoundingClientRect());
      return section.top >= list.top - 1 && section.bottom <= list.bottom + 1;
    })()`);
    expect(await inSight()).toBe(true);
    await page.evaluate(`document.querySelector('${section}').click()`);
    // The one deleted last is on top.
    expect(await names()).toEqual(['Lost and found', 'Thread 14']);
    expect(await inSight()).toBe(true);
    expect(await page.evaluate('document.activeElement.id')).toBe('message');

    const asked: string[] = [];
    setWebThreads({
      start: async () => { throw new Error('no'); }, putInTelegram: async () => '',
      restore: async (key) => {
        asked.push(key);
        if (asked.length === 1) throw new Error('Its folder is gone: /work/mealplan');
        if (key === '5:90') write({ ...lost, deleted: false, minutesAgo: 0 }, two[1]!);
        else write({ ...lost, deleted: false, minutesAgo: 0 });
      },
    });
    const press = (name: string) => page.evaluate(`[...document.querySelectorAll('.row.deleted')].find((row) => row.textContent.includes('${name}')).querySelector('.restore').click()`);
    await press('Lost');
    await page.until('document.getElementById("problem").textContent === "Not restored: Its folder is gone: /work/mealplan"');
    expect(await title()).toBe('Thread 3');
    await press('Lost');
    await page.until('document.getElementById("title").textContent === "Lost and found"');
    await page.until(`document.querySelector('${section} .count').textContent === '1'`);
    expect(await names()).toEqual(['Thread 14']);
    expect(await page.evaluate('document.getElementById("restore").hidden')).toBe(true);
    expect(await page.evaluate('document.getElementById("message").disabled')).toBe(false);

    // From the thread itself, with the section closed.
    await page.press('d', ['alt']);
    expect(await names()).toEqual([]);
    await page.press('k', ['ctrl']);
    await page.type('thread 14');
    await page.press('Enter');
    expect(await names()).toEqual(['Thread 14']);
    expect(await page.evaluate('document.getElementById("restore").hidden')).toBe(false);
    await page.press('r', ['alt']);
    await page.until(`!document.querySelector('${section}') && document.getElementById("restore").hidden`);
    expect(asked).toEqual(['5:90', '5:90', '5:14']);
    expect(await title()).toBe('Thread 14');
    fixture.write([...threads, lost]);
    await page.until(`document.querySelector('${section}')`);
  }, 20_000);

  it('runs a command from the palette, and closes it with Escape', async () => {
    await page.press('P', ['ctrl', 'shift']);
    await page.type('list 3');
    await page.press('Enter');
    expect(await title()).toBe('Thread 3');
    await page.press('F1');
    expect(await page.evaluate('document.getElementById("overlay").hidden')).toBe(false);
    await page.press('Escape');
    expect(await page.evaluate('document.getElementById("overlay").hidden')).toBe(true);
  });

  it('takes new shortcuts without a reload', async () => {
    fs.writeFileSync(path.join(fixture.dir, 'web-shortcuts.json'), '[{ "command": "thread_5", "keys": "ctrl+j" }, { "command": null, "keys": "alt+1" }]');
    await settle(900);
    await page.press('j', ['ctrl']);
    expect(await title()).toBe('Thread 5');
    await page.press('1', ['alt'], 'Digit1');
    expect(await title()).toBe('Thread 5');
  });

  it('opens where you left it, from what the browser kept', async () => {
    await settle(1500);
    // Nothing from the server this time: what shows is the browser's own copy.
    await page.send('Network.setBlockedURLs', { urls: ['*/api/*'] });
    await page.send('Page.reload');
    await page.until('document.getElementById("title")?.textContent === "Thread 5" && document.querySelectorAll(".scroller:not(.away) .item").length > 10');
    await page.until('!document.getElementById("offline").hidden', 15_000);
    await page.send('Network.setBlockedURLs', { urls: [] });
    page.errors.length = 0;
    await page.until('document.getElementById("offline").hidden', 15_000);
    expect(page.errors.filter((error) => !error.includes('ERR_BLOCKED_BY_CLIENT'))).toEqual([]);
  }, 30_000);

  it('loads itself again when the server is of a new build, with what you were typing', async () => {
    const { port } = web.server.address() as AddressInfo;
    await page.evaluate('window.before = true');
    await page.type('half a sent');
    await web.close();
    await startWeb('build-2', port);
    await page.until('window.before === undefined && document.querySelector(".item") !== null', 30_000);
    expect(await page.evaluate('document.getElementById("message").value')).toBe('half a sent');
    // Only the once.
    await page.evaluate('window.before = true');
    await settle(1500);
    expect(await page.evaluate('window.before')).toBe(true);
    page.errors.length = 0;
  }, 45_000);

  it('keeps the key from its link, and gets nothing from the server without the right one', async () => {
    const kept = () => page.evaluate<string>('localStorage.getItem("telecoder:token")');
    const asked = (path: string) => `performance.getEntriesByType("resource").filter((entry) => entry.name.endsWith("${path}"))`;
    const origin = await page.evaluate<string>('location.origin');
    // Out of the address bar, where it would end up in the history and in what is shared of the screen.
    expect(await page.evaluate<string>('location.href')).toBe(`${origin}/`);
    expect(await kept()).toBe(TOKEN);

    // A link with a made-up key, as any page can have, doesn't take the place of the one that works.
    await page.evaluate(`location.hash = "${'x'.repeat(43)}"`);
    await page.until(`location.hash === "" && ${asked('/api/check')}.some((entry) => entry.responseStatus === 401)`);
    await page.until(`${asked('/api/open')}.some((entry) => entry.responseStatus === 200)`);
    expect(await kept()).toBe(TOKEN);

    // An old key: the app says so, and no conversation comes.
    await page.evaluate(`localStorage.setItem("telecoder:token", "${'y'.repeat(43)}")`);
    await page.send('Page.reload');
    await page.until('document.getElementById("offline")?.hidden === false && document.getElementById("offline").textContent.includes("key")', 15_000);
    expect(await page.evaluate<boolean>(`${asked('/api/open')}.every((entry) => entry.responseStatus === 401)`)).toBe(true);

    // And the link lets it in again.
    await page.evaluate(`location.hash = "${TOKEN}"`);
    await page.until(`location.hash === "" && ${asked('/api/open')}.some((entry) => entry.responseStatus === 200)`, 15_000);
    expect(await kept()).toBe(TOKEN);
    expect(await page.evaluate<boolean>('document.getElementById("offline").hidden')).toBe(true);
  }, 60_000);
});
