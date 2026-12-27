/**
 * The web app's keyboard shortcuts, as set by the user:
 * `~/.telecoder/web-shortcuts.json`, in the format Telegram Desktop uses for
 * its shortcuts-custom.json. What it doesn't mention keeps its default. The
 * app itself says which commands and keys it doesn't know.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { stripJsonComments } from '../utils/instance-config.js';
import type { ShortcutsMessage } from './protocol.js';

export const SHORTCUTS_FILE_NAME = 'web-shortcuts.json';

const schema = z.array(z.object({ command: z.string().nullable(), keys: z.string() }));

const STARTER = `// Keyboard shortcuts of the TeleCoder web app. Changes work as soon as you save.
// Press Ctrl+/ in the app for the commands, their keys, and what a key is called.
//
// These go on top of the defaults. A command can have several keys, and null
// takes a key away from whatever has it by default:
//
//   { "command": "next_waiting", "keys": "ctrl+alt+w" },
//   { "command": null, "keys": "ctrl+b" }
[
]
`;

/** Write the file with an explanation in it, unless there is one. */
export function writeStarterShortcuts(dir: string): void {
  try {
    fs.writeFileSync(path.join(dir, SHORTCUTS_FILE_NAME), STARTER, { flag: 'wx', mode: 0o600 });
  } catch { /* there already, or no place to write: the defaults do */ }
}

export function readShortcuts(dir: string): ShortcutsMessage {
  const file = path.join(dir, SHORTCUTS_FILE_NAME);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch {
    return { file, shortcuts: [] };
  }
  try {
    const parsed = schema.safeParse(JSON.parse(stripJsonComments(text)));
    if (parsed.success) return { file, shortcuts: parsed.data };
    return { file, shortcuts: [], error: 'It should be a list of { "command": "…", "keys": "…" }.' };
  } catch (err) {
    return { file, shortcuts: [], error: err instanceof Error ? err.message : String(err) };
  }
}
