/**
 * Who can open the web app at its address on the internet: `~/.telecoder/web-login.json`.
 *
 * It takes a password and a code from an authenticator app (totp.ts). Both are
 * chosen at a link that works once, which `telecoder web set-login` makes on the
 * server, so nobody can take an app that has no login yet. A browser that signed in
 * keeps a secret in a cookie its pages can't read, and stays in for as long as it's used.
 *
 * Of passwords, links and browsers the file has only a hash. What the authenticator app
 * has it needs as it is. The command and the server that runs both change the
 * file, so it is read anew each time it changed.
 */

import { createHash, randomBytes, scrypt, timingSafeEqual } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { Attempts } from './attempts.js';
import { fittingStep } from './totp.js';

export const LOGIN_FILE_NAME = 'web-login.json';
export const LINK_MINUTES = 10;
/** A browser that wasn't used for this long has to sign in again. */
export const IDLE_DAYS = 30;
export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 200;
export const MAX_DEVICE_NAME = 60;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** How exactly it is kept when a browser was last used. */
const USED_EVERY_MS = 60 * MINUTE_MS;

/** What a guess costs: about a quarter of a second, and 64 MB while it takes. */
const COST = { N: 2 ** 16, r: 8, p: 2, maxmem: 128 * 1024 * 1024 };
const HASH_BYTES = 32;

/** Wrong codes with the right password, from anywhere, before nobody gets in for a day. Only who has the password gets to these. */
const MAX_WRONG_CODES = 10;

const deviceSchema = z.object({ id: z.string(), hash: z.string(), name: z.string(), signedInAt: z.number(), usedAt: z.number() });
const schema = z.object({
  login: z.object({
    salt: z.string(),
    hash: z.string(),
    /** What the authenticator app has too. */
    secret: z.string(),
    /** The last code that was used: none works twice. */
    lastStep: z.number(),
  }).optional(),
  devices: z.array(deviceSchema),
  links: z.array(z.object({ hash: z.string(), until: z.number() })),
});
type State = z.infer<typeof schema>;
/** A browser that is signed in. */
export type Device = z.infer<typeof deviceSchema>;

/** For secrets that are long and random. A password takes more. */
const hashOf = (secret: string) => createHash('sha256').update(secret).digest('base64url');
const newSecret = () => randomBytes(32).toString('base64url');
/** On one line, as it also goes to the terminal. */
const cleanName = (name: string) => name.replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, MAX_DEVICE_NAME) || 'Unnamed device';

/** The same letters can be typed as different characters, by another keyboard. */
const hashPassword = (password: string, salt: string) => new Promise<Buffer>((resolve, reject) => {
  scrypt(password.normalize('NFC'), Buffer.from(salt, 'base64url'), HASH_BYTES, COST, (err, hash) => (err ? reject(err) : resolve(hash)));
});

export class Login {
  private readonly file: string;
  private readonly wrongCodes: Attempts;
  private stamp: string | undefined;
  private kept: State | undefined;

  constructor(dir: string, private readonly now: () => number = Date.now) {
    this.file = path.join(dir, LOGIN_FILE_NAME);
    this.wrongCodes = new Attempts(MAX_WRONG_CODES, DAY_MS, now);
  }

  private state(): State {
    const stat = fs.statSync(this.file, { throwIfNoEntry: false });
    const stamp = stat && `${stat.ino} ${stat.mtimeMs} ${stat.size}`;
    if (!this.kept || stamp !== this.stamp) {
      this.kept = readJsonFile(this.file, schema, 'Web') ?? { devices: [], links: [] };
      this.stamp = stamp;
    }
    return this.kept;
  }

  /** Nothing is awaited between reading and writing, so another program hardly ever gets in between. */
  private change(changes: Partial<State>): void {
    const next = { ...this.state(), ...changes };
    writeJsonFile(this.file, {
      ...next, devices: next.devices.filter((device) => this.isCurrent(device)), links: next.links.filter(({ until }) => until > this.now()),
    }, 'Web', { rethrow: true });
    this.kept = undefined;
  }

  private isCurrent({ usedAt }: Device): boolean {
    return usedAt + IDLE_DAYS * DAY_MS > this.now();
  }

  /** A code for a link at which the password is chosen, once. */
  makeLink(): string {
    const code = newSecret();
    this.change({ links: [...this.state().links, { hash: hashOf(code), until: this.now() + LINK_MINUTES * MINUTE_MS }] });
    return code;
  }

  isLink(code: string): boolean {
    const hash = hashOf(code);
    return this.state().links.some((link) => link.hash === hash && link.until > this.now());
  }

  /**
   * Set the password and the authenticator app, in place of what there was: every browser is
   * out. False when the digits aren't the ones that app should show, or the link is used up.
   */
  async set(code: string, password: string, secret: string, digits: string): Promise<boolean> {
    if (fittingStep(secret, digits, this.now()) === undefined || !this.isLink(code)) return false;
    const salt = randomBytes(16).toString('base64url');
    const hash = (await hashPassword(password, salt)).toString('base64url');
    // Again: hashing takes a moment, in which the same link can have been used.
    const step = fittingStep(secret, digits, this.now());
    if (step === undefined || !this.isLink(code)) return false;
    // Links that are still around were for the login that this one replaces.
    this.change({ login: { salt, hash, secret, lastStep: step }, devices: [], links: [] });
    this.wrongCodes.forget('');
    return true;
  }

  /** Whether the two are right. It doesn't say which one isn't, not by taking longer either. */
  async check(password: string, digits: string): Promise<boolean> {
    const { login } = this.state();
    const hash = await hashPassword(password, login?.salt ?? 'AAAA');
    // It can have been replaced meanwhile.
    if (!login || login.hash !== this.state().login?.hash) return false;
    if (!timingSafeEqual(hash, Buffer.from(login.hash, 'base64url'))) return false;
    if (!this.wrongCodes.allows('')) {
      // Not said to who asks: it would tell that the password is right.
      console.warn('[Web] Too many wrong codes with the right password: nobody can sign in for a day. "telecoder web set-login" sets a new one.');
      return false;
    }
    const { lastStep } = this.state().login!;
    const step = fittingStep(login.secret, digits, this.now());
    if (step === undefined || step <= lastStep) {
      this.wrongCodes.failed('');
      return false;
    }
    this.wrongCodes.forget('');
    this.change({ login: { ...login, lastStep: step } });
    return true;
  }

  /** Let a browser in. Gives the secret for it to keep. */
  signIn(name: string): string {
    const secret = newSecret();
    const now = this.now();
    this.change({
      devices: [...this.state().devices, { id: randomBytes(9).toString('base64url'), hash: hashOf(secret), name: cleanName(name), signedInAt: now, usedAt: now }],
    });
    return secret;
  }

  /** The browser that has this secret, while it's let in. */
  signedIn(secret: string | undefined): Device | undefined {
    if (!secret) return undefined;
    const hash = hashOf(secret);
    const device = this.state().devices.find((other) => other.hash === hash);
    if (!device || !this.isCurrent(device)) return undefined;
    if (this.now() - device.usedAt >= USED_EVERY_MS) {
      this.change({ devices: this.state().devices.map((other) => (other.id === device.id ? { ...other, usedAt: this.now() } : other)) });
    }
    return device;
  }

  list(): Device[] {
    return this.state().devices.filter((device) => this.isCurrent(device));
  }

  /** Sign a browser out. */
  remove(id: string): Device | undefined {
    const { devices } = this.state();
    const device = devices.find((other) => other.id === id);
    if (device) this.change({ devices: devices.filter((other) => other !== device) });
    return device;
  }
}
