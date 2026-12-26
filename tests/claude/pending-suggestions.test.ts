import { describe, it, expect } from 'vitest';
import { dropSuggestion, getSuggestion, storeSuggestion } from '../../src/claude/pending-suggestions.js';

describe('pending suggestions', () => {
  it('round-trips the text and session it was stored for', () => {
    const id = storeSuggestion('chat:1', 'run the tests');
    expect(getSuggestion(id)).toEqual({
      text: 'run the tests',
      sessionKey: 'chat:1',
      presentation: 'button',
    });
  });

  it('remembers that a suggestion was offered on a card', () => {
    const id = storeSuggestion('chat:1', 'a prompt too wide for a button', 'card');
    expect(getSuggestion(id)?.presentation).toBe('card');
  });

  it('is gone once it was sent, so a stale button cannot replay a prompt', () => {
    const id = storeSuggestion('chat:1', 'run the tests');
    dropSuggestion(id);
    expect(getSuggestion(id)).toBeUndefined();
  });

  it('has nothing for an id it never issued', () => {
    expect(getSuggestion('nope')).toBeUndefined();
  });
});
