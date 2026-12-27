/**
 * Which key press is which shortcut.
 *
 * A shortcut is written the way Telegram Desktop writes it: `ctrl+alt+tab`,
 * `alt+down`, `?`. Letters and symbols go by what the key types, so they are
 * where the keyboard layout puts them.
 */

import type { Shortcut } from '../protocol.js';

/** What of a keyboard event matters here. */
export interface KeyPress {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}

const MODIFIERS = ['ctrl', 'alt', 'shift', 'meta'] as const;
type Modifier = (typeof MODIFIERS)[number];

const MODIFIER_NAMES: Record<string, Modifier> = {
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', shift: 'shift', meta: 'meta', super: 'meta', cmd: 'meta', win: 'meta',
};
const KEY_NAMES: Record<string, string> = {
  ' ': 'space', arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right', esc: 'escape',
  return: 'enter', pgup: 'pageup', pgdown: 'pagedown', pgdn: 'pagedown', del: 'delete', ins: 'insert', plus: '+',
};
const NAMED = new Set([
  'space', 'up', 'down', 'left', 'right', 'escape', 'enter', 'pageup', 'pagedown', 'delete', 'insert', 'tab', 'home', 'end', 'backspace',
]);

const isSymbol = (key: string) => [...key].length === 1 && !/^[\p{L}\p{N}]$/u.test(key);
const isKey = (key: string) => [...key].length === 1 || NAMED.has(key) || /^f([1-9]|1\d|2[0-4])$/.test(key);

function build(mods: Set<Modifier>, key: string): string {
  // A symbol already says whether shift was down: `?`, not `shift+?`.
  return [...MODIFIERS.filter((mod) => mods.has(mod) && !(mod === 'shift' && isSymbol(key))), key].join('+');
}

/** A shortcut in the one form they are compared in, or undefined for one that isn't a key. */
export function normalizeKeys(keys: string): string | undefined {
  const text = keys.trim().toLowerCase();
  // `ctrl++` ends in the key itself.
  const parts = text.endsWith('+') && text !== '+' ? [...text.slice(0, -1).split('+').filter(Boolean), '+'] : text === '+' ? ['+'] : text.split('+');
  const last = parts.pop()?.trim() ?? '';
  const key = KEY_NAMES[last] ?? last;
  const mods = new Set<Modifier>();
  for (const part of parts) {
    const mod = MODIFIER_NAMES[part.trim()];
    if (!mod) return undefined;
    mods.add(mod);
  }
  return isKey(key) ? build(mods, key) : undefined;
}

/** What a key press can be written as, the likeliest first. None for a modifier by itself. */
export function namesOf(press: KeyPress): string[] {
  if (['Control', 'Alt', 'Shift', 'Meta', 'AltGraph', 'Dead', 'Unidentified'].includes(press.key) && !press.code) return [];
  if (['Control', 'Alt', 'Shift', 'Meta', 'AltGraph'].includes(press.key)) return [];
  const mods = new Set<Modifier>();
  if (press.ctrlKey) mods.add('ctrl');
  if (press.altKey) mods.add('alt');
  if (press.shiftKey) mods.add('shift');
  if (press.metaKey) mods.add('meta');
  const lower = press.key.toLowerCase();
  const key = KEY_NAMES[lower] ?? lower;
  const names = isKey(key) ? [build(mods, key)] : [];
  // With a modifier a key may type something else (alt on a Mac, shift on a
  // digit) or nothing Latin at all. Then it goes by its place as well.
  if ((press.ctrlKey || press.altKey || press.metaKey) && !/^[a-z0-9]$/.test(key)) {
    const place = /^(?:Key([A-Z])|Digit(\d))$/.exec(press.code ?? '');
    if (place) names.push(build(mods, (place[1] ?? place[2]!).toLowerCase()));
  }
  return names;
}

/** Whether a press is somebody typing, which a shortcut must not take from a text field. */
export function isTyping(press: KeyPress, altGraph = false): boolean {
  const printable = [...press.key].length === 1;
  if (altGraph) return printable;
  if (press.ctrlKey || press.altKey || press.metaKey) return false;
  return !/^(F\d+|Escape)$/.test(press.key);
}

/**
 * Whether a press in the message box is for the box itself. PgUp and PgDn go to
 * the thread, and so do the keys that move the cursor while there is no text to
 * move it in.
 */
export function isForBox(press: KeyPress, empty: boolean, altGraph = false): boolean {
  if (press.shiftKey && /^(Arrow|Home$|End$)/.test(press.key) && !press.ctrlKey && !press.altKey) return !empty;
  if (/^(PageUp|PageDown|Enter)$/.test(press.key)) return false;
  if (empty && /^(ArrowUp|ArrowDown|Home|End)$/.test(press.key)) return false;
  // Where the box and the thread both have a use for a key, a box with text in it goes first.
  if (!empty && press.ctrlKey && !press.altKey && /^(Home|End|Arrow\w+|Backspace|Delete)$/.test(press.key)) return true;
  return isTyping(press, altGraph);
}

export interface Bindings {
  /** The command of each shortcut. */
  commands: Map<string, string>;
  /** What in the user's file means nothing. */
  problems: string[];
}

/** The defaults with the user's own on top. A null command takes a key away. */
export function bind(defaults: Record<string, readonly string[]>, own: Shortcut[]): Bindings {
  const commands = new Map<string, string>();
  const problems: string[] = [];
  for (const [command, list] of Object.entries(defaults)) {
    for (const keys of list) commands.set(normalizeKeys(keys) ?? keys, command);
  }
  for (const { command, keys } of own) {
    const normal = normalizeKeys(keys);
    if (!normal) problems.push(`"${keys}" isn't a key`);
    else if (command === null) commands.delete(normal);
    else if (!Object.hasOwn(defaults, command)) problems.push(`"${command}" isn't a command`);
    else commands.set(normal, command);
  }
  return { commands, problems };
}

const SHOWN: Record<string, string> = {
  ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', meta: 'Super', up: '↑', down: '↓', left: '←', right: '→', pageup: 'PgUp', pagedown: 'PgDn', escape: 'Esc',
};

/** `ctrl+alt+tab` as a person would write it. */
export function showKeys(keys: string): string {
  const parts = keys.endsWith('++') ? [...keys.slice(0, -2).split('+'), '+'] : keys === '+' ? ['+'] : keys.split('+');
  return parts.map((part) => SHOWN[part] ?? (part.length === 1 ? part.toUpperCase() : part[0]!.toUpperCase() + part.slice(1))).join(' ');
}
