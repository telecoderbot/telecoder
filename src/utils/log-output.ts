/**
 * What TeleCoder writes to its log.
 *
 * Errors are logged whole, for their stack, and one from a failed request to
 * Telegram has the URL in it, with the bot's token. The log is copied around when
 * something is looked into, so secrets are taken out on the way there, once for
 * every call.
 *
 * Every entry starts with the time, in UTC like the times in Claude Code's own logs,
 * so that the two can be laid side by side. Not in a terminal, where someone reads
 * along, nor in systemd's journal, which keeps the time itself.
 */

import { fstatSync } from 'fs';
import { isatty } from 'tty';
import { format } from 'util';
import { redactSecrets } from './sanitize.js';

/** Which stream each writes to: stdout is 1, stderr is 2. */
const METHODS = { log: 1, info: 1, debug: 1, warn: 2, error: 2 } as const;
type Method = keyof typeof METHODS;

function wantsTime(fd: number): boolean {
  if (isatty(fd)) return false;
  try {
    // systemd names the stream that goes to its journal. What it starts passes that on
    // to processes of its own, whose output can go elsewhere.
    const { dev, ino } = fstatSync(fd);
    return process.env.JOURNAL_STREAM !== `${dev}:${ino}`;
  } catch {
    return true;
  }
}

/**
 * Have `console` leave out secrets and say when it was, and put `name` in front of
 * every entry when more than one bot writes to the log.
 */
export function guardLogOutput(console: Pick<Console, Method>, name?: string): void {
  const from = name ? `[${name}] ` : '';
  for (const method of Object.keys(METHODS) as Method[]) {
    const write = console[method].bind(console);
    const timed = wantsTime(METHODS[method]);
    console[method] = (...args: unknown[]) => {
      const entry = redactSecrets(format(...args));
      // An empty line above an entry sets it apart in a terminal. Here it would be all the time stands on.
      write(timed ? `${new Date().toISOString()} ${from}${entry.replace(/^\n+/, '')}` : `${from}${entry}`);
    };
  }
}
