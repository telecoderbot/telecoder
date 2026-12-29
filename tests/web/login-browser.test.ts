/** Signing in at the app's address on the internet, in a real browser. */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as net from 'net';
import * as path from 'path';
import { Login } from '../../src/web/login.js';
import { createWebServer, setLoginLink, type WebServer } from '../../src/web/server.js';
import { codeAt, stepAt } from '../../src/web/totp.js';
import { CHROME, openChrome, type Page } from '../helpers/chrome.js';
import { makeFixture, reply, user, type Fixture } from './fixture.js';

const PASSWORD = 'correct horse battery';
const freePort = () => new Promise<number>((resolve) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as net.AddressInfo;
    probe.close(() => resolve(port));
  });
});

describe.skipIf(!CHROME)('signing in in a browser', () => {
  let fixture: Fixture;
  let web: WebServer;
  let page: Page;
  let login: Login;
  // Browsers take localhost for as safe as HTTPS.
  let address: { origin: string; host: string };
  let secret = '';

  const fill = async (name: string, text: string, nth = 0) => {
    await page.evaluate(`(() => { const input = document.querySelectorAll('.panel input[name=${name}]')[${nth}]; input.focus(); input.select(); })()`);
    await page.type(text);
  };
  const press = (text: string) => page.evaluate(`[...document.querySelectorAll('.panel button')].find((b) => b.textContent === ${JSON.stringify(text)}).click()`);
  const shows = (text: string) => page.until(`document.querySelector('.panel')?.textContent.includes(${JSON.stringify(text)})`);
  const isIn = () => page.until('document.getElementById("overlay")?.hidden && document.querySelector(".item")');
  /** A page navigation and not just another #. */
  const goto = async (url: string) => {
    await page.send('Page.navigate', { url: 'about:blank' });
    await page.until('location.href === "about:blank"');
    await page.goto(url);
  };
  const keptThreads = () => page.evaluate<number>(`new Promise((resolve) => {
    const opening = indexedDB.open('telecoder');
    opening.onsuccess = () => {
      const { result } = opening;
      const counting = result.transaction('conversations').objectStore('conversations').count();
      counting.onsuccess = () => { result.close(); resolve(counting.result); };
    };
  })`);

  beforeAll(async () => {
    fixture = makeFixture([{ id: 1, title: 'Import fix', records: [user('Why does it fail?'), reply('It reads the file twice.')] }]);
    const appDir = path.join(fixture.dir, 'app');
    execFileSync(process.execPath, ['scripts/build-web.mjs', appDir]);
    const port = await freePort();
    address = { origin: `http://localhost:${port}`, host: `localhost:${port}` };
    login = new Login(fixture.dir);
    web = createWebServer({ appDir, token: 'k'.repeat(43), address, stateDir: fixture.dir, watchDir: path.join(fixture.dir, 'watch') });
    await new Promise<void>((resolve) => web.publicServer!.listen(port, '127.0.0.1', resolve));
    page = await openChrome(address.origin);
  }, 60_000);
  afterAll(async () => {
    await page?.close();
    await web?.close();
    fixture?.remove();
  }, 30_000);

  it('asks to sign in, and shows nothing else', async () => {
    await shows('telecoder web set-login');
    await page.press('Escape');
    expect(await page.evaluate('document.getElementById("overlay").hidden')).toBe(false);
    expect(await page.evaluate('document.activeElement.name')).toBe('password');
    expect(await page.evaluate('document.body.textContent.includes("Import fix")')).toBe(false);
  });

  it('sets the password and the authenticator app at the link, once', async () => {
    const link = setLoginLink(address, login.makeLink());
    await goto(link);
    await page.until('document.querySelector(".qr path")');
    expect(await page.evaluate('location.href')).toBe(`${address.origin}/`);
    secret = (await page.evaluate<string>('document.querySelector(".connect code").textContent')).replaceAll(' ', '');
    expect(await page.evaluate('document.querySelector(".connect a").href')).toContain(secret);
    await fill('password', PASSWORD);
    await fill('password', 'something different', 1);
    await fill('digits', codeAt(secret, stepAt(Date.now())));
    await press('Save and sign in');
    await shows('The two passwords differ');
    await fill('password', PASSWORD, 1);
    await fill('digits', codeAt(secret, stepAt(Date.now())));
    await press('Save and sign in');
    await isIn();
    expect(login.list().map(({ name }) => name)).toEqual(['Chrome on Linux']);
    // No script in the page can get at what keeps it in.
    expect(await page.evaluate('document.cookie')).toBe('');
    await goto(link);
    await shows('This link was used already');
  }, 40_000);

  it('signs out, leaves nothing behind, and signs in again', async () => {
    await goto(address.origin);
    await isIn();
    await page.type('half a sentence');
    await new Promise((resolve) => { setTimeout(resolve, 1500); });
    expect(await keptThreads()).toBe(1);
    await page.press('d', ['ctrl', 'alt']);
    await shows('Chrome on Linux (this one)');
    await press('Sign out here');
    await page.until('document.querySelector("form.panel.access")');
    expect(await keptThreads()).toBe(0);
    expect(await page.evaluate('JSON.stringify(localStorage).includes("half a sentence")')).toBe(false);

    const next = codeAt(secret, stepAt(Date.now()) + 1);
    await fill('password', 'a wrong password');
    await fill('digits', next);
    await press('Sign in');
    await shows('That password and code don\'t fit');
    await fill('password', PASSWORD);
    await fill('digits', next);
    // Enter does it as well.
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
    await isIn();
  }, 40_000);

  it('is out when it is signed out elsewhere, and drops its threads', async () => {
    // As the command on the server does.
    login.remove(login.list()[0]!.id);
    await page.until('document.querySelector("form.panel.access")?.textContent.includes("Password")');
    expect(await keptThreads()).toBe(0);
  }, 20_000);
});
