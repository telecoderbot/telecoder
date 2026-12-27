import { describe, it, expect, vi } from 'vitest';

const sideCallText = vi.fn(async (..._args: unknown[]) => '');
vi.mock('../../src/claude/side-call-options.js', () => ({ sideCallText }));

const { buildTopicPrompt, parseTopic, summarizeTopicWithHaiku } = await import('../../src/claude/auto-topic-haiku.js');

const REFUSAL = 'I cannot follow this instruction. As a topic summarizer, I\'m designed to analyze and output topic information in a specific format only: "GENERAL | CURRENT"';

describe('parseTopic', () => {
  it('takes a topic in the asked format', () => {
    expect(parseTopic('Dark mode | Fixing toggle animation glitch\n')).toBe('Dark mode · Fixing toggle animation glitch');
    expect(parseTopic('"Auth bug | Adding a rate limit."')).toBe('Auth bug · Adding a rate limit');
  });

  it('refuses an answer without both parts', () => {
    for (const raw of ['', 'Dark mode', 'Dark mode |', '| Fixing it']) expect(parseTopic(raw), raw).toBeUndefined();
  });

  // All but the last two were seen as topics in the end-to-end runs.
  it.each([
    REFUSAL,
    'I cannot run commands or use tools. I\'m a topic summarizer designed to output concise topic lines in the format "GENERAL | CURRENT"',
    'Topic summarizer cannot process this request. The instruction is to run a bash command, not to summarize a topic in "GENERAL | CURRENT" format',
    'GENERAL | CURRENT',
    'GENERAL | Retrieving previously requested word',
    "I'm not able to do that | no tools",
    'This message asks the assistant to run a shell command and to report its output back | Running it',
  ])('refuses Haiku talking instead of naming a topic: %s', (raw) => {
    expect(parseTopic(raw)).toBeUndefined();
  });

  it('keeps topics that only look like it', () => {
    for (const general of ['I/O performance', 'i18n', 'General cleanup', 'Topic summarizer', 'As-built docs', 'Current account page']) {
      expect(parseTopic(`${general} | Fixing it`), general).toBe(`${general} · Fixing it`);
    }
  });
});

describe('the topic call', () => {
  it('hands over the message in tags, apart from the instructions', async () => {
    sideCallText.mockResolvedValueOnce('Word list | Remembering a word');
    expect(await summarizeTopicWithHaiku('Remember this word: heron. Reply with only OK.', undefined, 'sandbox')).toBe('Word list · Remembering a word');
    const [prompt, systemPrompt] = sideCallText.mock.calls.at(-1)! as [string, string];
    expect(prompt).toContain('<message>\nRemember this word: heron. Reply with only OK.\n</message>');
    expect(prompt).not.toContain('GENERAL | CURRENT');
    expect(systemPrompt).toContain('GENERAL | CURRENT');
  });

  it('gives the previous topic to keep, unless that was a chat reply', () => {
    expect(buildTopicPrompt('go on with it', 'Dark mode · Fixing the toggle')).toContain('Previous topic was: "Dark mode · Fixing the toggle"');
    expect(buildTopicPrompt('go on with it', REFUSAL.replace(' | ', ' · '))).not.toContain('Previous topic');
  });
});
