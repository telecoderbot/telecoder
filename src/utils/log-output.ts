/**
 * What the bot writes to its log.
 *
 * Errors are logged whole, for their stack, and one from a failed request to
 * Telegram has the URL in it, with the bot's token. The log is copied around when
 * something is looked into, so secrets are taken out on the way there, once for
 * every call.
 */

import { format } from 'util';
import { redactSecrets } from './sanitize.js';

const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

/**
 * Have `console` leave out secrets, and put `name` in front of every line when
 * more than one bot writes to the log.
 */
export function guardLogOutput(console: Pick<Console, typeof METHODS[number]>, name?: string): void {
  for (const method of METHODS) {
    const write = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      const line = redactSecrets(format(...args));
      write(name ? `[${name}] ${line}` : line);
    };
  }
}
