// Loaded into the bots of a scenario that crashes them (`crashes: true` with
// `launcher: true`). When the file at CRASH turns up, the bot throws an error
// nobody catches, and so ends then and there, with nothing closed or written
// down. The launcher and the Claude host, which aren't worker threads, stay up.
import { existsSync, rmSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';
import { CRASH } from './paths.mjs';

if (!isMainThread) {
  setInterval(() => {
    if (!existsSync(CRASH)) return;
    rmSync(CRASH);
    throw new Error('Crashed on demand');
  }, 100).unref();
}
