/**
 * The key to the web app: `~/.telecoder/web-token`.
 *
 * The server's socket is closed to other users, but the tunnel's end on the
 * browser's computer is a port, open to everything that runs there. So every
 * request for data has to carry this key. The link `telecoder web` prints
 * holds it, and the browser keeps it from then on.
 *
 * It stays the same between runs, or the app would ask for the link again
 * every time. Deleting the file makes a new one.
 */

import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export const TOKEN_FILE_NAME = 'web-token';

const TOKEN = /^[\w-]{32,}$/;

/** The key kept in `dir`, made when there is none yet. */
export function webToken(dir: string): string {
  const file = path.join(dir, TOKEN_FILE_NAME);
  try {
    const kept = fs.readFileSync(file, 'utf-8').trim();
    if (TOKEN.test(kept)) return kept;
  } catch { /* none yet */ }
  const token = randomBytes(32).toString('base64url');
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  // The mode above is only for a file that wasn't there.
  fs.chmodSync(file, 0o600);
  return token;
}

const digest = (text: string) => createHash('sha256').update(text).digest();

/** Tells whether a key that was given is the right one, in the same time whatever it is. */
export function tokenCheck(token: string): (given: string | null | undefined) => boolean {
  const expected = digest(token);
  return (given) => typeof given === 'string' && given !== '' && timingSafeEqual(digest(given), expected);
}
