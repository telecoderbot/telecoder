/** What opens over the page: the command palette and the keyboard shortcuts. */

import type { ShortcutsMessage } from '../protocol.js';
import { ACTIONS, ACTION_NAMES, run, type ActionName } from './actions.js';
import { byId, el } from './dom.js';
import { namesOf, showKeys, type Bindings } from './keys.js';

export class Overlay {
  private readonly host = byId('overlay');
  /** Gets each key press while it is open. True when it dealt with it. */
  private onKey: ((event: KeyboardEvent) => boolean) | undefined;

  /** There is nothing behind it to go back to. */
  private stays = false;

  constructor(private readonly closed: () => void) {
    this.host.addEventListener('mousedown', (event) => {
      if (event.target === this.host) this.close();
    });
  }

  get isOpen(): boolean {
    return !this.host.hidden;
  }

  close(): void {
    if (!this.isOpen || this.stays) return;
    this.host.hidden = true;
    this.host.replaceChildren();
    this.onKey = undefined;
    this.closed();
  }

  key(event: KeyboardEvent): boolean {
    if (event.key === 'Escape' && !this.stays) {
      this.close();
      return true;
    }
    return this.onKey?.(event) ?? false;
  }

  /** Show something of its own making. With `stays` it can't be closed. */
  panel(content: HTMLElement, { stays = false } = {}): void {
    if (this.stays) return;
    this.stays = stays;
    this.host.classList.toggle('whole', stays);
    this.onKey = undefined;
    this.open(content);
    content.tabIndex = -1;
    // Off the message box in any case, or typing goes there unseen.
    (content.querySelector<HTMLElement>('input:not([hidden]), .main') ?? content).focus();
  }

  private open(content: HTMLElement): void {
    this.host.replaceChildren(content);
    this.host.hidden = false;
  }

  private keysOf(name: ActionName, bindings: Bindings): HTMLElement {
    const keys = [...bindings.commands].filter(([, command]) => command === name).map(([key]) => el('kbd', '', showKeys(key)));
    return el('span', 'keys', ...keys);
  }

  palette(bindings: Bindings): void {
    const input = el('input') as HTMLInputElement;
    input.placeholder = 'Type a command';
    input.setAttribute('aria-label', 'Command');
    const list = el('div', 'commands');
    let found: ActionName[] = [];
    let cursor = 0;
    const choose = (name: ActionName | undefined) => {
      this.close();
      if (name) run(name);
    };
    const render = () => {
      const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
      found = ACTION_NAMES.filter((name) => {
        const text = `${ACTIONS[name].title} ${name}`.toLowerCase();
        return name !== 'command_palette' && words.every((word) => text.includes(word));
      });
      cursor = Math.max(0, Math.min(cursor, found.length - 1));
      list.replaceChildren(...found.map((name, i) => {
        const row = el('div', i === cursor ? 'command cursor' : 'command', el('span', '', ACTIONS[name].title), this.keysOf(name, bindings));
        row.addEventListener('mousedown', (event) => {
          event.preventDefault();
          choose(name);
        });
        return row;
      }));
      list.querySelector('.cursor')?.scrollIntoView({ block: 'nearest' });
    };
    input.addEventListener('input', () => {
      cursor = 0;
      render();
    });
    this.onKey = (event) => {
      if (event.key === 'Enter') choose(found[cursor]);
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        cursor = (cursor + (event.key === 'ArrowDown' ? 1 : -1) + found.length) % Math.max(1, found.length);
        render();
      } else return false;
      return true;
    };
    this.open(el('div', 'panel palette', input, list));
    render();
    input.focus();
  }

  shortcuts(bindings: Bindings, message: ShortcutsMessage | undefined): void {
    const pressed = el('span', 'pressed', 'Press any key to see what it is called');
    // Shows every key that reaches the page, which is also how to find out which ones the browser keeps.
    this.onKey = (event) => {
      const names = namesOf(event);
      if (names.length === 0) return true;
      const command = names.map((name) => bindings.commands.get(name)).find(Boolean) as ActionName | undefined;
      pressed.replaceChildren(el('kbd', '', showKeys(names[0]!)), ` is "${names[0]}", `, command ? ACTIONS[command].title : 'not used');
      return true;
    };
    const problems = [message?.error, ...bindings.problems].filter((problem) => problem !== undefined);
    this.open(el('div', 'panel shortcuts',
      el('h2', '', 'Keyboard shortcuts'),
      el('p', 'try', pressed),
      ...problems.map((problem) => el('p', 'problem', problem)),
      el('div', 'commands', ...ACTION_NAMES.map((name) =>
        el('div', 'command', el('span', '', ACTIONS[name].title), el('code', '', name), this.keysOf(name, bindings)))),
      el('p', 'file', 'Change them on the server, in ', el('code', '', message?.file ?? 'web-shortcuts.json'), '. Esc closes this.'),
    ));
  }
}
