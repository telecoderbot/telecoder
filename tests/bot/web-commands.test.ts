/** The slash commands the web app completes. */

import { expect, it } from 'vitest';
import { useWholeBot } from '../helpers/whole-bot.js';

useWholeBot();

it('puts the bot\'s commands first, and leaves out the ones of Claude Code they stand in front of', async () => {
  const { mergeCommands } = await import('../../src/bot/web-commands.js');
  expect(mergeCommands(
    [{ command: 'clear', description: '🆕 Start anew' }, { command: 'cancel', description: '⏹️ Stop' }],
    [
      { name: 'clear', description: 'Claude\'s own', aliases: ['reset'] }, { name: 'verify', aliases: ['cost', 'check'] },
      { name: 'cost' }, { name: 'init', description: 'Start', hint: '[x]' }, { name: 'init', description: 'Twice' },
    ],
    new Set(['clear', 'cancel', 'cost']),
  )).toEqual([
    { name: 'clear', description: 'Start anew', aliases: ['reset', 'new'] }, { name: 'cancel', description: 'Stop' },
    { name: 'init', description: 'Start', hint: '[x]' }, { name: 'verify', aliases: ['check'] },
  ]);
});

it('offers every command the bot has', async () => {
  const { mergeCommands } = await import('../../src/bot/web-commands.js');
  const { getBotCommandNames, getForwardedCommandNames } = await import('../../src/claude/command-parser.js');
  const { TERMINAL_COMMANDS } = await import('../../src/claude/native-commands.js');
  const { getCommandCatalog } = await import('../../src/bot/command-catalog.js');
  const offered = mergeCommands(getCommandCatalog(), TERMINAL_COMMANDS, getBotCommandNames());
  const names = offered.flatMap(({ name, aliases = [] }) => [name, ...aliases]);
  expect([...getBotCommandNames(), ...getForwardedCommandNames()].filter((name) => !names.includes(name))).toEqual([]);
  expect(new Set(names).size).toBe(names.length);
  expect(offered.every(({ description }) => /^[\p{L}\p{N}]/u.test(description!))).toBe(true);
});
