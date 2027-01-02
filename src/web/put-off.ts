/**
 * The questions the user put off in the app: they stay open, but no longer
 * count as something to deal with.
 *
 * What is put off is the question and not the thread, so the next one counts
 * again. Kept on the server, for it to hold in every browser.
 */

import * as path from 'path';
import { z } from 'zod';
import { ensureStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import type { StoredThread } from './threads.js';

export const PUT_OFF_FILE_NAME = 'web-put-off.json';

/** What tells a question from the next one in its thread. */
const markSchema = z.object({
  state: z.enum(['waiting', 'asks']),
  /** When the wait started, or else the turn that was the last one then. */
  when: z.union([z.number(), z.string()]),
  questions: z.array(z.number()),
});
type Mark = z.infer<typeof markSchema>;
const fileSchema = z.object({ threads: z.record(z.string(), markSchema) });

function markOf({ info, lastTurn }: StoredThread): Mark | undefined {
  if (info.state !== 'waiting' && info.state !== 'asks') return undefined;
  return { state: info.state, when: info.since ?? lastTurn, questions: (info.questions ?? []).map(({ id }) => id) };
}

export class PutOff {
  private readonly file: string;
  private marks: Map<string, Mark>;

  constructor(private readonly dir: string) {
    this.file = path.join(dir, PUT_OFF_FILE_NAME);
    this.marks = new Map(Object.entries(readJsonFile(this.file, fileSchema, 'Web')?.threads ?? {}));
  }

  has(thread: StoredThread): boolean {
    const mark = this.marks.get(thread.info.key);
    const now = mark && markOf(thread);
    // One that timed out has no buttons left, and is still the same one.
    return now !== undefined && now.state === mark!.state && now.when === mark!.when && now.questions.every((id) => mark!.questions.includes(id));
  }

  /** Put off what a thread asks, or bring it back. False when it asks nothing. `threads` are all there are: what it has of others goes. */
  set(thread: StoredThread, putOff: boolean, threads: ReadonlyMap<string, StoredThread>): boolean {
    const mark = markOf(thread);
    if (putOff && !mark) return false;
    if (putOff) this.marks.set(thread.info.key, mark!);
    else this.marks.delete(thread.info.key);
    this.marks = new Map([...this.marks].filter(([key]) => threads.has(key)));
    ensureStateDir(this.dir, 'Web');
    writeJsonFile(this.file, { threads: Object.fromEntries(this.marks) }, 'Web');
    return true;
  }
}
