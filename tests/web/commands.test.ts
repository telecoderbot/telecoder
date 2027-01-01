/** How the slash commands get from a bot to the web app. */

import { afterEach, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'net';
import * as path from 'path';
import { setCommandLister, setStatusSource, startWatchServer, stopWatchServer } from '../../src/claude/pty-watch.js';
import { createWebServer, type WebServer } from '../../src/web/server.js';
import { BOT, makeFixture, user, type Fixture } from './fixture.js';

const TOKEN = 'k'.repeat(43);
let fixture: Fixture;
let web: WebServer;

afterEach(async () => {
  await web.close();
  stopWatchServer();
  setStatusSource(null);
  setCommandLister(null);
  fixture.remove();
});

it('asks the bot of a thread for the commands that work there', async () => {
  fixture = makeFixture([{ id: 2, title: 'Short', records: [user('hi')] }]);
  const watchDir = path.join(fixture.dir, 'watch');
  web = createWebServer({ appDir: fixture.dir, token: TOKEN, stateDir: fixture.dir, watchDir });
  await new Promise<void>((resolve) => web.server.listen(0, '127.0.0.1', resolve));
  const at = `http://localhost:${(web.server.address() as AddressInfo).port}`;
  const ask = (key = `${BOT}/5:2`, token = TOKEN) => fetch(`${at}/api/commands`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ key }),
  });
  // An app that is open has the server look for bots.
  const open = new AbortController();
  await fetch(`${at}/api/events?client=client-one&token=${TOKEN}`, { signal: open.signal, headers: { 'sec-fetch-site': 'same-origin' } });
  setStatusSource({ botId: BOT, read: () => ({ threads: [], unjudged: 0 }), judge: async () => true });
  await startWatchServer('kitchen_bot', watchDir);
  await vi.waitFor(async () => expect(await (await ask()).text()).toContain("isn't answering"), { timeout: 10_000, interval: 100 });

  const asked: string[] = [];
  setCommandLister(async (key) => {
    asked.push(key);
    return { commands: [{ name: 'model', description: 'Switch AI model' }], partial: true };
  });
  expect(await (await ask()).json()).toEqual({ commands: [{ name: 'model', description: 'Switch AI model' }], partial: true });
  expect(asked).toEqual(['5:2']);
  expect((await ask(undefined, 'wrong')).status).toBe(401);
  expect((await ask(`${BOT}/5:404`)).status).toBe(404);
  open.abort();
}, 15_000);
