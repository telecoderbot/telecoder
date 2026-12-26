// Loaded into the bots of a scenario that crashes them (`crashes: true` with
// `launcher: true`). When the file at CRASH turns up, the bot throws an error
// nobody catches, and so ends then and there, with nothing closed or written
// down. The launcher and the Claude host, which aren't worker threads, stay up.
//
// The error says how many messages the bot was sending just then. Telegram may have
// posted such a one without the bot hearing its id, so the next bot sends it again and
// can't take the first away: the one case in which the chat may get something twice.
import { subscribe } from 'node:diagnostics_channel';
import { existsSync, rmSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';
import { CRASH } from './paths.mjs';

if (!isMainThread) {
  const sending = new Set();
  subscribe('http.client.request.start', ({ request }) => {
    if (!/\/(send|forward|copy)[A-Z]\w*$/.test(request.path) || /\/sendChatAction$/.test(request.path)) return;
    sending.add(request);
    request.once('close', () => sending.delete(request));
  });
  setInterval(() => {
    if (!existsSync(CRASH)) return;
    rmSync(CRASH);
    throw new Error(`Crashed on demand while sending ${sending.size}`);
  }, 100).unref();
}
