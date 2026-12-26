import { afterEach, describe, expect, it, vi } from 'vitest';
import { journalEntriesSchema, journalIn, memoryJournal, scoped, whenStepsDone, type JournalEntries } from '../../src/claude/journal.js';
import { beginClosing, reopen } from '../../src/utils/closing.js';

/** What is on disk, and a journal as the next bot would read it back. */
function disk() {
  let file = '{}';
  return {
    file: () => file,
    open(caughtUp?: () => void) {
      const entries: JournalEntries = journalEntriesSchema.parse(JSON.parse(file));
      return journalIn(entries, () => { file = JSON.stringify(entries); }, caughtUp);
    },
  };
}

afterEach(() => reopen());

describe('a journal', () => {
  it('does a step once, and gives its result again after a restart', async () => {
    const store = disk();
    const post = vi.fn(async () => ({ messageId: 7 }));
    expect(await store.open().step('post', post)).toEqual({ messageId: 7 });
    expect(await store.open().step('post', post)).toEqual({ messageId: 7 });
    expect(post).toHaveBeenCalledOnce();
  });

  it('knows a step that gave nothing from one that was never done', async () => {
    const store = disk();
    const nothing = vi.fn(() => undefined);
    await store.open().step('a', nothing);
    expect(await store.open().step('a', nothing)).toBeUndefined();
    expect(nothing).toHaveBeenCalledOnce();
    await store.open().step('b', () => null);
    expect(store.open().get('b')).toBeNull();
    expect(store.open().get('c')).toBeUndefined();
  });

  it('does a step again that failed', async () => {
    const store = disk();
    await expect(store.open().step('a', () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(await store.open().step('a', () => 'yes')).toBe('yes');
  });

  it('keeps the parts of it apart', async () => {
    const store = disk();
    await scoped(store.open(), 'first').step('post', () => 1);
    expect(await scoped(store.open(), 'second').step('post', () => 2)).toBe(2);
    expect(scoped(store.open(), 'first').get('post')).toBe(1);
  });

  it('forgets a part of it, for work that is done anew', async () => {
    const store = disk();
    const journal = store.open();
    await journal.step('ask', () => 1);
    await journal.step('ask/note', () => 2);
    await journal.step('asked', () => 3);
    journal.forget('ask');
    expect(['ask', 'ask/note', 'asked'].map((name) => store.open().get(name))).toEqual([undefined, undefined, 3]);

    await scoped(journal, 'first').step('post', () => 1);
    await scoped(journal, 'second').step('post', () => 2);
    scoped(journal, 'first').forget('post');
    expect(store.open().get('first/post')).toBeUndefined();
    expect(store.open().get('second/post')).toBe(2);
  });

  it('says when the code is back where it was: at a new step, or waiting', async () => {
    const store = disk();
    await store.open().step('post', () => 1);

    const atStep = vi.fn();
    const first = store.open(atStep);
    await first.step('post', () => 1);
    expect(atStep).not.toHaveBeenCalled();
    await first.step('close', () => 2);
    expect(atStep).toHaveBeenCalled();

    const waiting = vi.fn();
    let listening = false;
    void store.open(waiting).wait('answer', () => { listening = true; return new Promise(() => {}); });
    expect(listening).toBe(true);
    expect(waiting).toHaveBeenCalled();
  });
});

describe('a journal while the bot goes down', () => {
  it('starts no step any more, and finishes the ones under way', async () => {
    const store = disk();
    const journal = store.open();
    let land!: () => void;
    const under = journal.step('under way', () => new Promise<string>((resolve) => { land = () => resolve('done'); }));
    await vi.waitFor(() => expect(land).toBeDefined());

    beginClosing();
    const next = vi.fn();
    void journal.step('next', next);
    const done = vi.fn();
    void whenStepsDone(5_000).then(done);
    await new Promise((r) => setTimeout(r, 20));
    expect(done).not.toHaveBeenCalled();
    land();
    await under;
    await vi.waitFor(() => expect(done).toHaveBeenCalled());
    expect(next).not.toHaveBeenCalled();
    expect(JSON.parse(store.file())).toEqual({ 'under way': { v: 'done' } });
  });

  it('finishes what is under way with the steps in it, and starts none for what it left running', async () => {
    const posted: string[] = [];
    /** Posts a text the way the message sender does, each message a step of its own. */
    const post = async (...parts: string[]) => {
      const journal = memoryJournal();
      for (const part of parts) await journal.step(part, () => { posted.push(part); });
    };
    let land!: () => void;
    let later!: () => void;
    const left = new Promise<void>((resolve) => { later = resolve; });
    const answer = memoryJournal().step('answer', async () => {
      await new Promise<void>((resolve) => { land = resolve; });
      await post('first', 'second');
      void left.then(() => post('afterwards'));
    });
    await vi.waitFor(() => expect(land).toBeDefined());

    beginClosing();
    land();
    await answer;
    await whenStepsDone(5_000);
    later();
    await new Promise((r) => setTimeout(r, 20));
    expect(posted).toEqual(['first', 'second']);
  });

  it("doesn't stay for something that is only being waited for", async () => {
    void memoryJournal().wait('answer', () => new Promise(() => {}));
    await whenStepsDone(5_000);
  });

  it('gives up on a step that takes too long', async () => {
    void memoryJournal().step('stuck', () => new Promise(() => {}));
    const before = Date.now();
    await whenStepsDone(50);
    expect(Date.now() - before).toBeLessThan(2_000);
  });
});
