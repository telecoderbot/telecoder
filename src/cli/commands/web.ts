/**
 * `telecoder web` — the threads of every bot in a browser.
 *
 * Runs until Ctrl+C, in a process of its own: a bot neither starts it nor
 * waits for it, so it can't slow one down, and it's off unless you run it.
 * After a rebuild it starts again by itself (web/restart.ts).
 */

import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { CliIo, CommandResult } from '../dispatch.js';
import { listAllBots } from '../../utils/instances.js';
import { describeRunningBuild, getFinishedBuild, getRunningBuild } from '../../utils/build-info.js';
import { PACKAGE_ROOT } from '../../utils/install-mode.js';
import { ensureStateDir, getStateDir } from '../../utils/json-store.js';
import { becomeNewBuild, canBecomeNewBuild, programStarts, watchForBuild } from '../../web/restart.js';
import { createWebServer } from '../../web/server.js';
import { writeStarterShortcuts } from '../../web/shortcuts-file.js';
import { webToken } from '../../web/token.js';

export const WEB_SOCKET_NAME = 'web.sock';
const TUNNEL_PORT = 8722;
/** Set for the program that takes over after a rebuild. */
const RESTARTED = 'TELECODER_WEB_RESTARTED';

export function usage(): string[] {
  return [
    'Usage: telecoder web',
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

function answers(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createConnection(socket);
    probe.on('connect', () => { probe.destroy(); resolve(true); });
    probe.on('error', () => resolve(false));
  });
}

export async function run(args: string[], io: CliIo): Promise<CommandResult> {
  if (args.length > 0) {
    io.err(`Unknown option: ${args[0]}`);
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
  fs.rmSync(socket, { force: true });
  writeStarterShortcuts(dir);
  const token = webToken(dir);

  const web = createWebServer({
    appDir,
    token,
    build: getRunningBuild()?.builtAt,
    botNames: () => new Map(listAllBots().map((bot) => [bot.botId, bot.name])),
  });
  await new Promise<void>((resolve, reject) => {
    web.server.once('error', reject);
    web.server.listen(socket, resolve);
  });
  // Nobody else can enter the directory it is in either.
  fs.chmodSync(socket, 0o600);

  if (process.env[RESTARTED]) {
    delete process.env[RESTARTED];
    io.out(`Started again on the new build: ${describeRunningBuild() ?? 'unknown'}`);
  } else {
    tellHowToReach(io, socket, token);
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
  if (over === 'rebuilt') becomeNewBuild({ [RESTARTED]: '1' });
  return 0;
}

function tellHowToReach(io: CliIo, socket: string, token: string): void {
  io.out('The web app is running. On the computer your browser is on:');
  io.out('');
  io.out(`  ${tunnelCommand(socket)}`);
  io.out('');
  io.out(`and open ${appLink(token)}`);
  io.out('');
  io.out('The link holds the key to the app. Your browser keeps it, so from then on');
  io.out(`http://localhost:${TUNNEL_PORT} will do. Ctrl+C here stops the app.`);
}
