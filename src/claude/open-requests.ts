/**
 * The calls of claude's hooks and tools that are waiting for something, on disk.
 *
 * Such a call can take as long as its user does: a question, a permission
 * prompt, a secret. While the bot restarts, the Claude host holds on to it and
 * then gives it to the next bot, under the same id (host/claude-host.ts). What
 * that bot needs to go on with it, rather than ask a second time, is the call's
 * journal (journal.ts).
 *
 * A call gets an entry with its first step, so the many that are answered on the
 * spot never touch the disk, and loses it once its answer is with the host.
 *
 * Not every call from before a restart comes in again: claude may have given up
 * on it, or ended, while no bot was there. And one that does may be from a claude
 * the bot no longer goes on with. Their questions are still in the chat then,
 * looking open. startup/open-questions.ts closes those.
 */

import * as path from 'path';
import { z } from 'zod';
import { BOT_ID } from '../config.js';
import { ensureStateDir, getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { journalEntriesSchema, journalIn, type Journal, type JournalEntries } from './journal.js';

/** How long the host gets to send the calls it held. It sends them all at once. */
const ARRIVE_MS = 1_000;
/** How long those get to go through what they had done already. */
const CATCH_UP_MS = 3_000;

const requestSchema = z.object({ path: z.string(), entries: journalEntriesSchema });
const fileSchema = z.object({ requests: z.record(z.string(), requestSchema) });

interface OpenRequest {
  path: string;
  entries: JournalEntries;
}

const open = new Map<string, OpenRequest>();
const answered = new WeakSet<OpenRequest>();
/** Calls from before the restart that didn't come in again so far. */
const absent = new Set<string>();
/** Those that did, from a claude that isn't any chat's now. */
const unclaimed = new Set<string>();
/** Those that did, and aren't back where they were so far. */
const behind = new Set<string>();
let onProgress = (): void => {};

function requestsFile(): string {
  return path.join(getStateDir(), `requests-${BOT_ID}.json`);
}

function save(): void {
  ensureStateDir(getStateDir(), 'OpenRequests');
  writeJsonFile(requestsFile(), { requests: Object.fromEntries(open) }, 'OpenRequests');
}

/** Read what the last bot left. Called once, before the host sends its calls. */
export function initOpenRequests(): void {
  const file = readJsonFile(requestsFile(), fileSchema, 'OpenRequests');
  for (const [id, request] of Object.entries(file?.requests ?? {})) {
    open.set(id, request);
    absent.add(id);
  }
}

function caughtUp(id: string): void {
  if (behind.delete(id)) onProgress();
}

/** The journal of a call that has come in, which may have come in before. */
export function journalOf(id: string, route: string): Journal {
  const request = open.get(id) ?? { path: route, entries: {} };
  if (absent.delete(id)) {
    behind.add(id);
    onProgress();
  }
  const saveRequest = (): void => {
    if (answered.has(request)) return;
    open.set(id, request);
    save();
  };
  return journalIn(request.entries, saveRequest, () => caughtUp(id));
}

/** The answer to this call is on its way, or nobody waits for it any more. */
export function forgetRequest(id: string): void {
  caughtUp(id);
  const request = open.get(id);
  if (!request) return;
  answered.add(request);
  open.delete(id);
  save();
}

/** There is no chat to go on with this call in. */
export function abandonRequest(id: string): void {
  if (open.has(id)) unclaimed.add(id);
  caughtUp(id);
}

/** Resolves once `done` says so, or after `maxMs`. */
function until(done: () => boolean, maxMs: number): Promise<void> {
  if (done()) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      onProgress = () => {};
      resolve();
    };
    const timer = setTimeout(finish, maxMs);
    onProgress = () => { if (done()) finish(); };
  });
}

/** Resolves once every call from before the restart that claude still waits on is back where it was. */
export async function whenCaughtUp(): Promise<void> {
  await until(() => absent.size === 0, ARRIVE_MS);
  await until(() => behind.size === 0, CATCH_UP_MS);
}

/** Take out the calls from before the restart that nobody waits on any more, and give what is in their journals. */
export function takeAbandoned(): JournalEntries[] {
  const ids = [...absent, ...unclaimed];
  const abandoned = ids.map((id) => open.get(id)!.entries);
  for (const id of ids) open.delete(id);
  absent.clear();
  unclaimed.clear();
  if (ids.length > 0) save();
  return abandoned;
}

/** Test seam, standing in for a restart: forget what's in memory, leaving the file. */
export function forgetOpenRequests(): void {
  open.clear();
  absent.clear();
  unclaimed.clear();
  behind.clear();
}
