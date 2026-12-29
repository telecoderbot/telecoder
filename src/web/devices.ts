/**
 * Who can open the web app at its address on the internet: `~/.telecoder/web-devices.json`.
 *
 * A device gets in with a passkey (passkey.ts). To add one takes a link that works
 * once, which `telecoder web add-device` makes on the server, or a device that is in
 * already. Signing in gives a browser a session, in a cookie its pages can't read.
 *
 * The file has no secrets in it: public keys, and of links and sessions only a hash. The
 * command and the server that runs both change it, so it is read anew each time it changed.
 */

import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { readJsonFile, writeJsonFile } from '../utils/json-store.js';
import type { KnownPasskey } from './passkey.js';

export const DEVICES_FILE_NAME = 'web-devices.json';
export const INVITE_MINUTES = 10;
export const SESSION_DAYS = 30;
export const MAX_DEVICE_NAME = 60;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const deviceSchema = z.object({
  /** The passkey's own id, base64url. */
  id: z.string(),
  name: z.string(),
  publicKey: z.string(),
  counter: z.number(),
  addedAt: z.number(),
  signedInAt: z.number(),
});
const schema = z.object({
  /** What passkeys are filed under on a device, so that it keeps one for this app and not several. */
  user: z.string(),
  devices: z.array(deviceSchema),
  sessions: z.array(z.object({ hash: z.string(), device: z.string(), until: z.number() })),
  invites: z.array(z.object({ hash: z.string(), until: z.number() })),
});
type State = z.infer<typeof schema>;
export type Device = z.infer<typeof deviceSchema>;

const hashOf = (secret: string) => createHash('sha256').update(secret).digest('base64url');
const newSecret = () => randomBytes(32).toString('base64url');
/** On one line, as it also goes to the terminal. */
const cleanName = (name: string) => name.replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, MAX_DEVICE_NAME) || 'Unnamed device';

export class Devices {
  private readonly file: string;
  private stamp: string | undefined;
  private kept: State | undefined;

  constructor(dir: string, private readonly now: () => number = Date.now) {
    this.file = path.join(dir, DEVICES_FILE_NAME);
  }

  private state(): State {
    const stat = fs.statSync(this.file, { throwIfNoEntry: false });
    const stamp = stat && `${stat.ino} ${stat.mtimeMs} ${stat.size}`;
    if (!this.kept || stamp !== this.stamp) {
      this.kept = readJsonFile(this.file, schema, 'Web') ?? { user: randomBytes(16).toString('base64url'), devices: [], sessions: [], invites: [] };
      this.stamp = stamp;
    }
    return this.kept;
  }

  /** Nothing is awaited between reading and writing, so another program hardly ever gets in between. */
  private change(changes: Partial<State>): void {
    const next = { ...this.state(), ...changes };
    const current = <T extends { until: number }>(all: T[]) => all.filter(({ until }) => until > this.now());
    writeJsonFile(this.file, { ...next, sessions: current(next.sessions), invites: current(next.invites) }, 'Web', { rethrow: true });
    this.kept = undefined;
  }

  get user(): string {
    // Written down from the first time, or the next one would be another.
    if (!fs.existsSync(this.file)) this.change({});
    return this.state().user;
  }

  list(): Device[] {
    return this.state().devices;
  }

  find(id: string): Device | undefined {
    return this.state().devices.find((device) => device.id === id);
  }

  /** A code that lets one device in, once. */
  invite(): string {
    const code = newSecret();
    this.change({ invites: [...this.state().invites, { hash: hashOf(code), until: this.now() + INVITE_MINUTES * MINUTE_MS }] });
    return code;
  }

  isInvited(code: string): boolean {
    const hash = hashOf(code);
    return this.state().invites.some((invite) => invite.hash === hash && invite.until > this.now());
  }

  /** Add the device that came with this code, which is then used up. */
  add(code: string, name: string, { id, publicKey, counter }: KnownPasskey): Device {
    if (!this.isInvited(code)) throw new Error('Not invited');
    const { devices, invites } = this.state();
    const hash = hashOf(code);
    const device: Device = { id, name: cleanName(name), publicKey, counter, addedAt: this.now(), signedInAt: this.now() };
    this.change({ devices: [...devices.filter((other) => other.id !== id), device], invites: invites.filter((invite) => invite.hash !== hash) });
    return device;
  }

  /** Take a device's access away, and with it that of every browser that signed in with its passkey. */
  remove(id: string): boolean {
    const { devices, sessions } = this.state();
    if (!this.find(id)) return false;
    this.change({ devices: devices.filter((device) => device.id !== id), sessions: sessions.filter((session) => session.device !== id) });
    return true;
  }

  /** The device is who it says. Gives the secret for its browser to keep. */
  signIn(id: string, counter: number): string {
    const { devices, sessions } = this.state();
    const secret = newSecret();
    this.change({
      devices: devices.map((device) => (device.id === id ? { ...device, counter, signedInAt: this.now() } : device)),
      sessions: [...sessions, { hash: hashOf(secret), device: id, until: this.now() + SESSION_DAYS * DAY_MS }],
    });
    return secret;
  }

  signOut(secret: string): void {
    const hash = hashOf(secret);
    this.change({ sessions: this.state().sessions.filter((session) => session.hash !== hash) });
  }

  /** The device a session is of, while it lasts. */
  signedIn(secret: string | undefined): Device | undefined {
    if (!secret) return undefined;
    const hash = hashOf(secret);
    const session = this.state().sessions.find((other) => other.hash === hash && other.until > this.now());
    return session && this.find(session.device);
  }
}
