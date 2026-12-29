/** Getting in at the app's address on the internet, in a real browser with a made-up fingerprint reader. */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as net from 'net';
import * as path from 'path';
import { Devices } from '../../src/web/devices.js';
import { createWebServer, inviteLink, type WebServer } from '../../src/web/server.js';
import { CHROME, openChrome, type Page } from '../helpers/chrome.js';
import { makeFixture, reply, user, type Fixture } from './fixture.js';

const freePort = () => new Promise<number>((resolve) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as net.AddressInfo;
    probe.close(() => resolve(port));
  });
});

describe.skipIf(!CHROME)('passkeys in a browser', () => {
  let fixture: Fixture;
  let web: WebServer;
  let page: Page;
  let devices: Devices;
  // Browsers take localhost for as safe as HTTPS.
  let address: { origin: string; host: string; hostname: string };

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
    address = { origin: `http://localhost:${port}`, host: `localhost:${port}`, hostname: 'localhost' };
    devices = new Devices(fixture.dir);
    web = createWebServer({ appDir, token: 'k'.repeat(43), address, stateDir: fixture.dir, watchDir: path.join(fixture.dir, 'watch') });
    await new Promise<void>((resolve) => web.publicServer!.listen(port, '127.0.0.1', resolve));
    page = await openChrome(address.origin);
    await page.send('WebAuthn.enable');
    await page.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
  }, 60_000);
  afterAll(async () => {
    await page?.close();
    await web?.close();
    fixture?.remove();
  }, 30_000);

  it('asks to sign in, and shows nothing else', async () => {
    await shows('Sign in with a passkey');
    await page.press('Escape');
    expect(await page.evaluate('document.getElementById("overlay").hidden')).toBe(false);
    expect(await page.evaluate('document.body.textContent.includes("Import fix")')).toBe(false);
  });

  it('adds the device that opens the link, once', async () => {
    const link = inviteLink(address, devices.invite());
    await goto(link);
    await shows('Add this device');
    expect(await page.evaluate('location.href')).toBe(`${address.origin}/`);
    expect(await page.evaluate('document.querySelector(".panel input").value')).toBe('Chrome on Linux');
    // A click in the panel leaves the name yours to type.
    await page.evaluate('document.querySelector(".panel input").select()');
    await page.type('My laptop');
    await press('Add this device');
    await isIn();
    expect(devices.list().map(({ name }) => name)).toEqual(['My laptop']);
    // No script in the page can get at what keeps it in.
    expect(await page.evaluate('document.cookie')).toBe('');

    await goto(link);
    await press('Add this device');
    await shows('This link was used already');
    // And one that has a passkey doesn't make a second.
    await goto(inviteLink(address, devices.invite()));
    await press('Add this device');
    await shows('has a passkey for the app already');
    expect(devices.list()).toHaveLength(1);
  }, 40_000);

  it('signs out, leaves nothing behind, and signs in again', async () => {
    await goto(address.origin);
    await isIn();
    await page.type('half a sentence');
    await new Promise((resolve) => { setTimeout(resolve, 1500); });
    expect(await keptThreads()).toBe(1);
    await page.press('d', ['ctrl', 'alt']);
    await shows('My laptop (this one)');
    await press('Sign out here');
    await shows('Sign in with a passkey');
    expect(await keptThreads()).toBe(0);
    expect(await page.evaluate('JSON.stringify(localStorage).includes("half a sentence")')).toBe(false);
    await press('Sign in with a passkey');
    await isIn();
  }, 40_000);

  it('adds and removes devices from the app, and is out when it is removed itself', async () => {
    await page.press('d', ['ctrl', 'alt']);
    await shows('My laptop (this one)');
    await press('Add a device');
    await shows('within 10 minutes');
    const link = await page.evaluate<string>('document.querySelector(".panel .link input").value');
    expect(link.startsWith(`${address.origin}/#add=`)).toBe(true);
    expect(devices.isInvited(link.split('#add=')[1]!)).toBe(true);
    // Closed and open again: no typing went to the message box behind it.
    expect(await page.evaluate('document.getElementById("message").value')).toBe('');

    // As the command on the server does.
    devices.remove(devices.list()[0]!.id);
    await page.until('document.querySelector(".panel.access:not(.devices)")?.textContent.includes("Sign in with a passkey")');
    expect(await keptThreads()).toBe(0);
    await press('Sign in with a passkey');
    await shows('isn\'t one of this app, or was removed');
  }, 40_000);
});
