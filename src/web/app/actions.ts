/**
 * Everything the app can do, by name.
 *
 * A key, a click and the command palette all go through run(), so whatever
 * the app can do can get a shortcut. The names are what the user's shortcuts
 * file uses: renaming one breaks files that mention it.
 */

export const ACTIONS = {
  next_project: { title: 'Next project', keys: ['ctrl+tab', 'alt+pagedown'] },
  previous_project: { title: 'Previous project', keys: ['ctrl+shift+tab', 'alt+pageup'] },
  next_thread: { title: 'Next thread in the list', keys: ['ctrl+alt+tab', 'alt+down'] },
  previous_thread: { title: 'Previous thread in the list', keys: ['ctrl+alt+shift+tab', 'alt+up'] },
  new_thread: { title: 'New thread in this project', keys: ['ctrl+alt+n', 'ctrl+n'] },
  leave_new_thread: { title: 'Close the new thread, and keep what you typed as a draft', keys: ['escape'] },
  next_waiting: { title: 'Next thread that wants something from you, in any project', keys: ['alt+w'] },
  put_off: { title: 'Put off what this thread asks you, or bring it back', keys: ['alt+l'] },
  last_thread: { title: 'Back to the thread before this one', keys: ['alt+q'] },
  project_1: { title: 'Go to project 1', keys: ['ctrl+1'] },
  project_2: { title: 'Go to project 2', keys: ['ctrl+2'] },
  project_3: { title: 'Go to project 3', keys: ['ctrl+3'] },
  project_4: { title: 'Go to project 4', keys: ['ctrl+4'] },
  project_5: { title: 'Go to project 5', keys: ['ctrl+5'] },
  project_6: { title: 'Go to project 6', keys: ['ctrl+6'] },
  project_7: { title: 'Go to project 7', keys: ['ctrl+7'] },
  project_8: { title: 'Go to project 8', keys: ['ctrl+8'] },
  project_9: { title: 'Go to project 9', keys: ['ctrl+9'] },
  thread_1: { title: 'Open thread 1 in the list', keys: ['alt+1'] },
  thread_2: { title: 'Open thread 2 in the list', keys: ['alt+2'] },
  thread_3: { title: 'Open thread 3 in the list', keys: ['alt+3'] },
  thread_4: { title: 'Open thread 4 in the list', keys: ['alt+4'] },
  thread_5: { title: 'Open thread 5 in the list', keys: ['alt+5'] },
  thread_6: { title: 'Open thread 6 in the list', keys: ['alt+6'] },
  thread_7: { title: 'Open thread 7 in the list', keys: ['alt+7'] },
  thread_8: { title: 'Open thread 8 in the list', keys: ['alt+8'] },
  thread_9: { title: 'Open thread 9 in the list', keys: ['alt+9'] },
  send_message: { title: 'Send the message', keys: ['enter', 'ctrl+enter'] },
  new_line: { title: 'New line in the message', keys: ['shift+enter'] },
  use_suggestion: { title: 'Take the suggested prompt, to send or change', keys: ['tab', 'right'] },
  answer_1: { title: 'Press button 1 of the question', keys: ['ctrl+alt+1'] },
  answer_2: { title: 'Press button 2 of the question', keys: ['ctrl+alt+2'] },
  answer_3: { title: 'Press button 3 of the question', keys: ['ctrl+alt+3'] },
  answer_4: { title: 'Press button 4 of the question', keys: ['ctrl+alt+4'] },
  answer_5: { title: 'Press button 5 of the question', keys: ['ctrl+alt+5'] },
  answer_6: { title: 'Press button 6 of the question', keys: ['ctrl+alt+6'] },
  answer_7: { title: 'Press button 7 of the question', keys: ['ctrl+alt+7'] },
  answer_8: { title: 'Press button 8 of the question', keys: ['ctrl+alt+8'] },
  answer_9: { title: 'Press button 9 of the question', keys: ['ctrl+alt+9'] },
  search: { title: 'Search threads', keys: ['ctrl+k'] },
  command_palette: { title: 'Command palette', keys: ['ctrl+shift+p', 'f1'] },
  show_shortcuts: { title: 'Keyboard shortcuts', keys: ['ctrl+/', 'shift+f1'] },
  scroll_down: { title: 'Scroll down', keys: ['down'] },
  scroll_up: { title: 'Scroll up', keys: ['up'] },
  page_down: { title: 'Page down', keys: ['pagedown'] },
  page_up: { title: 'Page up', keys: ['pageup'] },
  scroll_top: { title: 'Go to the start of the thread', keys: ['alt+shift+p', 'alt+home', 'home', 'ctrl+home'] },
  scroll_bottom: { title: 'Go to the end of the thread', keys: ['alt+shift+n', 'alt+end', 'end', 'ctrl+end'] },
  next_prompt: { title: 'Next prompt of yours', keys: ['alt+n'] },
  previous_prompt: { title: 'Previous prompt of yours', keys: ['alt+p'] },
  toggle_tools: { title: 'Show or hide what the tool calls were', keys: ['alt+t'] },
  toggle_deleted: { title: 'Show or hide deleted threads', keys: ['alt+d'] },
  restore_thread: { title: 'Restore this deleted thread', keys: ['alt+r'] },
  toggle_sidebar: { title: 'Show or hide the projects and threads', keys: ['ctrl+b'] },
  devices: { title: 'Devices that are signed in, and signing out', keys: ['ctrl+alt+d'] },
  open_in_telegram: { title: 'Open this thread in Telegram, and put it there if it isn\'t', keys: ['alt+o'] },
} as const satisfies Record<string, { title: string; keys: readonly string[] }>;

export type ActionName = keyof typeof ACTIONS;

export const ACTION_NAMES = Object.keys(ACTIONS) as ActionName[];

export const DEFAULT_KEYS: Record<string, readonly string[]> =
  Object.fromEntries(ACTION_NAMES.map((name) => [name, ACTIONS[name].keys]));

const handlers = new Map<ActionName, () => void>();

export function on(name: ActionName, handler: () => void): void {
  handlers.set(name, handler);
}

export function run(name: ActionName): void {
  handlers.get(name)?.();
}
