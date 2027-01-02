/**
 * The web app's address on the internet, when it is given one: WEB_URL.
 *
 * `telecoder web` runs without a bot, so it reads these settings itself, from the
 * same .env and with the environment first, as the bots do.
 */

import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'dotenv';
import { configFile } from '../utils/config-home.js';
import { legacyEnv } from '../utils/legacy-env.js';

/** Where the app is, as a browser sees it. */
export interface PublicAddress {
  /** `https://telecoder.example.com` */
  origin: string;
  /** With the port, if it has one: what the Host header says. */
  host: string;
}

export interface PublicSettings {
  address: PublicAddress;
  /** The socket for the web server that has the address. Apart from the tunnel's, which takes the key. */
  socket: string;
}

/** Reads an address. Throws with what is wrong with it. */
export function parseAddress(given: string): PublicAddress {
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    throw new Error(`WEB_URL has to be an address like https://telecoder.example.com, not "${given}".`);
  }
  if (url.protocol !== 'https:') throw new Error('WEB_URL has to start with https://. Without it others could read along, your password too.');
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new Error('WEB_URL has to be a name of its own, with nothing after it.');
  return { origin: url.origin, host: url.host };
}

export function settingsFile(): Record<string, string> {
  try {
    return parse(fs.readFileSync(legacyEnv('ENV_PATH') || configFile('.env')));
  } catch {
    return {};
  }
}

/** Undefined when the app has no address, as is the default. */
export function publicSettings(stateDir: string, env: NodeJS.ProcessEnv = process.env, file = settingsFile()): PublicSettings | undefined {
  const read = (name: string) => (env[name] ?? file[name])?.trim();
  const given = read('WEB_URL');
  if (!given) return undefined;
  const socket = read('WEB_PUBLIC_SOCKET') || path.join(stateDir, 'web-public', 'web.sock');
  if (!path.isAbsolute(socket)) throw new Error('WEB_PUBLIC_SOCKET has to be a full path.');
  return { address: parseAddress(given), socket };
}
