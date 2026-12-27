/**
 * What the user answered to a question of Claude's, from what the tool that asked
 * it gave back: telecoder_ask_user (claude/mcp-bridge.ts, and formatFormAnswers in
 * claude/ask-user-form.ts for several at once), or Claude Code's AskUserQuestion.
 */

export interface Asked {
  input: unknown;
}

export interface Answer {
  question: string;
  answer: string;
}

const ONE = /^User (?:selected|answered in their own words): ([\s\S]+)$/;
const SEVERAL = /^User answered:\n([\s\S]+)$/;
const ARROW = ' → ';

export const isQuestionTool = (name: unknown) => typeof name === 'string' && /(?:^|__)(?:telecoder_ask_user|AskUserQuestion)$/.test(name);

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block: { text?: unknown }) => (typeof block?.text === 'string' ? block.text : '')).join('');
}

/** None when nobody answered: the question was cancelled, or it timed out. */
export function answersIn({ input }: Asked, content: unknown, result: unknown): Answer[] {
  const given = (result as { answers?: unknown } | undefined)?.answers;
  if (given && typeof given === 'object') {
    return Object.entries(given).map(([question, answer]) => ({ question, answer: Array.isArray(answer) ? answer.join(', ') : String(answer) }));
  }
  const text = textOf(content);
  const one = ONE.exec(text)?.[1];
  if (one) return [{ question: String((input as { question?: unknown } | undefined)?.question ?? 'Question'), answer: one }];
  const several = SEVERAL.exec(text)?.[1];
  if (!several) return [];
  return several.split(/\n(?=\d+\. )/).flatMap((line) => {
    const said = line.replace(/^\d+\. /, '');
    const at = said.indexOf(ARROW);
    if (at === -1) return [];
    return [{ question: said.slice(0, at), answer: said.slice(at + ARROW.length).replace(/^in their own words: /, '').replace(/\n {3}/g, '\n') }];
  });
}
