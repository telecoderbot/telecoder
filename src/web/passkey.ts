/**
 * Passkeys, for a web app that has an address on the internet (WebAuthn level 2).
 *
 * A device makes a key pair, and signs in by signing something this server just
 * made up. It does so only after its user unlocked it, and only for this address, so
 * there is no password to steal, and a page that looks like this one gets nothing.
 *
 * The browser hands over the public key in a form Node reads. What a library
 * would add is mostly finding out which maker's device it is, and any will do here:
 * whoever adds one has a link from the server (devices.ts).
 */

import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify, type KeyObject } from 'crypto';

const CHALLENGE_MS = 5 * 60_000;
const MIN_RSA_BITS = 2048;

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const HAS_CREDENTIAL = 0x40;

/** Where the app is, as a browser sees it. */
export interface PublicAddress {
  /** `https://telecoder.example.com` */
  origin: string;
  /** With the port, if it has one: what the Host header says. */
  host: string;
  /** What passkeys are for: this name, and none next to or above it. */
  hostname: string;
}

export type Purpose = 'add' | 'use';

/** A passkey that can't be used. The message is for the user. */
export class PasskeyError extends Error {}

/**
 * What a device has to sign, each good for once and for a few minutes.
 *
 * Anybody can ask for one, so none is kept: it carries its own proof that it came
 * from here. Only the ones that did let somebody in are remembered, until they are too old.
 */
export class Challenges {
  private readonly secret = randomBytes(32);
  private readonly used = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  private proof(body: string, purpose: Purpose): string {
    return createHmac('sha256', this.secret).update(`${purpose}.${body}`).digest('base64url');
  }

  make(purpose: Purpose): string {
    // One string of base64url: a browser takes bytes, and gives these back as such.
    const body = `${randomBytes(18).toString('base64url')}.${this.now() + CHALLENGE_MS}`;
    return Buffer.from(`${body}.${this.proof(body, purpose)}`).toString('base64url');
  }

  fits(challenge: string, purpose: Purpose): boolean {
    const [random, until, proof] = Buffer.from(challenge, 'base64url').toString('latin1').split('.');
    if (!random || !until || !proof || this.used.has(challenge)) return false;
    return same(proof, this.proof(`${random}.${until}`, purpose)) && Number(until) > this.now();
  }

  /** It let somebody in, and does so only once. */
  spend(challenge: string): void {
    for (const [old, until] of this.used) if (until < this.now()) this.used.delete(old);
    this.used.set(challenge, this.now() + CHALLENGE_MS);
  }
}

/** Compares in the same time whatever they are. */
function same(a: string, b: string): boolean {
  const digest = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(a), digest(b));
}

const bytes = (base64url: string) => Buffer.from(base64url, 'base64url');

/** Checks what the browser says it had signed. Gives the challenge in it. */
function readClientData(json: Buffer, type: 'webauthn.create' | 'webauthn.get', address: PublicAddress): string {
  let data: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown } | null;
  try {
    data = JSON.parse(json.toString('utf-8')) as typeof data;
  } catch {
    throw new PasskeyError('The browser sent something else than a passkey.');
  }
  if (!data || data.type !== type || typeof data.challenge !== 'string') throw new PasskeyError('The browser sent something else than a passkey.');
  if (data.origin !== address.origin || data.crossOrigin === true) throw new PasskeyError('That passkey was used on another page.');
  return data.challenge;
}

/** Checks what the device says about itself. */
function readDeviceData(data: Buffer, address: PublicAddress): { flags: number; counter: number } {
  if (data.length < 37) throw new PasskeyError('The device sent something else than a passkey.');
  if (!data.subarray(0, 32).equals(createHash('sha256').update(address.hostname).digest())) {
    throw new PasskeyError('That passkey is for another address.');
  }
  const flags = data[32]!;
  if (!(flags & USER_PRESENT) || !(flags & USER_VERIFIED)) throw new PasskeyError('The device didn\'t check that it was you.');
  return { flags, counter: data.readUInt32BE(33) };
}

/** Only the kinds of key that were asked for (SIGNATURES in app/passkey.ts). */
function readKey(spki: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey({ key: bytes(spki), format: 'der', type: 'spki' });
  } catch {
    throw new PasskeyError('The device made a key that can\'t be read.');
  }
  const { namedCurve, modulusLength = 0 } = key.asymmetricKeyDetails ?? {};
  const fine = key.asymmetricKeyType === 'ed25519'
    || (key.asymmetricKeyType === 'ec' && namedCurve === 'prime256v1')
    || (key.asymmetricKeyType === 'rsa' && modulusLength >= MIN_RSA_BITS);
  if (!fine) throw new PasskeyError('The device made a kind of key that isn\'t taken here.');
  return key;
}

export interface NewPasskey {
  id: string;
  clientData: string;
  deviceData: string;
  publicKey: string;
}

export interface KnownPasskey {
  id: string;
  publicKey: string;
  counter: number;
}

/** Check a passkey that a device just made. All values are base64url. */
export function checkNewPasskey(made: NewPasskey, address: PublicAddress, challenges: Challenges): KnownPasskey {
  const challenge = readClientData(bytes(made.clientData), 'webauthn.create', address);
  if (!challenges.fits(challenge, 'add')) throw new PasskeyError('That took too long. Try again.');
  const data = bytes(made.deviceData);
  const { flags, counter } = readDeviceData(data, address);
  // After the counter: 16 bytes for the maker, 2 for the length of the id, the id.
  const id = flags & HAS_CREDENTIAL && data.length >= 55 ? data.subarray(55, 55 + data.readUInt16BE(53)) : undefined;
  if (!id?.length || id.toString('base64url') !== made.id) throw new PasskeyError('The device sent something else than a passkey.');
  readKey(made.publicKey);
  challenges.spend(challenge);
  return { id: made.id, publicKey: made.publicKey, counter };
}

export interface UsedPasskey {
  id: string;
  clientData: string;
  deviceData: string;
  signature: string;
}

/** Check that a device signed in with a passkey we know. Gives its new counter. */
export function checkUsedPasskey(used: UsedPasskey, known: KnownPasskey, address: PublicAddress, challenges: Challenges): number {
  const clientData = bytes(used.clientData);
  const challenge = readClientData(clientData, 'webauthn.get', address);
  if (!challenges.fits(challenge, 'use')) throw new PasskeyError('That took too long. Try again.');
  const data = bytes(used.deviceData);
  const { counter } = readDeviceData(data, address);
  const key = readKey(known.publicKey);
  const signed = Buffer.concat([data, createHash('sha256').update(clientData).digest()]);
  if (!verify(key.asymmetricKeyType === 'ed25519' ? null : 'sha256', signed, key, bytes(used.signature))) {
    throw new PasskeyError('That passkey doesn\'t fit.');
  }
  // One that counts and goes back is a copy. Passkeys that are kept in an account don't count: always 0.
  if ((counter > 0 || known.counter > 0) && counter <= known.counter) throw new PasskeyError('That passkey looks like a copy of another one.');
  challenges.spend(challenge);
  return counter;
}
