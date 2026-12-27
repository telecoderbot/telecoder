/**
 * `telecoder web` — the threads of every bot in a browser, read-only.
 *
 * Runs until Ctrl+C, in a process of its own: a bot neither starts it nor
 * waits for it, so it can't slow one down, and it's off unless you run it.
 */

import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { CliIo, CommandResult } from '../dispatch.js';
import { listAllBots } from '../../utils/instances.js';
import { PACKAGE_ROOT } from '../../utils/install-mode.js';
import { ensureStateDir, getStateDir } from '../../utils/json-store.js';
import { createWebServer } from '../../web/server.js';
import { writeStarterShortcuts } from '../../web/shortcuts-file.js';

export const WEB_SOCKET_NAME = 'web.sock';
const TUNNEL_PORT = 8722;

export function usage(): string[] {
  return [
    'Usage: telecoder web',
    '',
    'Shows the threads of all your bots in a browser: a fast, keyboard-driven list with their',
    'live status, search and the conversations. Read-only for now, so you still answer in Telegram.',
    'Runs until Ctrl+C.',
    '',
    'It listens on a socket only your user can open, never on a port. Reach it over SSH, from',
    'the computer your browser is on:',
    '',
    `  ${tunnelCommand()}`,
    '',
    `and open http://localhost:${TUNNEL_PORT}`,
  ];
}

export function tunnelCommand(socket = path.join(getStateDir(), WEB_SOCKET_NAME)): string {
  return `ssh -N -C -L ${TUNNEL_PORT}:${socket} ${os.userInfo().username}@SERVER`;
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
    return 1;
  }
  fs.rmSync(socket, { force: true });
  writeStarterShortcuts(dir);

  const web = createWebServer({
    appDir,
    botNames: () => new Map(listAllBots().map((bot) => [bot.botId, bot.name])),
  });
  await new Promise<void>((resolve, reject) => {
    web.server.once('error', reject);
    web.server.listen(socket, resolve);
  });
  // Nobody else can enter the directory it is in either.
  fs.chmodSync(socket, 0o600);

  io.out('The web app is running. On the computer your browser is on:');
  io.out('');
  io.out(`  ${tunnelCommand(socket)}`);
  io.out('');
  io.out(`and open http://localhost:${TUNNEL_PORT}. Ctrl+C here stops it.`);

  await new Promise<void>((resolve) => {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => resolve());
  });
  await web.close();
  fs.rmSync(socket, { force: true });
  return 0;
}
