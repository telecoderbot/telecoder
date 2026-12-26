/**
 * What a button stands for, when that doesn't fit in the button.
 *
 * Telegram gives a button 64 bytes for its data, so one that sends a whole
 * message carries a short id, and the message is kept here. It is kept on disk:
 * the button stays in the chat over a restart, and has to go on working there.
 *
 * Each kind of button has a file of its own, `<name>-<BOT_ID>.json`.
 */

import { randomBytes } from 'crypto';
import * as path from 'path';
import { z, type ZodType } from 'zod';
import { BOT_ID } from '../config.js';
import { ensureStateDir, getStateDir, readJsonFile, writeJsonFile } from './json-store.js';

export interface KeptButtons<T> {
  /** Keep what a new button stands for. Gives the id to put on it. */
  keep(value: T): string;
  get(id: string): T | undefined;
  /**
   * The button was tapped. Whether it can be is decided here: from now on it doesn't run
   * out any more, however long the tap has to wait before something is done with it.
   */
  claim(id: string): T | undefined;
  /** For a button that works once. */
  drop(id: string): void;
  /** Test seam: forget them all, on disk too. */
  clear(): void;
}

export function keptButtons<T>(name: string, schema: ZodType<T>, { ttlMs, max }: { ttlMs: number; max: number }): KeptButtons<T> {
  const fileSchema = z.object({
    kept: z.array(z.object({ id: z.string(), at: z.number(), claimed: z.boolean().optional(), value: schema })),
  });
  type Kept = z.infer<typeof fileSchema>['kept'][number];
  let kept: Kept[] | undefined;

  const file = (): string => path.join(getStateDir(), `${name}-${BOT_ID}.json`);
  const load = (): Kept[] => (kept ??= readJsonFile(file(), fileSchema, 'Buttons')?.kept ?? []);
  const store = (next: Kept[]): void => {
    kept = next;
    ensureStateDir(getStateDir(), 'Buttons');
    writeJsonFile(file(), { kept }, 'Buttons');
  };
  const fresh = (one: Kept): boolean => Date.now() - one.at <= ttlMs;
  const works = (one: Kept): boolean => one.claimed === true || fresh(one);

  return {
    keep(value) {
      const id = randomBytes(6).toString('base64url');
      // The oldest are in front.
      store([...load().filter(works), { id, at: Date.now(), value } as Kept].slice(-max));
      return id;
    },
    get: (id) => load().find((one) => one.id === id && works(one))?.value as T | undefined,
    claim(id) {
      const tapped = load().find((one) => one.id === id && fresh(one));
      if (tapped && !tapped.claimed) store(load().map((one) => (one === tapped ? { ...one, claimed: true } : one)));
      return tapped?.value as T | undefined;
    },
    drop(id) {
      if (load().some((one) => one.id === id)) store(load().filter((one) => one.id !== id));
    },
    clear: () => store([]),
  };
}
