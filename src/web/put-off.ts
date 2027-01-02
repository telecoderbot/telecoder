/**
 * The questions the user put off in the app: they stay open, but no longer
 * count as something to deal with.
 *
 * What is put off is the question and not the thread, so the next one counts
 * again. Kept on the server, for it to hold in every browser.
 */

import * as path from 'path';
import { PUT_OFF_FILE_NAME, readPutOff, type PutOffMark } from '../claude/put-off-file.js';
import { ensureStateDir, writeJsonFile } from '../utils/json-store.js';
import type { StoredThread } from './threads.js';

function markOf({ info, lastTurn }: StoredThread): Omit<PutOffMark, 'at'> | undefined {
  if (info.state !== 'waiting' && info.state !== 'asks') return undefined;
  return { state: info.state, when: info.since ?? lastTurn, questions: (info.questions ?? []).map(({ id }) => id) };
}

export class PutOff {
  private marks: Map<string, PutOffMark>;

  constructor(private readonly dir: string) {
    this.marks = new Map(Object.entries(readPutOff(dir)));
  }

  has(thread: StoredThread): boolean {
    const mark = this.marks.get(thread.info.key);
    const now = mark && markOf(thread);
    // One that timed out has no buttons left, and is still the same one.
    return now !== undefined && now.state === mark!.state && now.when === mark!.when && now.questions.every((id) => mark!.questions.includes(id));
  }

  /**
   * Put off what a thread asks, or bring it back. False when it asks nothing.
   * `threads` are all there are: what it has of others goes.
   */
  set(thread: StoredThread, putOff: boolean, threads: ReadonlyMap<string, StoredThread>): boolean {
    const mark = markOf(thread);
    if (putOff && !mark) return false;
    const marks = new Map([...this.marks].filter(([key]) => threads.has(key)));
    if (putOff) marks.set(thread.info.key, { ...mark!, at: Date.now() });
    else marks.delete(thread.info.key);
    ensureStateDir(this.dir, 'Web');
    writeJsonFile(path.join(this.dir, PUT_OFF_FILE_NAME), { threads: Object.fromEntries(marks) }, 'Web', { rethrow: true });
    this.marks = marks;
    return true;
  }
}
