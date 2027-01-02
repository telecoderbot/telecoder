/**
 * `telecoder web` — the threads of every bot in a browser.
 *
 * Runs until Ctrl+C, in a process of its own: a bot neither starts it nor
 * waits for it, so it can't slow one down, and it's off unless you run it.
 * After a rebuild it starts again by itself (web/restart.ts).
 */

import * as fs from 'fs';
import type * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { CliIo, CommandResult } from '../dispatch.js';
import { listAllBots } from '../../utils/instances.js';
import { describeRunningBuild, getFinishedBuild, getRunningBuild } from '../../utils/build-info.js';
import { PACKAGE_ROOT } from '../../utils/install-mode.js';
import { ensureStateDir, getStateDir } from '../../utils/json-store.js';
import { becomeNewBuild, canBecomeNewBuild, programStarts, watchForBuild } from '../../web/restart.js';
import { LINK_MINUTES, Login } from '../../web/login.js';
import { publicSettings, settingsFile, type PublicSettings } from '../../web/public-address.js';
import { createWebServer, setLoginLink } from '../../web/server.js';
import { writeStarterShortcuts } from '../../web/shortcuts-file.js';
import { webToken } from '../../web/token.js';

export const WEB_SOCKET_NAME = 'web.sock';
const TUNNEL_PORT = 8722;
/** Set for the program that takes over after a rebuild. */
const RESTARTED = 'TELECODER_WEB_RESTARTED';

export function usage(): string[] {
  return [
    'Usage: telecoder web [set-login | devices | remove-device <number>]',
    '',
    'Shows the threads of all your bots in a browser: a fast, keyboard-driven list with their',
    'live status, search and the conversations. You can send messages and answer questions',
    'from it. Files are for Telegram.',
    'Runs until Ctrl+C, and starts again by itself after a rebuild.',
    '',
    'It listens on a socket only your user can open, never on a port. Reach it over SSH, from',
    'the computer your browser is on:',
    '',
    `  ${tunnelCommand()}`,
    '',
    'and open the link that "telecoder web" prints. It holds the key to the app, which your',
    `browser keeps: after that, http://localhost:${TUNNEL_PORT} will do.`,
    '',
    'It can have an address on the internet as well, set as WEB_URL in the .env. There it takes a',
    'password and a code from an authenticator app:',
    '',
    '  telecoder web set-login           Print a link to choose them at, or new ones',
    '  telecoder web devices             List the browsers that are signed in',
    '  telecoder web remove-device <n>   Sign out number n in that list',
  ];
}

/**
 * `localhost:` keeps the port to the computer the browser is on, whatever its
 * GatewayPorts says. And ssh stops when the port is taken, so that what
 * answers on it is never something else.
 */
export function tunnelCommand(socket = path.join(getStateDir(), WEB_SOCKET_NAME)): string {
  return `ssh -N -C -o ExitOnForwardFailure=yes -L localhost:${TUNNEL_PORT}:${socket} ${os.userInfo().username}@SERVER`;
}

/** The app's address with the key to it, which the app takes out of the address bar and keeps. */
export function appLink(token: string): string {
  return `http://localhost:${TUNNEL_PORT}/#${token}`;
}

/**
 * The bots in instances.json, and the one in the .env, which `telecoder start
 * --single` runs. Undefined without an instances.json: the one bot there is
 * may have its token from anywhere.
 */
export function configuredBots(listed: string[], token: string | undefined): Set<string> | undefined {
  if (listed.length === 0) return undefined;
  const own = token?.split(':')[0];
  return new Set(own ? [...listed, own] : listed);
}

function answers(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createConnection(socket);
    probe.on('connect', () => { probe.destroy(); resolve(true); });
    probe.on('error', () => resolve(false));
  });
}

export async function run(args: string[], io: CliIo): Promise<CommandResult> {
  let settings: PublicSettings | undefined;
  try {
    settings = publicSettings(getStateDir());
  } catch (err) {
    io.err((err as Error).message);
    return 1;
  }
  if (args.length > 0) {
    const code = manageDevices(args, io, settings);
    if (code !== undefined) return code;
    io.err(`Unknown option: ${args.join(' ')}`);
    for (const line of usage()) io.err(line);
    return 2;
  }
  const appDir = path.join(PACKAGE_ROOT, 'dist', 'web');
  if (!fs.existsSync(path.join(appDir, 'app', 'main.js'))) {
    io.err('The web app isn\'t built yet. Run "npm run build" first.');
    return 1;
  }
  const dir = getStateDir();
  ensureStateDir(dir, 'Web');
  const socket = path.join(dir, WEB_SOCKET_NAME);
  if (await answers(socket)) {
    io.err('telecoder web is running already. To reach it:');
    io.err(`  ${tunnelCommand(socket)}`);
    io.err(`and open ${appLink(webToken(dir))}`);
    return 1;
  }
  if (settings && !await clearPublicSocket(settings.socket, io)) return 1;
  fs.rmSync(socket, { force: true });
  writeStarterShortcuts(dir);
  const token = webToken(dir);

  const web = createWebServer({
    appDir,
    token,
    address: settings?.address,
    build: getRunningBuild()?.builtAt,
    botNames: () => new Map(listAllBots().map((bot) => [bot.botId, bot.name])),
    shownBots: () => configuredBots(listAllBots().map((bot) => bot.botId), process.env.TELEGRAM_BOT_TOKEN ?? settingsFile().TELEGRAM_BOT_TOKEN),
    // Where a relative one starts is a setting of the bots'.
    botHomes: () => new Map(listAllBots().flatMap(({ botId, home }) => (home && path.isAbsolute(home) ? [[botId, path.resolve(home)]] : []))),
  });
  const listen = (server: http.Server, at: string) => new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(at, resolve);
  });
  await listen(web.server, socket);
  // Nobody else can enter the directory it is in either.
  fs.chmodSync(socket, 0o600);
  if (settings && web.publicServer) {
    await listen(web.publicServer, settings.socket);
    // What comes in here is the internet's anyhow. Who can enter the directory decides which web server gets to it.
    fs.chmodSync(settings.socket, 0o666);
  }

  if (process.env[RESTARTED]) {
    delete process.env[RESTARTED];
    io.out(`Started again on the new build: ${describeRunningBuild() ?? 'unknown'}`);
  } else {
    tellHowToReach(io, socket, token, settings);
  }

  const over = await new Promise<'stopped' | 'rebuilt'>((resolve) => {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => resolve('stopped'));
    watchForBuild({ current: () => getFinishedBuild()?.builtAt, works: programStarts }, () => {
      if (canBecomeNewBuild()) resolve('rebuilt');
      else io.err('TeleCoder was rebuilt. Stop this with Ctrl+C and run it again to get the new build: this version of Node can\'t do that by itself.');
    });
  });
  await web.close();
  fs.rmSync(socket, { force: true });
  if (settings) fs.rmSync(settings.socket, { force: true });
  if (over === 'rebuilt') becomeNewBuild({ [RESTARTED]: '1' });
  return 0;
}

/** Make room for the socket that a web server gets to. False when it can't be there. */
async function clearPublicSocket(socket: string, io: CliIo): Promise<boolean> {
  try {
    // One that is there keeps the permissions it has: they say which web server can get in.
    fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
    const there = fs.lstatSync(socket, { throwIfNoEntry: false });
    if (there && (!there.isSocket() || await answers(socket))) {
      io.err(`${socket} is in use by something else. WEB_PUBLIC_SOCKET can name another path.`);
      return false;
    }
    fs.rmSync(socket, { force: true });
    return true;
  } catch (err) {
    io.err(`Can't make ${socket}: ${(err as Error).message}`);
    return false;
  }
}

/** The commands about who gets in. They change a file, which a "telecoder web" that runs reads again. Undefined for something else. */
export function manageDevices([command, ...rest]: string[], io: CliIo, settings: PublicSettings | undefined, dir = getStateDir()): number | undefined {
  if (command === 'set-login' && rest.length === 0) {
    if (!settings) {
      io.err('The web app has no address on the internet yet. Set WEB_URL in the .env, like WEB_URL=https://telecoder.example.com');
      return 1;
    }
    ensureStateDir(dir, 'Web');
    const login = new Login(dir);
    io.out(`Open this within ${LINK_MINUTES} minutes, to choose a password and connect an authenticator app:`);
    io.out('');
    io.out(`  ${setLoginLink(settings.address, login.makeLink())}`);
    io.out('');
    io.out('It works once, for whoever opens it, so keep it to yourself. The login there was works until');
    io.out('you save the new one, which signs everybody out.');
    return 0;
  }
  const login = new Login(dir);
  if (command === 'devices' && rest.length === 0) {
    const day = (at: number) => new Date(at).toISOString().slice(0, 10);
    login.list().forEach(({ name, signedInAt, usedAt }, i) => io.out(`${i + 1}. ${name} (signed in ${day(signedInAt)}, last used ${day(usedAt)})`));
    if (login.list().length === 0) io.out('Nobody is signed in.');
    return 0;
  }
  if (command === 'remove-device' && rest.length === 1) {
    const device = /^\d+$/.test(rest[0]!) ? login.list()[Number(rest[0]) - 1] : undefined;
    if (!device || !login.remove(device.id)) {
      io.err(`There is no device ${rest[0]}. "telecoder web devices" lists them.`);
      return 1;
    }
    io.out(`Signed out ${device.name}.`);
    return 0;
  }
  return undefined;
}

function tellHowToReach(io: CliIo, socket: string, token: string, settings?: PublicSettings): void {
  io.out('The web app is running. On the computer your browser is on:');
  io.out('');
  io.out(`  ${tunnelCommand(socket)}`);
  io.out('');
  io.out(`and open ${appLink(token)}`);
  io.out('');
  io.out('The link holds the key to the app. Your browser keeps it, so from then on');
  io.out(`http://localhost:${TUNNEL_PORT} will do. Ctrl+C here stops the app.`);
  if (!settings) return;
  io.out('');
  io.out(`It is also at ${settings.address.origin}, for a web server that passes it on to`);
  io.out(`  ${settings.socket}`);
  io.out('"telecoder web set-login" sets the password for there.');
}
