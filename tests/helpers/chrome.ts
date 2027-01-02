/**
 * A headless Chrome for tests that need a real browser, driven over its
 * DevTools protocol with what Node has built in. Tests skip without a Chrome.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Readable, Writable } from 'stream';

export const CHROME = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find((file) => file && fs.existsSync(file));

const MODIFIERS = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

export interface Page {
  /** Run an expression in the page; a promise is waited for. */
  evaluate<T>(expression: string): Promise<T>;
  /** Wait until an expression is true. */
  until(expression: string, timeoutMs?: number): Promise<void>;
  press(key: string, mods?: Array<keyof typeof MODIFIERS>, code?: string): Promise<void>;
  type(text: string): Promise<void>;
  goto(url: string): Promise<void>;
  screenshot(file: string): Promise<void>;
  send(method: string, params?: object): Promise<any>;
  /** What the page logged as an error, or threw. */
  errors: string[];
  close(): Promise<void>;
}

export async function openChrome(
  url: string,
  { width = 1400, height = 900, headers, flags = [] }: { width?: number; height?: number; headers?: Record<string, string>; flags?: string[] } = {},
): Promise<Page> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-chrome-'));
  // Over a pipe: a debugging port would be open to every user of the machine.
  const child = spawn(CHROME!, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run',
    // On a server it waits up to half a minute for a desktop's keyring otherwise.
    '--password-store=basic', '--use-mock-keychain',
    '--no-proxy-server', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--disable-component-update',
    '--remote-debugging-pipe', `--user-data-dir=${profile}`, `--window-size=${width},${height}`, ...flags, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const toChrome = child.stdio[3] as Writable;
  const fromChrome = child.stdio[4] as Readable;

  let id = 0;
  let sessionId: string | undefined;
  const waiting = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void }>();
  const errors: string[] = [];
  const take = (message: any) => {
    if (message.id) {
      const call = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) call?.reject(new Error(message.error.message));
      else call?.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    } else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
      errors.push(message.params.entry.text);
    }
  };
  let parts: Buffer[] = [];
  fromChrome.on('data', (data: Buffer) => {
    let start = 0;
    for (let end = data.indexOf(0); end !== -1; end = data.indexOf(0, start)) {
      take(JSON.parse(Buffer.concat([...parts, data.subarray(start, end)]).toString('utf-8')));
      parts = [];
      start = end + 1;
    }
    parts.push(data.subarray(start));
  });
  toChrome.on('error', () => { /* Chrome is gone */ });
  const send = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
    waiting.set(++id, { resolve, reject });
    toChrome.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });
  let target: { targetId: string } | undefined;
  while (!target) {
    target = (await send('Target.getTargets')).targetInfos.find((info: { type: string }) => info.type === 'page');
    if (!target) await sleep(50);
  }
  sessionId = (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
  await Promise.all([send('Runtime.enable'), send('Log.enable'), send('Page.enable'), send('Network.enable')]);
  if (headers) await send('Network.setExtraHTTPHeaders', { headers });

  const page: Page = {
    errors,
    send,
    async evaluate(expression) {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    },
    async until(expression, timeoutMs = 10_000) {
      for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(20)) {
        if (await page.evaluate(`Boolean(${expression})`)) return;
      }
      throw new Error(`Never true: ${expression}`);
    },
    async press(key, mods = [], code) {
      const event = { key, code: code ?? (/^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key), modifiers: mods.reduce((sum, mod) => sum | MODIFIERS[mod], 0) };
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    },
    async type(text) { await send('Input.insertText', { text }); },
    async goto(to) {
      await send('Page.navigate', { url: to });
      await page.until('document.readyState === "complete" && location.href !== "about:blank"');
    },
    async screenshot(file) {
      fs.writeFileSync(file, Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
    },
    async close() {
      // Its helper processes write to the profile until they are gone too, and end with it when it is asked nicely.
      await Promise.race([send('Browser.close').catch(() => {}), exited]);
      await Promise.race([exited, sleep(5000).then(() => child.kill('SIGKILL'))]);
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
  await page.goto(url);
  return page;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
