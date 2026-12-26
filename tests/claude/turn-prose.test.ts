import { describe, it, expect } from 'vitest';
import { memoryJournal } from '../../src/claude/journal.js';
import {
  recordDeliveredProse,
  deliveredProse,
  stripDeliveredPrefix,
  splitDelivered,
} from '../../src/claude/turn-prose.js';

describe('stripDeliveredPrefix', () => {
  it('returns the text unchanged when nothing has been delivered', () => {
    expect(stripDeliveredPrefix('Here is the answer.', undefined)).toBe('Here is the answer.');
    expect(stripDeliveredPrefix('Here is the answer.', '')).toBe('Here is the answer.');
  });

  it('drops the delivered prefix along with the record separator', () => {
    const delivered = 'I compared both options.';
    const full = 'I compared both options.\n\nGoing with the second one, here is why.';
    expect(stripDeliveredPrefix(full, delivered)).toBe('Going with the second one, here is why.');
  });

  it('returns empty when the whole turn was already delivered', () => {
    expect(stripDeliveredPrefix('All of it.', 'All of it.')).toBe('');
  });

  it('handles a second flush later in the same turn', () => {
    // First ask flushed "A", second flushed "A\n\nB"; end-of-turn adds C.
    const full = 'A\n\nB\n\nC';
    expect(stripDeliveredPrefix(full, 'A\n\nB')).toBe('C');
  });

  it('keeps everything when the turn text does not start with what we sent', () => {
    // Screen-scrape fallback, a compaction rewriting the log, a swapped
    // session: better to repeat a paragraph than to eat the reply.
    expect(stripDeliveredPrefix('A totally different reply.', 'I compared both options.'))
      .toBe('A totally different reply.');
  });

  it('preserves prose that merely shares a prefix with no record boundary', () => {
    // Cutting at a non-boundary match would behead the reply mid-sentence.
    expect(stripDeliveredPrefix('Rebase now, please', 'Rebase')).toBe('Rebase now, please');
    expect(stripDeliveredPrefix('Rebase\nnow', 'Rebase')).toBe('Rebase\nnow');
  });

  it('leaves empty turn text alone', () => {
    expect(stripDeliveredPrefix('', 'delivered')).toBe('');
  });
});

describe('splitDelivered', () => {
  it('names what was taken off the front as sent earlier', () => {
    expect(splitDelivered('Why I ask.\n\nGoing with blue.', 'Why I ask.'))
      .toEqual({ text: 'Going with blue.', sentEarlier: 'Why I ask.' });
  });

  it('names all of it when the turn wrote nothing after', () => {
    expect(splitDelivered('Here is my plan.', 'Here is my plan.')).toEqual({ text: '', sentEarlier: 'Here is my plan.' });
  });

  it('names nothing when nothing was sent earlier', () => {
    expect(splitDelivered('The answer.', undefined)).toEqual({ text: 'The answer.' });
  });

  it('names nothing when the reply was left whole', () => {
    // Read off the screen, or a log rewritten since: the whole reply goes out.
    expect(splitDelivered('Something else entirely.', 'Why I ask.')).toEqual({ text: 'Something else entirely.' });
    expect(splitDelivered('', 'Why I ask.')).toEqual({ text: '' });
  });
});

describe('the prose a turn has delivered', () => {
  it('starts empty, and is the full run of what was sent last', () => {
    const journal = memoryJournal();
    expect(deliveredProse(journal)).toBeUndefined();
    recordDeliveredProse(journal, 'first chunk');
    expect(deliveredProse(journal)).toBe('first chunk');
    recordDeliveredProse(journal, 'first chunk\n\nsecond chunk');
    expect(deliveredProse(journal)).toBe('first chunk\n\nsecond chunk');
  });

  it("is each turn's own", () => {
    recordDeliveredProse(memoryJournal(), 'one');
    expect(deliveredProse(memoryJournal())).toBeUndefined();
  });

  it('ignores an empty record so a blank flush cannot mask real prose', () => {
    const journal = memoryJournal();
    recordDeliveredProse(journal, 'one');
    recordDeliveredProse(journal, '');
    expect(deliveredProse(journal)).toBe('one');
  });
});
