import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manageDevices } from '../../src/cli/commands/web.js';
import { Attempts, whereFrom } from '../../src/web/attempts.js';
import { IDLE_DAYS, LINK_MINUTES, LOGIN_FILE_NAME, Login } from '../../src/web/login.js';
import type { NewLoginAnswer } from '../../src/web/protocol.js';
import { parseAddress, publicSettings } from '../../src/web/public-address.js';
import { createWebServer, type WebServer } from '../../src/web/server.js';
import { SECRET, codeAt, fittingStep, newTotpSecret, stepAt, totpUri } from '../../src/web/totp.js';
import { makeFixture, reply, user, type Fixture } from './fixture.js';

const address = parseAddress('https://telecoder.example.com');
const PASSWORD = 'correct horse battery';
const DAY = 24 * 60 * 60_000;

describe('codes of an authenticator app', () => {
  it('are those of the standard', () => {
    // RFC 6238, appendix B: the secret is "12345678901234567890", and of its eight digits apps show the last six.
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    for (const [seconds, digits] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']] as const) {
      expect(codeAt(secret, stepAt(seconds * 1000))).toBe(digits);
    }
  });

  it('fit now, half a minute early or late, and no further', () => {
    const secret = newTotpSecret();
    expect(secret).toMatch(SECRET);
    expect(newTotpSecret()).not.toBe(secret);
    const now = 1_800_000_000_000;
    const at = stepAt(now);
    for (const off of [-1, 0, 1]) expect(fittingStep(secret, codeAt(secret, at + off), now)).toBe(at + off);
    const near = [-1, 0, 1].map((off) => codeAt(secret, at + off));
    for (const off of [-3, -2, 2, 3]) if (!near.includes(codeAt(secret, at + off))) expect(fittingStep(secret, codeAt(secret, at + off), now)).toBeUndefined();
    for (const wrong of ['', '12345', '1234567', 'abcdef', '１２３４５６']) expect(fittingStep(secret, wrong, now)).toBeUndefined();
    expect(totpUri(secret, 'a.example:8443')).toBe(`otpauth://totp/TeleCoder:a.example%3A8443?secret=${secret}&issuer=TeleCoder`);
  });
});

describe('wrong tries', () => {
  it('are counted for each place, for a while', () => {
    let now = 0;
    const attempts = new Attempts(2, 1000, () => now);
    attempts.failed('a');
    expect(attempts.allows('a')).toBe(true);
    attempts.failed('a');
    expect([attempts.allows('a'), attempts.allows('b')]).toEqual([false, true]);
    now = 1000;
    expect(attempts.allows('a')).toBe(true);
    attempts.failed('a');
    attempts.forget('a');
    attempts.failed('a');
    expect(attempts.allows('a')).toBe(true);
  });

  it('go by the address that the web server in front saw, and not by what is claimed', () => {
    expect(whereFrom('1.1.1.1, 203.0.113.7')).toBe('203.0.113.7');
    expect(whereFrom(['1.1.1.1', '203.0.113.7'])).toBe('203.0.113.7');
    expect(whereFrom(undefined)).toBe('unknown');
    expect(whereFrom('2001:db8:0:1::5')).toBe('2001:db8:0:1');
    expect(whereFrom('2001:0db8:0000:0001:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:0:1');
    expect(whereFrom('2001:db8::5')).toBe('2001:db8:0:0');
    expect(whereFrom('::1')).toBe('0:0:0:0');
    expect(whereFrom('::ffff:203.0.113.7')).toBe('::ffff:203.0.113.7');
  });
});

describe('the address on the internet', () => {
  it('has HTTPS and a name of its own', () => {
    expect(address).toEqual({ origin: 'https://telecoder.example.com', host: 'telecoder.example.com' });
    expect(parseAddress('https://a.example:8443/').host).toBe('a.example:8443');
    for (const wrong of ['telecoder.example.com', 'http://a.example', 'https://a.example/web', 'https://u:p@a.example']) {
      expect(() => parseAddress(wrong)).toThrow('WEB_URL');
    }
  });

  it('is off until it is set, in the environment or the .env', () => {
    expect(publicSettings('/state', {}, {})).toBeUndefined();
    expect(publicSettings('/state', {}, { WEB_URL: ' ' })).toBeUndefined();
    expect(publicSettings('/state', {}, { WEB_URL: 'https://a.example' })).toMatchObject({ socket: '/state/web-public/web.sock' });
    expect(publicSettings('/state', { WEB_URL: 'https://b.example', WEB_PUBLIC_SOCKET: '/srv/x.sock' }, { WEB_URL: 'https://a.example' }))
      .toMatchObject({ address: { host: 'b.example' }, socket: '/srv/x.sock' });
    expect(() => publicSettings('/state', { WEB_URL: 'https://b.example', WEB_PUBLIC_SOCKET: 'x.sock' }, {})).toThrow('full path');
  });
});

describe('the login', () => {
  let dir: string;
  let now: number;
  let login: Login;
  const secret = newTotpSecret();
  const digits = (off = 0, of = secret) => codeAt(of, stepAt(now) + off);
  /** Six digits that no code around now has. */
  const wrongDigits = () => ['000000', '000001', '000002', '000003'].find((other) => ![-1, 0, 1].some((off) => digits(off) === other))!;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-login-'));
    now = 1_800_000_000_000;
    login = new Login(dir, () => now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is set at a link that works once and for a few minutes, and signs everybody out', async () => {
    expect(await login.check('', '')).toBe(false);
    const code = login.makeLink();
    expect(await login.set('other', PASSWORD, secret, digits())).toBe(false);
    expect(await login.set(code, PASSWORD, secret, wrongDigits())).toBe(false);
    expect(login.isLink(code)).toBe(true);
    // The same link twice at once is still once.
    const both = await Promise.all([login.set(code, PASSWORD, secret, digits()), login.set(code, 'another password', secret, digits())]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(login.isLink(code)).toBe(false);

    const browser = login.signIn(' My\n\u001b[31mlaptop ');
    expect(login.list()[0]!.name).toBe('My [31mlaptop');
    const late = login.makeLink();
    now += LINK_MINUTES * 60_000;
    expect(login.isLink(late)).toBe(false);
    const next = newTotpSecret();
    expect(await login.set(login.makeLink(), 'a new password', next, digits(0, next))).toBe(true);
    expect(login.signedIn(browser)).toBeUndefined();
    now += 60_000;
    expect(await login.check(PASSWORD, digits())).toBe(false);
    expect(await login.check('a new password', digits(0, next))).toBe(true);
  });

  it('takes the password and the code together, and each code once', async () => {
    await login.set(login.makeLink(), PASSWORD, secret, digits());
    // The one it was set up with is used too.
    expect(await login.check(PASSWORD, digits())).toBe(false);
    now += 60_000;
    expect(await login.check(`${PASSWORD} `, digits())).toBe(false);
    expect(await login.check(PASSWORD, wrongDigits())).toBe(false);
    const both = await Promise.all([login.check(PASSWORD, digits()), login.check(PASSWORD, digits())]);
    expect(both.filter(Boolean)).toHaveLength(1);
    // Nor an earlier one after it.
    expect(await login.check(PASSWORD, digits(-1))).toBe(false);
    now += 60_000;
    expect(await login.check(PASSWORD, digits())).toBe(true);
  });

  it('takes no more codes for a day when somebody has the password and guesses those', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await login.set(login.makeLink(), PASSWORD, secret, digits());
    now += 60_000;
    // Without the password there is no way to keep the owner out.
    for (let i = 0; i < 12; i++) expect(await login.check('wrong', wrongDigits())).toBe(false);
    for (let i = 0; i < 9; i++) await login.check(PASSWORD, wrongDigits());
    expect(await login.check(PASSWORD, digits())).toBe(true);
    now += 60_000;
    for (let i = 0; i < 10; i++) await login.check(PASSWORD, wrongDigits());
    expect(await login.check(PASSWORD, digits())).toBe(false);
    expect(warned.mock.calls.flat().join()).toContain('nobody can sign in for a day');
    now += DAY;
    expect(await login.check(PASSWORD, digits())).toBe(true);
  }, 30_000);

  it('keeps a browser in while it is used, and the file has no way in', async () => {
    const code = login.makeLink();
    await login.set(code, PASSWORD, secret, digits());
    const waiting = login.makeLink();
    const [used, idle] = [login.signIn('Laptop'), login.signIn('Old laptop')];
    const file = path.join(dir, LOGIN_FILE_NAME);
    for (const way of [PASSWORD, code, waiting, used, idle]) expect(fs.readFileSync(file, 'utf-8')).not.toContain(way);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect([undefined, '', 'x'].some((other) => login.signedIn(other))).toBe(false);
    for (let day = 0; day < IDLE_DAYS * 2; day++) {
      now += DAY;
      expect(login.signedIn(used)?.name).toBe('Laptop');
    }
    expect(login.signedIn(idle)).toBeUndefined();
    expect(login.list().map(({ name }) => name)).toEqual(['Laptop']);
  });

  it('has commands on the server, which work on one that runs', async () => {
    await login.set(login.makeLink(), PASSWORD, secret, digits());
    now = Date.now();
    const browser = login.signIn('Laptop');
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    expect(manageDevices(['devices'], io, undefined, dir)).toBe(0);
    expect(lines.join('\n')).toContain('1. Laptop');
    expect(manageDevices(['remove-device', '2'], io, undefined, dir)).toBe(1);
    expect(login.signedIn(browser)).toBeDefined();
    expect(manageDevices(['remove-device', '1'], io, undefined, dir)).toBe(0);
    expect(login.signedIn(browser)).toBeUndefined();
    expect(manageDevices(['set-login'], io, undefined, dir)).toBe(1);
    expect(manageDevices(['--port'], io, undefined, dir)).toBeUndefined();
    expect(manageDevices(['set-login'], io, { address, socket: '' }, dir)).toBe(0);
    expect(login.isLink(lines.find((line) => line.includes('#set-login='))!.split('#set-login=')[1]!)).toBe(true);
  });
});

describe('the web server at its address', () => {
  const TOKEN = 'k'.repeat(43);
  let fixture: Fixture;
  let web: WebServer;
  let sockets: { tunnel: string; internet: string };
  let ahead: number;
  beforeEach(async () => {
    ahead = 0;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fixture = makeFixture([{ id: 2, title: 'Short', records: [user('hi'), reply('hello')] }]);
    sockets = { tunnel: path.join(fixture.dir, 'a.sock'), internet: path.join(fixture.dir, 'b.sock') };
    web = createWebServer({ appDir: fixture.dir, token: TOKEN, address, stateDir: fixture.dir, watchDir: path.join(fixture.dir, 'watch') });
    await Promise.all([new Promise<void>((done) => web.server.listen(sockets.tunnel, done)), new Promise<void>((done) => web.publicServer!.listen(sockets.internet, done))]);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await web.close();
    fixture.remove();
  });
  const ask = (url: string, { body, headers = {}, socket = sockets.internet }: { body?: unknown; headers?: Record<string, string | undefined>; socket?: string } = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; response: http.IncomingMessage }>((resolve, reject) => {
      const all = { host: address.host, 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers };
      const sent = http.request({
        socketPath: socket, path: url, method: body === undefined ? 'GET' : 'POST', agent: false,
        headers: Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)) as Record<string, string>,
      }, (response) => {
        let text = '';
        const done = () => resolve({ status: response.statusCode!, headers: response.headers, text, response });
        response.on('data', (data) => { text += data; if (response.headers['content-type'] === 'text/event-stream') done(); });
        response.on('end', done);
        response.on('error', () => {});
      });
      sent.on('error', reject);
      sent.end(body === undefined ? undefined : JSON.stringify(body));
    });
  const open = { body: { key: '700/5:2' } };
  const cookieIn = (answer: { headers: http.IncomingHttpHeaders }) => answer.headers['set-cookie']![0]!.split(';')[0]!;

  async function setUp() {
    const code = new Login(fixture.dir).makeLink();
    const { secret, uri, qr } = JSON.parse((await ask('/api/login/new', { body: { code } })).text) as NewLoginAnswer;
    expect(uri).toContain(secret);
    expect(qr.length).toBeGreaterThan(20);
    expect(qr.every((row) => row.length === qr.length && /^[# ]+$/.test(row))).toBe(true);
    /** The next code each time, as each works once. The one after now fits too. */
    const digits = () => codeAt(secret, stepAt(Date.now()) + ahead++);
    const login = { password: PASSWORD, name: 'Laptop' };
    expect((await ask('/api/login/set', { body: { ...login, password: 'short', code, secret, digits: codeAt(secret, stepAt(Date.now())) } })).status).toBe(400);
    const done = await ask('/api/login/set', { body: { ...login, code, secret, digits: digits() } });
    expect(done.status).toBe(200);
    expect(done.headers['set-cookie']![0]).toMatch(/^__Host-telecoder=[\w-]{43}; Path=\/; Max-Age=34560000; Secure; HttpOnly; SameSite=Strict$/);
    return { code, cookie: cookieIn(done), digits, login };
  }

  it('gives nothing to who isn\'t signed in, and never takes the key there', async () => {
    const all: Array<[string, unknown?]> = [
      ['/api/check'], ['/api/events?client=abcdefgh'], [`/api/events?client=abcdefgh&token=${TOKEN}`], ['/api/devices'], ['/api/open', open.body],
      ['/api/send', {}], ['/api/start', {}], ['/api/tap', {}], ['/api/older', {}], ['/api/telegram', {}], ['/api/devices/remove', {}],
      ['/api/sign-out', {}], ['/api/nothing', {}], [`/file/${'a'.repeat(32)}/notes.md`],
    ];
    for (const [url, body] of all) {
      const answer = await ask(url, { body, headers: { authorization: `Bearer ${TOKEN}`, cookie: '__Host-telecoder=nope' } });
      expect([url, answer.status, answer.headers['x-login']]).toEqual([url, 401, 'yes']);
      // Nor with the tunnel's name for it.
      expect((await ask(url, { body, headers: { host: 'localhost', authorization: `Bearer ${TOKEN}` } })).status).toBe(403);
    }
    expect((await ask('/api/open', { ...open, socket: sockets.tunnel, headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(403);
    expect((await ask('/api/open', { ...open, socket: sockets.tunnel, headers: { host: 'localhost', authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
    // Nobody can take an app without a login.
    expect((await ask('/api/login', { body: { password: '', digits: '', name: '' } })).status).toBe(403);
    expect((await ask('/api/login/new', { body: { code: 'x' } })).status).toBe(403);
    expect((await ask('/api/login', { body: { password: 'x'.repeat(20_000) } })).status).toBe(413);
  });

  it('lets a browser in with password and code, and to its own pages only', async () => {
    const { code, cookie, digits, login } = await setUp();
    const answer = await ask('/api/open', { ...open, headers: { cookie: `other=1; ${cookie}` } });
    expect(answer.status).toBe(200);
    expect(answer.text).toContain('hello');
    for (const site of ['same-site', 'cross-site', 'none', undefined]) {
      expect((await ask('/api/open', { ...open, headers: { cookie, 'sec-fetch-site': site } })).status).toBe(403);
      expect((await ask('/api/login', { body: login, headers: { 'sec-fetch-site': site } })).status).toBe(403);
    }
    // A file opens in a tab of its own. This one isn't there.
    for (const [site, status] of [['same-origin', 404], ['none', 404], ['cross-site', 403], [undefined, 403]] as const) {
      expect((await ask(`/file/${'a'.repeat(32)}/notes.md`, { headers: { cookie, 'sec-fetch-site': site } })).status).toBe(status);
    }
    // The link is used up, and the cookie is no way in through the tunnel.
    expect((await ask('/api/login/new', { body: { code } })).status).toBe(403);
    expect((await ask('/api/open', { ...open, socket: sockets.tunnel, headers: { host: 'localhost', cookie } })).status).toBe(401);

    const next = digits();
    const wrong = await ask('/api/login', { body: { ...login, password: 'something else', digits: next } });
    expect(wrong.status).toBe(403);
    expect(wrong.headers['set-cookie']).toBeUndefined();
    const again = await ask('/api/login', { body: { ...login, digits: ` ${next.slice(0, 3)} ${next.slice(3)}` } });
    expect(again.status).toBe(200);
    expect(cookieIn(again)).not.toBe(cookie);
    expect((await ask('/api/sign-out', { body: {}, headers: { cookie } })).headers['set-cookie']![0]).toContain('Max-Age=0');
    expect((await ask('/api/check', { headers: { cookie } })).status).toBe(401);
    expect((await ask('/api/check', { headers: { cookie: cookieIn(again) } })).status).toBe(204);
  });

  it('stops who keeps guessing, and nobody else', async () => {
    const { digits, login } = await setUp();
    const guess = (from: string) => ask('/api/login', { body: { ...login, password: 'a wrong guess', digits: '123456' }, headers: { 'x-forwarded-for': from } });
    // At once, and each with another made-up address in front.
    const answers = await Promise.all(Array.from({ length: 9 }, (_, i) => guess(`10.0.0.${i}, 203.0.113.7`)));
    expect(answers.filter(({ status }) => status === 403)).toHaveLength(5);
    expect(answers.filter(({ status }) => status === 429)).toHaveLength(4);
    const body = { ...login, digits: digits() };
    expect((await ask('/api/login', { body, headers: { 'x-forwarded-for': '203.0.113.7' } })).status).toBe(429);
    expect((await ask('/api/login', { body, headers: { 'x-forwarded-for': '198.51.100.4' } })).status).toBe(200);
  }, 20_000);

  it('ends what a browser has open when it is signed out elsewhere', async () => {
    const { cookie, digits, login } = await setUp();
    const other = cookieIn(await ask('/api/login', { body: { ...login, name: 'Phone', digits: digits() } }));
    const events = await ask('/api/events?client=abcdefgh', { headers: { cookie } });
    expect(cookieIn(events)).toBe(cookie);
    const closed = new Promise<void>((resolve) => { events.response.on('close', () => resolve()); });
    const listed = await ask('/api/devices', { headers: { cookie: other } });
    expect(listed.text).not.toContain('hash');
    const { devices, address: at } = JSON.parse(listed.text) as { address: string; devices: Array<{ id: string; name: string; here?: true }> };
    expect(at).toBe(address.origin);
    expect(devices.map(({ name, here }) => [name, here])).toEqual([['Laptop', undefined], ['Phone', true]]);
    expect((await ask('/api/devices/remove', { body: { id: devices[0]!.id }, headers: { cookie: other } })).status).toBe(200);
    await closed;
    expect((await ask('/api/check', { headers: { cookie } })).status).toBe(401);
    expect((await ask('/api/check', { headers: { cookie: other } })).status).toBe(204);
  });
});
