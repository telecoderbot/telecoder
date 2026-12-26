/**
 * Work that goes on where it was after the bot restarts.
 *
 * Some of what the bot does takes minutes or hours, such as waiting for the
 * answer to a question, and a restart can come at any moment in it. Code that
 * knows how to pick each of those up halfway would only ever run after a
 * restart, and so never quite work. So there is only the code that does the
 * work, and after a restart it runs again from the top.
 *
 * What makes that safe is its journal. Everything it does that mustn't happen
 * twice is a step: the first time a step runs, its result goes to disk, and when
 * the code comes by again, the step is skipped and gives the result it had. A
 * question that is in the chat isn't asked again, and the code goes on to wait
 * for its answer, under the id its buttons carry.
 *
 * Code written this way keeps to three rules:
 *  - what it does outside its steps is harmless to do twice;
 *  - what a step or a wait gives survives JSON;
 *  - each has a name of its own, or its own `scoped` part of the journal.
 *
 * A step cut off halfway left no result, so it runs again. After a crash that
 * can happen. When the bot is told to stop it doesn't: no step starts any more
 * (utils/closing.ts), and those under way get a moment to end.
 */

import { AsyncLocalStorage } from 'async_hooks';
import { z } from 'zod';
import { unlessClosing } from '../utils/closing.js';

export interface Journal {
  /** Do something once, however often the code comes by. */
  step<T>(name: string, run: () => Promise<T> | T): Promise<T>;
  /**
   * Wait for something from outside, once. Unlike a step it can be cut off and
   * started again, so nothing has to stay for it when the bot stops.
   */
  wait<T>(name: string, run: () => Promise<T>): Promise<T>;
  /** Say that it waits now, for work that does that in a way of its own. `wait` says so itself. */
  waiting(): void;
  /** What a step or a wait gave, or what was last `set`. */
  get<T>(name: string): T | undefined;
  /** Note something that can change. */
  set(name: string, value: unknown): void;
  /** Forget what `name` gave, or everything in the part of the journal that is called that, so that it can be done anew. */
  forget(name: string): void;
}

/** Each result in an object of its own, so that one that is `undefined` is still there in JSON, as `{}`. */
export const journalEntriesSchema = z.record(z.string(), z.object({ v: z.unknown().optional() }));
export type JournalEntries = Record<string, { v?: unknown }>;

let underWay = 0;
let onAllDone: (() => void)[] = [];
/** What the code is in the middle of finishing, if anything. */
const finishing = new AsyncLocalStorage<{ over: boolean }>();

/**
 * Do something that has to be finished once it has begun, such as posting a
 * message and noting its id. It doesn't begin any more when the bot is on its way
 * out, and gets a moment to end when it had. A step is this, with a result to keep.
 */
export async function uninterrupted<T>(run: () => Promise<T> | T): Promise<T> {
  // A part of something that has begun, which can't end without it.
  if (finishing.getStore()?.over === false) return run();
  await unlessClosing();
  return finish(run);
}

/** The same for something nobody goes on with after this bot: it begins even when that one is on its way out. */
export async function finish<T>(run: () => Promise<T> | T): Promise<T> {
  const work = { over: false };
  underWay++;
  try {
    return await finishing.run(work, async () => run());
  } finally {
    work.over = true;
    if (--underWay === 0) for (const done of onAllDone.splice(0)) done();
  }
}

/**
 * A journal in `entries`, with `save` to call when they change. `caughtUp` is
 * called when the code gets to something it hadn't done before, or waits again.
 */
export function journalIn(entries: JournalEntries, save: () => void, caughtUp: () => void = () => {}): Journal {
  const set = (name: string, v: unknown): void => {
    entries[name] = { v };
    save();
  };
  return {
    get: <T>(name: string) => entries[name]?.v as T | undefined,
    set,
    forget(name) {
      for (const key of Object.keys(entries)) {
        if (key === name || key.startsWith(`${name}/`)) delete entries[key];
      }
      save();
    },
    waiting: caughtUp,
    async step<T>(name: string, run: () => Promise<T> | T): Promise<T> {
      const before = entries[name];
      if (before) return before.v as T;
      caughtUp();
      return uninterrupted(async () => {
        const result = await run();
        set(name, result);
        return result;
      });
    },
    async wait<T>(name: string, run: () => Promise<T>): Promise<T> {
      const before = entries[name];
      if (before) return before.v as T;
      const waiting = run();
      caughtUp();
      const result = await waiting;
      set(name, result);
      return result;
    },
  };
}

/** For work that ends with the bot. */
export function memoryJournal(): Journal {
  return journalIn({}, () => {});
}

/** A part of `journal` with names of its own, for work that is done more than once in it. */
export function scoped(journal: Journal, scope: string): Journal {
  const named = (name: string): string => `${scope}/${name}`;
  return {
    step: (name, run) => journal.step(named(name), run),
    wait: (name, run) => journal.wait(named(name), run),
    waiting: () => journal.waiting(),
    get: (name) => journal.get(named(name)),
    set: (name, value) => journal.set(named(name), value),
    forget: (name) => journal.forget(named(name)),
  };
}

/** Resolves once nothing that has to be finished is under way, or after `maxMs`. */
export function whenStepsDone(maxMs: number): Promise<void> {
  if (underWay === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, maxMs);
    onAllDone.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
