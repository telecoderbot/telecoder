/**
 * The slash commands that work in a thread, for the web app (`telecoder web`) to
 * complete as you type: the bot's own and Claude Code's.
 */

import { getBotCommandNames } from '../claude/command-parser.js';
import { describeCommands, type DescribedCommand } from '../claude/described-commands.js';
import { TERMINAL_COMMANDS } from '../claude/native-commands.js';
import type { CommandList } from '../claude/pty-watch.js';
import { resolveClaudeBin } from '../utils/resolve-claude-bin.js';
import { BOT_COMMAND_ALIASES, getCommandCatalog, type CommandMenuEntry } from './command-catalog.js';
import { projectFor } from './handlers/session-guard.js';

/** You are typing: the bot's own are better now than all of them later. */
const WAIT_MS = 8000;

/** The bot's first, as in its menu. Where both have a command, the bot's is the one that runs. */
export function mergeCommands(
  menu: readonly CommandMenuEntry[],
  claude: readonly DescribedCommand[],
  taken: ReadonlySet<string>,
): DescribedCommand[] {
  const ours = menu.map(({ command, description }): DescribedCommand => {
    const aliases = BOT_COMMAND_ALIASES[command];
    // The menu in Telegram has an emoji in front of each.
    return { name: command, description: description.replace(/^[^\p{L}\p{N}]+/u, ''), ...(aliases ? { aliases: [...aliases] } : {}) };
  });
  const had = new Set([...taken, ...ours.flatMap(({ name, aliases = [] }) => [name, ...aliases])]);
  const theirs: DescribedCommand[] = [];
  for (const { aliases = [], ...command } of claude) {
    if (had.has(command.name)) continue;
    had.add(command.name);
    const free = aliases.filter((alias) => !had.has(alias));
    free.forEach((alias) => had.add(alias));
    theirs.push({ ...command, ...(free.length > 0 ? { aliases: free } : {}) });
  }
  return [...ours, ...theirs.sort((a, b) => a.name.localeCompare(b.name))];
}

export async function commandsForWeb(sessionKey: string): Promise<CommandList> {
  const directory = projectFor(sessionKey);
  let timer: NodeJS.Timeout | undefined;
  const claude = directory === undefined ? undefined : await Promise.race([
    describeCommands(directory, resolveClaudeBin()),
    new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), WAIT_MS); }),
  ]);
  clearTimeout(timer);
  return {
    commands: mergeCommands(getCommandCatalog(), [...claude ?? [], ...TERMINAL_COMMANDS], getBotCommandNames()),
    ...(claude ? {} : { partial: true as const }),
  };
}
