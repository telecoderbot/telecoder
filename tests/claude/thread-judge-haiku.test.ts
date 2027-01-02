import { describe, it, expect, vi } from 'vitest';
import { buildQuotePrompt, parseQuotes } from '../../src/claude/question-quote-haiku.js';
import { buildJudgePrompt, parseVerdicts } from '../../src/claude/thread-judge-haiku.js';

describe('thread judge', () => {
  it('reads one verdict per numbered line, in the forms Haiku tends to write', () => {
    expect(parseVerdicts('1: DONE\n2. open\n3) **OPEN**\n4 - done', 4)).toEqual(['done', 'open', 'open', 'done']);
  });

  it('leaves out items it was not given an answer for, and numbers out of range', () => {
    expect(parseVerdicts('Sure!\n2: DONE\n7: OPEN', 3)).toEqual([undefined, 'done', undefined]);
  });

  it("numbers the threads and keeps the end of a long reply, where the loose ends are", () => {
    const prompt = buildJudgePrompt([
      { topic: 'Cleanup', lastUserMessage: 'go', lastReply: 'x'.repeat(1000) + ' Want me to push?' },
      {},
    ]);
    expect(prompt).toContain('1.\nTopic: Cleanup');
    expect(prompt).toContain('Want me to push?');
    expect(prompt).toContain('2.\nTopic: (none)');
  });
});

describe('judgeThreadsCached', () => {
  it('asks Haiku only about threads that moved on since it last judged them', async () => {
    const { judgeThreadsCached, resetVerdictCacheForTest } = await import('../../src/claude/thread-judge-haiku.js');
    resetVerdictCacheForTest();
    const judge = vi.fn(async (threads: unknown[]) => threads.map(() => 'open' as const));
    const a = { sessionKey: '1:1', stamp: 't1', summary: { topic: 'a' } };
    const b = { sessionKey: '1:2', stamp: 't1', summary: { topic: 'b' } };

    expect(await judgeThreadsCached([a, b], judge)).toEqual({ verdicts: ['open', 'open'], failed: false });
    expect(await judgeThreadsCached([a, { ...b, stamp: 't2' }], judge)).toEqual({ verdicts: ['open', 'open'], failed: false });

    expect(judge).toHaveBeenCalledTimes(2);
    expect(judge).toHaveBeenLastCalledWith([{ topic: 'b' }]);
  });

  it('keeps the verdicts it had when Haiku fails on the rest', async () => {
    const { judgeThreadsCached, resetVerdictCacheForTest } = await import('../../src/claude/thread-judge-haiku.js');
    resetVerdictCacheForTest();
    const a = { sessionKey: '1:1', stamp: 't1', summary: {} };
    await judgeThreadsCached([a], async () => ['done']);

    const result = await judgeThreadsCached([a, { sessionKey: '1:2', stamp: 't1', summary: {} }], async () => undefined);
    expect(result).toEqual({ verdicts: ['done', undefined], failed: true });
  });

  it('tells a question apart, keeps it over a restart, and calls it a loose end elsewhere', async () => {
    const { judgeThreadsCached, keptVerdict, parseVerdicts: parse, resetVerdictCacheForTest } = await import('../../src/claude/thread-judge-haiku.js');
    resetVerdictCacheForTest();
    expect(parse('1: ASKS\n2: DONE', 2)).toEqual(['asks', 'done']);
    const item = { sessionKey: '1:9', stamp: 't1', summary: {} };
    expect(await judgeThreadsCached([item], async () => ['asks'])).toEqual({ verdicts: ['open'], failed: false });
    resetVerdictCacheForTest({ reload: true });
    expect(keptVerdict('1:9', 't1')).toBe('asks');
    expect(keptVerdict('1:9', 't2')).toBeUndefined();
  });
});

describe('quoting what a thread asks', () => {
  it('reads one quote per numbered line, and has none for an item that is not there', () => {
    expect(parseQuotes('Sure:\n1: Want me to push `a: b`?\n3) Your turn.\n9: what?', 4)).toEqual(['Want me to push `a: b`?', '', 'Your turn.', '']);
    expect(buildQuotePrompt(['One?', 'Two?'])).toContain('1. One?\n\n2. Two?');
  });

  it('keeps the quote with the verdict, over a restart, until the thread moves on', async () => {
    const { judgeThreadsCached, keptQuote, quoteKept, resetVerdictCacheForTest } = await import('../../src/claude/thread-judge-haiku.js');
    resetVerdictCacheForTest();
    const a = { sessionKey: '1:1', stamp: 't1', summary: { lastReply: 'Done.\n\nPush it?' } };
    const b = { sessionKey: '1:2', stamp: 't1', summary: { lastReply: 'Hm.' } };
    await judgeThreadsCached([a, b], async () => ['asks', 'asks']);
    expect(await quoteKept([a, b], async () => undefined)).toBe(false);
    expect(keptQuote('1:1', 't1')).toBeUndefined();

    const quote = vi.fn(async () => ['Push it?', '']);
    expect(await quoteKept([a, b], quote)).toBe(true);
    expect(quote).toHaveBeenCalledWith(['Done. Push it?', 'Hm.']);
    resetVerdictCacheForTest({ reload: true });
    // Nothing to quote is an answer too: it isn't asked for again.
    expect([keptQuote('1:1', 't1'), keptQuote('1:2', 't1'), keptQuote('1:1', 't2')]).toEqual(['Push it?', '', undefined]);
    expect(await quoteKept([], quote)).toBe(true);
    expect(quote).toHaveBeenCalledTimes(1);
  });
});
