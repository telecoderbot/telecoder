/**
 * Whether the user put off, in the web app, what a session of this bot waits on.
 *
 * Read from the file each time, which is seldom: so it also holds after a
 * restart, when the questions that are still open are waited on again.
 */

import { BOT_ID } from '../config.js';
import { getStateDir } from '../utils/json-store.js';
import { readPutOff } from './put-off-file.js';
import { newestWait } from './waiting-on-user.js';

/** `lastTurn` is the session's last activity: a message set aside has no start of its wait to go by. */
export function isPutOff(sessionKey: string, lastTurn?: string): boolean {
  const mark = readPutOff(getStateDir())[`${BOT_ID}/${sessionKey}`];
  if (mark?.state !== 'waiting') return false;
  const newest = newestWait(sessionKey);
  // Anything asked since then wasn't put off.
  return newest === undefined ? mark.when === lastTurn : newest <= mark.at;
}
