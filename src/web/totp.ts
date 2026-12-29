/** The codes of authenticator apps (RFC 6238): six digits that change every 30 seconds, from a secret both sides have. */

import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

const STEP_MS = 30_000;
/** Clocks differ, and typing takes time: the code before and the one after will do too. */
const STEPS_OFF = 1;
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** 20 bytes, in base32 without padding. */
export const SECRET = /^[A-Z2-7]{32}$/;

export function newTotpSecret(): string {
  // 256 is a whole number of times 32, so each letter is as likely.
  return Array.from(randomBytes(32), (byte) => LETTERS[byte % 32]).join('');
}

function fromBase32(text: string): Buffer {
  const bits = [...text].map((letter) => LETTERS.indexOf(letter).toString(2).padStart(5, '0')).join('');
  return Buffer.from(Array.from({ length: Math.floor(bits.length / 8) }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8), 2)));
}

/** The digits for one stretch of 30 seconds, counted from 1970. */
export function codeAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', fromBase32(secret)).update(counter).digest();
  const from = mac.at(-1)! & 0x0f;
  return String((mac.readUInt32BE(from) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export const stepAt = (now: number) => Math.floor(now / STEP_MS);

/** Which stretch of time these digits are of, if one around now. */
export function fittingStep(secret: string, digits: string, now: number): number | undefined {
  if (!/^\d{6}$/.test(digits)) return undefined;
  let found: number | undefined;
  for (let step = stepAt(now) - STEPS_OFF; step <= stepAt(now) + STEPS_OFF; step++) {
    if (step >= 0 && timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(digits))) found = step;
  }
  return found;
}

/** What an authenticator app reads from the QR code. `where` tells it apart from others there. */
export const totpUri = (secret: string, where: string) => `otpauth://totp/TeleCoder:${encodeURIComponent(where)}?secret=${secret}&issuer=TeleCoder`;
