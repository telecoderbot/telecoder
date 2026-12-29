import { createHash, generateKeyPairSync, sign, type KeyObject } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { manageDevices } from '../../src/cli/commands/web.js';
import { Devices, DEVICES_FILE_NAME, INVITE_MINUTES, SESSION_DAYS } from '../../src/web/devices.js';
import { Challenges, checkNewPasskey, checkUsedPasskey } from '../../src/web/passkey.js';
import { parseAddress, publicSettings } from '../../src/web/public-address.js';
import { createWebServer, type WebServer } from '../../src/web/server.js';
import { makeFixture, reply, user, type Fixture } from './fixture.js';

const address = parseAddress('https://telecoder.example.com');
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest();
const b64 = (data: Buffer | string) => Buffer.from(data).toString('base64url');

/** A device that does what a browser and its passkey do, or not quite. */
function makeDevice(keys: { publicKey: KeyObject; privateKey: KeyObject } = generateKeyPairSync('ec', { namedCurve: 'P-256' })) {
  const id = sha256(keys.publicKey.export({ type: 'spki', format: 'der' }));
  interface Odd { type?: string; origin?: string; crossOrigin?: boolean; hostname?: string; flags?: number; counter?: number }
  const clientData = (type: string, challenge: string, odd: Odd) => Buffer.from(JSON.stringify({
    type: odd.type ?? type, challenge, origin: odd.origin ?? address.origin, crossOrigin: odd.crossOrigin ?? false,
  }));
  const deviceData = (flags: number, odd: Odd) => {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(odd.counter ?? 0);
    return Buffer.concat([sha256(odd.hostname ?? address.hostname), Buffer.from([odd.flags ?? flags]), counter]);
  };
  return {
    id: b64(id),
    make(challenge: string, odd: Odd = {}) {
      const data = Buffer.concat([deviceData(0x45, odd), Buffer.alloc(16), Buffer.from([0, id.length]), id, Buffer.from('the key in another form')]);
      return {
        id: b64(id), clientData: b64(clientData('webauthn.create', challenge, odd)), deviceData: b64(data),
        publicKey: b64(keys.publicKey.export({ type: 'spki', format: 'der' })),
      };
    },
    use(challenge: string, odd: Odd = {}) {
      const client = clientData('webauthn.get', challenge, odd);
      const data = deviceData(0x05, odd);
      const type = keys.privateKey.asymmetricKeyType === 'ed25519' ? null : 'sha256';
      return { id: b64(id), clientData: b64(client), deviceData: b64(data), signature: b64(sign(type, Buffer.concat([data, sha256(client)]), keys.privateKey)) };
    },
  };
}

describe('a passkey', () => {
  it('signs in with each kind of key that is asked for', () => {
    for (const keys of [generateKeyPairSync('ec', { namedCurve: 'P-256' }), generateKeyPairSync('ed25519'), generateKeyPairSync('rsa', { modulusLength: 2048 })]) {
      const challenges = new Challenges();
      const device = makeDevice(keys);
      const known = checkNewPasskey(device.make(challenges.make('add')), address, challenges);
      expect(known.id).toBe(device.id);
      expect(checkUsedPasskey(device.use(challenges.make('use')), known, address, challenges)).toBe(0);
    }
  });

  it('is turned away when anything about it is off', () => {
    const challenges = new Challenges();
    const device = makeDevice();
    const known = checkNewPasskey(device.make(challenges.make('add')), address, challenges);
    const use = (odd: object, challenge = challenges.make('use'), by = device) => () => checkUsedPasskey(by.use(challenge, odd), known, address, challenges);
    expect(use({})).not.toThrow();
    expect(use({ origin: 'https://telecoder.example.com.evil.example' })).toThrow('another page');
    expect(use({ origin: 'https://other.example.com' })).toThrow('another page');
    expect(use({ crossOrigin: true })).toThrow('another page');
    expect(use({ type: 'webauthn.create' })).toThrow('something else');
    expect(use({ hostname: 'example.com' })).toThrow('another address');
    expect(use({ flags: 0x01 })).toThrow('check that it was you');
    expect(use({ flags: 0x04 })).toThrow('check that it was you');
    expect(use({}, undefined, makeDevice())).toThrow('doesn\'t fit');
    expect(use({}, 'c29tZXRoaW5n')).toThrow('too long');
    expect(use({}, challenges.make('add'))).toThrow('too long');
    expect(use({}, new Challenges().make('use'))).toThrow('too long');
    // What was signed is changed after.
    const used = device.use(challenges.make('use'));
    const other = Buffer.from(used.deviceData, 'base64url');
    other[36] = 9;
    expect(() => checkUsedPasskey({ ...used, deviceData: b64(other) }, known, address, challenges)).toThrow('doesn\'t fit');

    const make = (odd: object, challenge = challenges.make('add')) => () => checkNewPasskey(device.make(challenge, odd), address, challenges);
    expect(make({ origin: 'https://other.example.com' })).toThrow('another page');
    expect(make({ flags: 0x05 })).toThrow('something else');
    expect(make({ flags: 0x41 })).toThrow('check that it was you');
    expect(make({}, challenges.make('use'))).toThrow('too long');
    expect(() => checkNewPasskey({ ...device.make(challenges.make('add')), id: 'b3RoZXI' }, address, challenges)).toThrow('something else');
    const weak = makeDevice(generateKeyPairSync('rsa', { modulusLength: 1024 }));
    expect(() => checkNewPasskey(weak.make(challenges.make('add')), address, challenges)).toThrow('kind of key');
    const odd = makeDevice(generateKeyPairSync('ec', { namedCurve: 'secp256k1' }));
    expect(() => checkNewPasskey(odd.make(challenges.make('add')), address, challenges)).toThrow('kind of key');
  });

  it('works once for each challenge, and not after a few minutes', () => {
    let now = 1_000_000;
    const challenges = new Challenges(() => now);
    const device = makeDevice();
    const known = checkNewPasskey(device.make(challenges.make('add')), address, challenges);
    const used = device.use(challenges.make('use'));
    checkUsedPasskey(used, known, address, challenges);
    expect(() => checkUsedPasskey(used, known, address, challenges)).toThrow('too long');
    const late = device.use(challenges.make('use'));
    now += 5 * 60_000;
    expect(() => checkUsedPasskey(late, known, address, challenges)).toThrow('too long');
  });

  it('that counts is a copy when it doesn\'t go up', () => {
    const challenges = new Challenges();
    const device = makeDevice();
    const known = { ...checkNewPasskey(device.make(challenges.make('add')), address, challenges), counter: 7 };
    const use = (counter: number) => () => checkUsedPasskey(device.use(challenges.make('use'), { counter }), known, address, challenges);
    expect(use(8)()).toBe(8);
    expect(use(7)).toThrow('copy');
    expect(use(0)).toThrow('copy');
  });
});

describe('the address on the internet', () => {
  it('is one that passkeys work for', () => {
    expect(address).toEqual({ origin: 'https://telecoder.example.com', host: 'telecoder.example.com', hostname: 'telecoder.example.com' });
    expect(parseAddress('https://a.example:8443/').host).toBe('a.example:8443');
    for (const wrong of ['telecoder.example.com', 'http://a.example', 'https://a.example/web', 'https://1.2.3.4', 'https://[::1]', 'https://u:p@a.example']) {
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

describe('devices', () => {
  let dir: string;
  let now = 1_000_000;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-devices-')); now = 1_000_000; });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = { id: 'aWQ', publicKey: 'a2V5', counter: 0 };

  it('come in with a link that works once and for a few minutes, and stay for a while', () => {
    const devices = new Devices(dir, () => now);
    const code = devices.invite();
    expect(devices.isInvited('other')).toBe(false);
    devices.add(code, ' My\n\u001b[31mlaptop ', key);
    expect(devices.list()[0]!.name).toBe('My [31mlaptop');
    expect(devices.isInvited(code)).toBe(false);
    expect(() => devices.add(code, 'again', key)).toThrow();
    const late = devices.invite();
    now += INVITE_MINUTES * 60_000;
    expect(devices.isInvited(late)).toBe(false);

    const secret = devices.signIn(key.id, 3);
    expect(devices.signedIn(secret)).toMatchObject({ id: key.id, counter: 3 });
    expect([undefined, '', 'x'].some((other) => devices.signedIn(other))).toBe(false);
    now += SESSION_DAYS * 24 * 60 * 60_000;
    expect(devices.signedIn(secret)).toBeUndefined();
  });

  it('are out at once when removed by another program, and the file has no secrets', () => {
    const devices = new Devices(dir, () => now);
    const code = devices.invite();
    devices.add(code, 'Laptop', key);
    const [one, two] = [devices.signIn(key.id, 0), devices.signIn(key.id, 0)];
    const waiting = devices.invite();
    const file = path.join(dir, DEVICES_FILE_NAME);
    const text = fs.readFileSync(file, 'utf-8');
    for (const secret of [one, two, waiting]) expect(text).not.toContain(secret);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    devices.signOut(one);
    expect(devices.signedIn(one)).toBeUndefined();
    expect(devices.signedIn(two)).toBeDefined();
    const { user: before } = devices;
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    expect(manageDevices(['devices'], io, undefined, dir)).toBe(0);
    expect(lines.join('\n')).toContain('1. Laptop');
    expect(manageDevices(['remove-device', '2'], io, undefined, dir)).toBe(1);
    expect(manageDevices(['remove-device', '1'], io, undefined, dir)).toBe(0);
    expect(devices.signedIn(two)).toBeUndefined();
    expect(devices.user).toBe(before);
    expect(manageDevices(['add-device'], io, undefined, dir)).toBe(1);
    expect(manageDevices(['--port'], io, undefined, dir)).toBeUndefined();
    expect(manageDevices(['add-device'], io, { address, socket: '' }, dir)).toBe(0);
    const link = lines.find((line) => line.includes('#add='))!;
    expect(devices.isInvited(link.split('#add=')[1]!)).toBe(true);
  });
});

describe('the web server at its address', () => {
  const TOKEN = 'k'.repeat(43);
  let fixture: Fixture;
  let web: WebServer;
  let sockets: { tunnel: string; internet: string };
  beforeEach(async () => {
    fixture = makeFixture([{ id: 2, title: 'Short', records: [user('hi'), reply('hello')] }]);
    sockets = { tunnel: path.join(fixture.dir, 'a.sock'), internet: path.join(fixture.dir, 'b.sock') };
    web = createWebServer({ appDir: fixture.dir, token: TOKEN, address, stateDir: fixture.dir, watchDir: path.join(fixture.dir, 'watch') });
    await Promise.all([new Promise<void>((done) => web.server.listen(sockets.tunnel, done)), new Promise<void>((done) => web.publicServer!.listen(sockets.internet, done))]);
  });
  afterEach(async () => {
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

  async function signedIn() {
    const device = makeDevice();
    const code = new Devices(fixture.dir).invite();
    const { challenge } = JSON.parse((await ask('/api/passkey/new', { body: { code } })).text) as { challenge: string };
    const added = await ask('/api/passkey/add', { body: { code, name: 'Laptop', ...device.make(challenge) } });
    expect(added.status).toBe(200);
    const [set] = added.headers['set-cookie']!;
    expect(set).toMatch(/^__Host-telecoder=[\w-]{43}; Path=\/; Max-Age=2592000; Secure; HttpOnly; SameSite=Strict$/);
    return { device, code, cookie: set!.split(';')[0]! };
  }

  it('gives nothing to who isn\'t signed in, and never takes the key there', async () => {
    const all: Array<[string, unknown?]> = [
      ['/api/check'], ['/api/events?client=abcdefgh'], [`/api/events?client=abcdefgh&token=${TOKEN}`], ['/api/devices'], ['/api/open', open.body],
      ['/api/send', {}], ['/api/start', {}], ['/api/tap', {}], ['/api/older', {}], ['/api/telegram', {}], ['/api/devices/invite', {}], ['/api/devices/remove', {}],
      ['/api/sign-out', {}], ['/api/nothing', {}],
    ];
    for (const [url, body] of all) {
      const answer = await ask(url, { body, headers: { authorization: `Bearer ${TOKEN}`, cookie: '__Host-telecoder=nope' } });
      expect([url, answer.status, answer.headers['x-passkeys']]).toEqual([url, 401, 'yes']);
      // Nor with the tunnel's name for it.
      expect((await ask(url, { body, headers: { host: 'localhost', authorization: `Bearer ${TOKEN}` } })).status).toBe(403);
    }
    expect((await ask('/api/open', { ...open, socket: sockets.tunnel, headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(403);
    expect((await ask('/api/open', { ...open, socket: sockets.tunnel, headers: { host: 'localhost', authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
  });

  it('lets a device in with its passkey, and to its own pages only', async () => {
    const { device, code, cookie } = await signedIn();
    const answer = await ask('/api/open', { ...open, headers: { cookie: `other=1; ${cookie}` } });
    expect(answer.status).toBe(200);
    expect(answer.text).toContain('hello');
    for (const site of ['same-site', 'cross-site', 'none', undefined]) {
      expect((await ask('/api/open', { ...open, headers: { cookie, 'sec-fetch-site': site } })).status).toBe(403);
    }
    // The link is used up, and the session is no way in through the tunnel.
    expect((await ask('/api/passkey/new', { body: { code } })).status).toBe(403);
    expect((await ask('/api/open', { ...open, socket: sockets.tunnel, headers: { host: 'localhost', cookie } })).status).toBe(401);

    const { challenge } = JSON.parse((await ask('/api/passkey')).text) as { challenge: string };
    expect((await ask('/api/passkey/use', { body: makeDevice().use(challenge) })).status).toBe(403);
    expect((await ask('/api/passkey/use', { body: { ...device.use(challenge), signature: b64('no') } })).status).toBe(403);
    const again = await ask('/api/passkey/use', { body: device.use(challenge) });
    expect(again.status).toBe(200);
    const second = again.headers['set-cookie']![0]!.split(';')[0]!;
    expect((await ask('/api/sign-out', { body: {}, headers: { cookie } })).headers['set-cookie']![0]).toContain('Max-Age=0');
    expect((await ask('/api/check', { headers: { cookie } })).status).toBe(401);
    expect((await ask('/api/check', { headers: { cookie: second } })).status).toBe(204);
  });

  it('ends what a device has open when it is removed', async () => {
    const { device, cookie } = await signedIn();
    const { response } = await ask('/api/events?client=abcdefgh', { headers: { cookie } });
    const closed = new Promise<void>((resolve) => { response.on('close', () => resolve()); });
    const listed = JSON.parse((await ask('/api/devices', { headers: { cookie } })).text) as { devices: unknown[] };
    expect(listed).toMatchObject({ address: address.origin, devices: [{ id: device.id, name: 'Laptop', here: true }] });
    expect(listed.devices[0]).not.toHaveProperty('publicKey');
    expect((await ask('/api/devices/remove', { body: { id: device.id }, headers: { cookie } })).status).toBe(200);
    await closed;
    expect((await ask('/api/check', { headers: { cookie } })).status).toBe(401);
  });

  it('takes no big requests from who isn\'t in', async () => {
    expect((await ask('/api/passkey/use', { body: { id: 'x'.repeat(20_000) } })).status).toBe(413);
  });
});
