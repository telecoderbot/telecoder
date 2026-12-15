import { describe, it, expect, vi } from 'vitest';

const calls: Array<{ prompt: string; options: Record<string, unknown> }> = [];
let messages: unknown[] = [];

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (args: { prompt: string; options: Record<string, unknown> }) => {
    calls.push(args);
    return (async function* () { yield* messages; })();
  },
}));

const { sideCallOptions, sideCallText } = await import('../../src/claude/side-call-options.js');

const assistant = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });

describe('Haiku side calls', () => {
  it('get no tools at all, not just none that run unasked', () => {
    expect(sideCallOptions('x', new AbortController()).tools).toEqual([]);
  });

  it("answer with the final turn's text, not the chat on the way to it", async () => {
    // What named a thread "I'll search for … values.g2i story": two turns' text run together.
    messages = [
      assistant("I'll search for information about G2i's job descriptions and how they talk about the role and values."),
      assistant('g2i story | Researching company values'),
      { type: 'result', subtype: 'success', result: 'g2i story | Researching company values' },
    ];
    expect(await sideCallText('prompt', 'system', new AbortController())).toBe('g2i story | Researching company values');
    expect(calls.at(-1)?.prompt).toBe('prompt');
  });

  it('answer nothing when the call ends in an error or without a result', async () => {
    messages = [assistant('half an answer'), { type: 'result', subtype: 'error_max_turns', errors: [] }];
    expect(await sideCallText('p', 's', new AbortController())).toBe('');
    messages = [assistant('half an answer')];
    expect(await sideCallText('p', 's', new AbortController())).toBe('');
  });
});
