/**
 * Options for a one-shot Haiku side-call: the topic summarizer, the charter
 * judge.
 *
 * `settingSources: []` keeps out plugins, MCP and hooks, but not the rest of
 * what a `claude` process picks up from where it runs. Started in the bot's
 * own folder, Haiku also read the default system prompt with that folder's
 * git status, and the auto-memory kept for it. That's TeleCoder's, whatever
 * project the message was about: a thread about launching SJS got named
 * "TeleCoder launch" after the launch plan in TeleCoder's memory.
 *
 * So the call runs in an empty folder, with its own system prompt in place of
 * the default one and auto-memory off. All it knows is what it's handed.
 *
 * And it has no tools. `allowedTools` only says which tools run without
 * asking; it takes none away. With the full set, Haiku sometimes set about
 * the task in the message instead of summarizing it: "I'll search for
 * information about G2i's job descriptions…", a web search that was refused,
 * then the topic. Both texts were joined into one line, and a thread was
 * named after the first one.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { query, type Options, type SettingSource } from '@anthropic-ai/claude-agent-sdk';
import { resolveClaudeBin } from '../utils/resolve-claude-bin.js';

export const HAIKU_MODEL = 'claude-haiku-4-5-20251001';

const EMPTY_CWD = path.join(os.tmpdir(), 'telecoder-side-call');

export function sideCallOptions(systemPrompt: string, abortController: AbortController, overrides: Partial<Options> = {}): Options {
  fs.mkdirSync(EMPTY_CWD, { recursive: true });
  return {
    model: HAIKU_MODEL,
    systemPrompt,
    cwd: EMPTY_CWD,
    env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } as Record<string, string>,
    settingSources: [] as SettingSource[],
    tools: [],
    // A throwaway one-shot: saving it would leave a session file per message.
    persistSession: false,
    abortController,
    includePartialMessages: false,
    // The chats' own claude, not the copy bundled with the agent SDK.
    pathToClaudeCodeExecutable: resolveClaudeBin(),
    ...overrides,
  };
}

/**
 * Run a side call and return Haiku's answer: the text of its final turn, as
 * the result message gives it. Text from any earlier turn is chat on the way
 * to the answer, not part of it. Empty when the call ends without one.
 */
export async function sideCallText(
  prompt: string,
  systemPrompt: string,
  abortController: AbortController,
  overrides?: Partial<Options>,
): Promise<string> {
  const response = query({ prompt, options: sideCallOptions(systemPrompt, abortController, overrides) });
  for await (const message of response) {
    if (message.type === 'result') return message.subtype === 'success' ? message.result : '';
  }
  return '';
}
