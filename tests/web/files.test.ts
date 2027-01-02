/** The files bots sent, as the web app gets them: what opens, what is downloaded, and that nothing in them gets at the app. */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import { feedFileName, feedFilePath, type FeedEntry } from '../../src/telegram/chat-feed-file.js';
import type { ItemsMessage } from '../../src/web/protocol.js';
import { createWebServer, type WebServer } from '../../src/web/server.js';
import { CHROME, openChrome, type Page } from '../helpers/chrome.js';
import { BOT, makeFixture, reply, user, type Fixture } from './fixture.js';

const TOKEN = 'k'.repeat(43);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
/** Says in its title what it got at. */
const PROBE = `<!doctype html><title>?</title><p>A report</p><script>
  let got = [];
  try { got.push('storage ' + localStorage.length); } catch {}
  fetch('/api/check').then((r) => got.push('api ' + r.status), () => {}).then(() => fetch('/app.css')).then(() => got.push('page'), () => {})
    .then(() => { document.title = 'got: ' + got.join(', '); });
</script>`;
const FILES: Record<string, string | Buffer> = {
  'chart.png': PNG,
  'broken.png': 'not a picture',
  'notes.md': '# Plan\n\n- **one**\n\n<script>alert(1)</script>',
  'it\'s "a" (report) é.html': PROBE,
  'drawing.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>',
  'main.ts': 'const a = "é";\n',
  'page': '<script>alert(1)</script>',
  'data.bin': Buffer.from([1, 0, 2, 255]),
  'clip.mp4': Buffer.from('0123456789'),
  'empty.txt': '',
};

let fixture: Fixture;
let web: WebServer;
let port: number;
const names = Object.keys(FILES);
const idOf = (name: string) => String(names.indexOf(name) + 1).padStart(32, 'a');
const say = (change: (entry: FeedEntry) => FeedEntry = (entry) => entry) => fs.writeFileSync(path.join(fixture.dir, feedFileName(BOT)), JSON.stringify({
  entries: names.map((name, i) => change({
    id: 3e9 + i, kind: 'said', sessionKey: '5:1', chatId: 5, at: Date.now(), text: i === 0 ? 'The chart' : '', rows: [],
    file: { name, id: idOf(name), size: Buffer.byteLength(FILES[name]!) },
  })),
}));

beforeAll(async () => {
  fixture = makeFixture([{ id: 1, title: 'Files', records: [user('send them'), reply('Sent.')] }]);
  fs.mkdirSync(path.join(fixture.dir, feedFilePath(BOT)));
  for (const name of names) fs.writeFileSync(path.join(fixture.dir, feedFilePath(BOT, idOf(name))), FILES[name]!);
  say();
  const appDir = path.join(fixture.dir, 'app');
  execFileSync(process.execPath, ['scripts/build-web.mjs', appDir]);
  web = createWebServer({ appDir, token: TOKEN, stateDir: fixture.dir, watchDir: path.join(fixture.dir, 'watch') });
  await new Promise<void>((resolve) => web.server.listen(0, '127.0.0.1', resolve));
  ({ port } = web.server.address() as AddressInfo);
}, 60_000);
afterAll(async () => {
  await web?.close();
  fixture?.remove();
});

/** Without the key: a tab of its own can't send that. */
const get = (url: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: url, agent: false, headers: { host: `localhost:${port}`, 'sec-fetch-site': 'same-origin', ...headers } }, (response) => {
    const chunks: Buffer[] = [];
    response.on('data', (chunk) => chunks.push(chunk));
    response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) }));
  }).on('error', reject);
});
const urlOf = (name: string) => `/file/${idOf(name)}/${encodeURIComponent(name)}`;

describe('the files a bot sent', () => {
  it('are in the thread with where each opens', async () => {
    const response = await fetch(`http://localhost:${port}/api/open`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ key: `${BOT}/5:1` }),
    });
    const items = (await response.json() as ItemsMessage).items.filter(({ file }) => file);
    expect(items.map(({ file }) => file!.name)).toEqual(names);
    expect(items[0]).toMatchObject({ html: expect.stringContaining('The chart'), file: { picture: true, size: PNG.length, url: urlOf('chart.png') } });
    expect(items[3]!.file!.url).toBe(`/file/${idOf(names[3]!)}/it%27s%20%22a%22%20%28report%29%20%C3%A9.html`);
    expect(items[3]!.html).toBeUndefined();
  });

  it('open as what they are, and as text or a download when that isn\'t known', async () => {
    const types = Object.fromEntries(await Promise.all(names.map(async (name) => {
      const { status, headers, body } = await get(urlOf(name));
      expect([name, status, headers['x-content-type-options'], headers['cache-control']]).toEqual([name, 200, 'nosniff', 'no-store']);
      if (name !== 'notes.md') expect(body.equals(Buffer.from(FILES[name]!))).toBe(true);
      return [name, `${headers['content-type']} ${headers['content-disposition']?.split(';')[0]}`];
    })));
    expect(types).toEqual({
      'chart.png': 'image/png inline', 'broken.png': 'image/png inline', 'notes.md': 'text/html; charset=utf-8 undefined',
      [names[3]!]: 'text/html; charset=utf-8 inline', 'drawing.svg': 'image/svg+xml inline', 'main.ts': 'text/plain; charset=utf-8 inline',
      page: 'text/plain; charset=utf-8 inline', 'data.bin': 'application/octet-stream attachment', 'clip.mp4': 'video/mp4 inline', 'empty.txt': 'text/plain; charset=utf-8 inline',
    });
  });

  it('can\'t run a script as the app', async () => {
    for (const name of names) {
      const policy = String((await get(urlOf(name))).headers['content-security-policy']);
      if (/html$|svg$/.test(name)) expect(policy).toMatch(/^sandbox (?!.*allow-same-origin)/);
      else expect(policy).toMatch(/default-src 'none'/);
      expect(policy).not.toContain('\'unsafe-inline\' \'self\'');
    }
    const page = (await get(urlOf('notes.md'))).body.toString();
    expect(page).toContain('<strong>one</strong>');
    expect(page).toContain('&lt;script&gt;');
  });

  it('download under their own name, as they are', async () => {
    const markdown = await get(`${urlOf('notes.md')}?download`);
    expect(markdown.body.toString()).toBe(FILES['notes.md']);
    expect(markdown.headers['content-disposition']).toBe('attachment; filename*=UTF-8\'\'notes.md');
    expect((await get(`${urlOf(names[3]!)}?download`)).headers['content-disposition']).toBe('attachment; filename*=UTF-8\'\'it%27s%20%22a%22%20%28report%29%20%C3%A9.html');
  });

  it('come in parts for a player', async () => {
    const part = async (range: string) => {
      const { status, headers, body } = await get(urlOf('clip.mp4'), { range });
      return [status, headers['content-range'], body.toString()];
    };
    expect(await part('bytes=2-4')).toEqual([206, 'bytes 2-4/10', '234']);
    expect(await part('bytes=7-')).toEqual([206, 'bytes 7-9/10', '789']);
    expect(await part('bytes=-3')).toEqual([206, 'bytes 7-9/10', '789']);
    expect(await part('bytes=5-99')).toEqual([206, 'bytes 5-9/10', '56789']);
    expect(await part('bytes=10-')).toEqual([416, 'bytes */10', '']);
    expect((await part('bytes=x'))[0]).toBe(200);
  });

  it('are only for who knows the address, and not for other sites', async () => {
    expect((await get(urlOf('main.ts'), { 'sec-fetch-site': 'none' })).status).toBe(200);
    for (const site of ['cross-site', 'same-site']) expect((await get(urlOf('main.ts'), { 'sec-fetch-site': site })).status).toBe(403);
    expect((await get(urlOf('main.ts'), { host: 'evil.example' })).status).toBe(403);
    for (const other of [`/file/${'b'.repeat(32)}/main.ts`, '/file/..%2F..%2Fsessions-700.json/x', `/file/${idOf('main.ts')}`]) expect((await get(other)).status).toBe(404);
    // On disk still, and no longer in what the bot said.
    say((entry) => (entry.file!.name === 'main.ts' ? { ...entry, file: { name: 'main.ts' } } : entry));
    expect((await get(urlOf('main.ts'))).status).toBe(404);
    say();
  });
});

describe.skipIf(!CHROME)('the files in a browser', () => {
  let page: Page;
  beforeAll(async () => {
    page = await openChrome(`http://localhost:${port}/#${TOKEN}`);
    await page.until('document.querySelectorAll(".sent-file").length === 10');
  }, 60_000);
  afterAll(async () => { await page?.close(); }, 30_000);

  it('show in the thread, a picture as itself', async () => {
    await page.until('document.querySelector(".sent-file img")?.naturalWidth === 1');
    // What can't be drawn goes by its name.
    await page.until('document.querySelectorAll(".sent-file img").length === 2');
    const [first, second] = await page.evaluate<string[]>('[...document.querySelectorAll(".sent-file")].slice(0, 2).map((f) => f.textContent)');
    expect([first, second]).toEqual([`chart.png${PNG.length} BDownload`, 'broken.png13 BDownload']);
    say((entry) => (entry.file!.name === 'chart.png' ? { ...entry, file: { name: 'chart.png' } } : entry));
    await page.until('document.querySelector(".sent-file").textContent.includes("no copy")');
    expect(await page.evaluate('document.querySelector(".sent-file a, .sent-file img")?.closest(".sent-file").textContent.startsWith("broken")')).toBe(true);
    say();
  });

  it('can\'t get at the app from a page of their own', async () => {
    await page.goto(`http://localhost:${port}${urlOf(names[3]!)}`);
    await page.until('document.title !== "?"');
    expect(await page.evaluate('document.title')).toBe('got:');
    await page.goto(`http://localhost:${port}${urlOf('notes.md')}`);
    await page.until('document.querySelector("strong")?.textContent === "one"');
    expect(await page.evaluate('getComputedStyle(document.body).display + document.title')).toBe('blocknotes.md');
  });
});
