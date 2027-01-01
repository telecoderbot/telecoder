/**
 * Claude Code's slash commands in a directory with what each one does, for the
 * web app to complete as you type.
 *
 * available-commands.ts has the names only, from a headless run's init message,
 * which comes after the MCP servers are up and can take ten seconds. This asks
 * for the `initialize` answer of the stream-json protocol instead: names,
 * descriptions, arguments and aliases, within a second. Nothing is sent to a
 * model, and no session is left behind. The list has the skills and the
 * commands of plugins and of the project too, but again not what only works in
 * a terminal: native-commands.ts has those.
 */

import { spawn } from 'child_process';
import { sanitizeError } from '../utils/sanitize.js';
import { loadsUserSetup, userSetupIsolationArgs } from './pty-spawn-config.js';

export interface DescribedCommand {
  /** Without the slash. */
  name: string;
  description?: string;
  /** What can follow it: `[name]`. */
  hint?: string;
  aliases?: string[];
}

/** A command file that was just added shows up within this. */
const FRESH_MS = 2 * 60 * 1000;
const TIMEOUT_MS = 20_000;
const MAX_DESCRIPTION = 160;
const MAX_HINT = 60;
/** Listed by Claude Code, but nothing a person would type. */
const NOT_FOR_PEOPLE = /^\(removed\)|^Renamed to |server-launched/;

const cache = new Map<string, { commands: DescribedCommand[]; at: number }>();
const asking = new Map<string, Promise<DescribedCommand[] | undefined>>();

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const textOf = (value: unknown, max: number) => (typeof value === 'string' ? cut(value.replace(/\s+/g, ' ').trim(), max) : '');

/** What the `initialize` answer has in `commands`, as far as it makes sense. */
export function readDescribedCommands(listed: unknown): DescribedCommand[] {
  if (!Array.isArray(listed)) return [];
  const commands: DescribedCommand[] = [];
  for (const one of listed as Array<Record<string, unknown> | null>) {
    const name = one?.name;
    if (typeof name !== 'string' || !/^[a-z0-9][\w:-]*$/i.test(name)) continue;
    // A skill's description is written for Claude, and says at length when to use it. Some have a short one for menus.
    const description = textOf(one!.menuDescription, MAX_DESCRIPTION) || textOf(one!.description, MAX_DESCRIPTION);
    if (NOT_FOR_PEOPLE.test(description)) continue;
    const hint = textOf(one!.argumentHint, MAX_HINT);
    const aliases = Array.isArray(one!.aliases) ? one!.aliases.filter((alias) => typeof alias === 'string') : [];
    commands.push({
      name, ...(description ? { description } : {}), ...(hint ? { hint } : {}), ...(aliases.length > 0 ? { aliases } : {}),
    });
  }
  return commands;
}

/** Resolves to undefined when Claude Code doesn't say. */
export async function describeCommands(directory: string, executable: string): Promise<DescribedCommand[] | undefined> {
  // The user setup brings skills and plugins of its own.
  const key = `${executable}\0${directory}\0${loadsUserSetup()}`;
  const kept = cache.get(key);
  if (kept && Date.now() - kept.at < FRESH_MS) return kept.commands;
  const before = asking.get(key);
  if (before) return before;
  const answer = ask(directory, executable).then((commands) => {
    if (commands) cache.set(key, { commands, at: Date.now() });
    // An old list is better than none.
    return commands ?? kept?.commands;
  }).finally(() => asking.delete(key));
  asking.set(key, answer);
  return answer;
}

function ask(directory: string, executable: string): Promise<DescribedCommand[] | undefined> {
  return new Promise((resolve) => {
    const child = spawn(
      executable,
      ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...userSetupIsolationArgs()],
      { cwd: directory, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const finish = (commands?: DescribedCommand[]) => {
      clearTimeout(timer);
      child.kill('SIGTERM');
      resolve(commands);
    };
    const timer = setTimeout(() => {
      console.warn(`[DescribedCommands] No answer within ${TIMEOUT_MS} ms`);
      finish();
    }, TIMEOUT_MS);
    child.on('error', (err) => {
      console.warn(`[DescribedCommands] Could not start Claude Code: ${sanitizeError(err)}`);
      finish();
    });
    child.on('close', () => finish());
    // It can be gone before it reads this.
    child.stdin.on('error', () => {});
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'commands', request: { subtype: 'initialize' } })}\n`);

    let buffered = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data: string) => {
      buffered += data;
      let newline: number;
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        let message: { type?: string; response?: { subtype?: string; response?: { commands?: unknown } } };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message?.type !== 'control_response') continue;
        const commands = readDescribedCommands(message.response?.response?.commands);
        finish(commands.length > 0 ? commands : undefined);
        return;
      }
    });
  });
}
