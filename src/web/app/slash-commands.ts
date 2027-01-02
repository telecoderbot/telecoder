/**
 * The slash commands that fit what you type, in a list above the message box.
 *
 * Enter and Tab fill in the one that is marked, and the next Enter sends it. That
 * isn't how Claude Code and Telegram have it, where Enter sends right away. With
 * the whole name typed there is nothing to fill in, and Enter sends. One is marked
 * when its name starts with what you typed, or when you went to it with the keys, so a
 * command that isn't in the list goes as you typed it.
 */

import type { CommandInfo, CommandsAnswer } from '../protocol.js';
import { el } from './dom.js';
import { namesOf } from './keys.js';

/** From how many letters on the descriptions are searched too. */
const SEARCH_FROM = 3;

/** The keys that go through the list, and which way. While it's open they come before the shortcuts. */
const STEPS: Record<string, 1 | -1> = { down: 1, 'ctrl+n': 1, up: -1, 'ctrl+p': -1 };

export interface Typed {
  /** What is there of the name before the cursor, without the slash. */
  name: string;
  /** Where the name ends, past the cursor if that is in the middle of it. */
  end: number;
}

/** The command that is being typed. It is one only at the very start, and a path isn't. */
export function typedCommand(text: string, cursor: number): Typed | undefined {
  const whole = /^\/[\w:-]*(?=\s|$)/.exec(text)?.[0];
  return whole === undefined || cursor < 1 || cursor > whole.length ? undefined : { name: text.slice(1, cursor), end: whole.length };
}

export interface Found {
  /** What to type: the name, or the alias that fits. */
  name: string;
  command: CommandInfo;
  /** Its name starts with what was typed. */
  starts: boolean;
}

/** How well a name fits: the lower, the better. Up to STARTS its start does. */
const STARTS = 2;
function fit(name: string, typed: string, isAlias: boolean): number | undefined {
  if (name === typed) return 0;
  if (name.startsWith(typed)) return isAlias ? STARTS : 1;
  const at = name.indexOf(typed);
  if (at === -1) return undefined;
  return /[\w]/.test(name[at - 1]!) ? 4 : 3;
}

/** The commands that fit, the likeliest first. All of them, in their own order, when only the slash is there. */
export function findCommands(commands: readonly CommandInfo[], typed: string): Found[] {
  const sought = typed.toLowerCase();
  if (sought === '') return commands.map((command) => ({ name: command.name, command, starts: false }));
  const found: Array<Found & { score: number }> = [];
  for (const command of commands) {
    let best: { name: string; score: number } | undefined;
    for (const name of [command.name, ...command.aliases ?? []]) {
      const score = fit(name.toLowerCase(), sought, name !== command.name);
      if (score !== undefined && (!best || score < best.score)) best = { name, score };
    }
    if (!best && sought.length >= SEARCH_FROM && command.description?.toLowerCase().split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(sought))) {
      best = { name: command.name, score: 5 };
    }
    if (best) found.push({ ...best, command, starts: best.score <= STARTS });
  }
  // What fits as well stays in the order of the bot's menu, with Claude Code's after it.
  return found.sort((a, b) => a.score - b.score);
}

/** Which commands there are in the thread that is open. */
export interface CommandSource {
  /** What they are kept under: threads of one bot in one project have the same. */
  place: string;
  get: () => Promise<CommandsAnswer>;
}

export class SlashCommands {
  private readonly known = new Map<string, CommandInfo[]>();
  private found: Found[] = [];
  /** The one that is marked, or -1. */
  private at = -1;
  /** You went to it with the keys. */
  private chosen = false;
  /** Closed with Escape, until you start on another command. */
  private dismissed = false;
  /** Where the command that is being typed goes to. */
  private place: string | undefined;
  /** What the list that is open was made for. */
  private shown: string | undefined;

  constructor(
    private readonly host: HTMLElement,
    private readonly box: HTMLTextAreaElement,
    private readonly source: () => CommandSource | undefined,
  ) {
    for (const event of ['focus', 'blur', 'click', 'keyup']) box.addEventListener(event, () => this.update());
    host.addEventListener('mousedown', (event) => {
      // The box keeps the focus.
      event.preventDefault();
      const row = (event.target as Element).closest<HTMLElement>('[data-at]');
      if (row) this.fill(Number(row.dataset.at));
    });
  }

  /** Look at the box again. */
  update(): void {
    // Each switch to another thread comes by here too, and has to be fast.
    const typed = !this.box.value.startsWith('/') || this.box.disabled || document.activeElement !== this.box
      ? undefined : typedCommand(this.box.value, this.box.selectionStart);
    if (!typed) {
      // Not for a look at another window: what you dismissed stays so.
      if (document.activeElement === this.box) this.dismissed = false;
      this.place = undefined;
      this.close();
      return;
    }
    const source = this.source();
    if (!source) return;
    if (source.place !== this.place) {
      this.place = source.place;
      this.chosen = false;
      this.shown = undefined;
      void this.load(source);
    }
    if (this.dismissed) return;
    if (typed.name === this.shown) return;
    this.chosen = false;
    this.find(typed.name);
  }

  /** True when the key was for the list. */
  key(event: KeyboardEvent): boolean {
    if (this.host.hidden) return false;
    const step = namesOf(event).map((name) => STEPS[name]).find(Boolean);
    if (step) {
      const { length } = this.found;
      this.at = step === 1 ? (this.at + 1) % length : (this.at <= 0 ? length : this.at) - 1;
      this.chosen = true;
      this.mark();
      return true;
    }
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return false;
    if (event.key === 'Escape') {
      this.dismissed = true;
      this.close();
    } else if (event.key === 'Tab') this.fill(Math.max(0, this.at));
    else if (event.key === 'Enter' && this.at !== -1 && !this.isWhole(this.at)) this.fill(this.at);
    else return false;
    return true;
  }

  /** What is known shows at once. It is asked anew for each command you start on, as skills come and go. */
  private async load(source: CommandSource): Promise<void> {
    try {
      const { commands, partial } = await source.get();
      if (partial && this.known.has(source.place)) return;
      this.known.set(source.place, commands);
    } catch {
      // The bot isn't there, or it's an older build. Typing it all works as well.
      return;
    }
    if (this.place !== source.place || this.dismissed) return;
    const typed = typedCommand(this.box.value, this.box.selectionStart);
    if (typed) this.find(typed.name);
  }

  private find(typed: string): void {
    const marked = this.chosen ? this.found[this.at]?.name : undefined;
    this.found = findCommands(this.known.get(this.place ?? '') ?? [], typed);
    const again = marked === undefined ? -1 : this.found.findIndex(({ name }) => name === marked);
    this.chosen = again !== -1;
    this.at = this.chosen ? again : this.found[0]?.starts ? 0 : -1;
    if (this.found.length === 0) {
      this.close();
      return;
    }
    this.host.replaceChildren(...this.found.map(({ name, command }, i) => {
      const row = el('div', 'suggestion', el('span', 'call', `/${name}`, ...(command.hint ? [el('span', 'hint', ` ${command.hint}`)] : [])),
        el('span', 'does', command.description ?? ''));
      row.id = `suggestion-${i}`;
      row.dataset.at = String(i);
      row.setAttribute('role', 'option');
      return row;
    }));
    this.shown = typed;
    this.host.hidden = false;
    this.host.scrollTop = 0;
    this.box.setAttribute('aria-expanded', 'true');
    this.mark();
  }

  private mark(): void {
    this.host.querySelector('.cursor')?.classList.remove('cursor');
    this.host.querySelector('[aria-selected]')?.removeAttribute('aria-selected');
    const row = this.host.children[this.at];
    if (!row) {
      this.box.removeAttribute('aria-activedescendant');
      return;
    }
    row.classList.add('cursor');
    row.setAttribute('aria-selected', 'true');
    row.scrollIntoView({ block: 'nearest' });
    this.box.setAttribute('aria-activedescendant', row.id);
  }

  /** Whether all of its name is in the box already. */
  private isWhole(at: number): boolean {
    return this.box.value.split(/\s/, 1)[0] === `/${this.found[at]?.name}`;
  }

  /** Put a command in the box in place of what was typed of it, with room for what follows. */
  private fill(at: number): void {
    const typed = typedCommand(this.box.value, this.box.selectionStart);
    const found = this.found[at];
    if (!typed || !found) return;
    const { value } = this.box;
    // A space that is there already is the one to go on after.
    this.box.setSelectionRange(0, value[typed.end] === ' ' ? typed.end + 1 : typed.end);
    // Unlike setting the value, this can be undone with Ctrl+Z. It also tells the box of the change.
    document.execCommand('insertText', false, `/${found.name} `);
    this.close();
  }

  private close(): void {
    if (this.host.hidden) return;
    this.shown = undefined;
    this.host.hidden = true;
    this.box.setAttribute('aria-expanded', 'false');
    this.box.removeAttribute('aria-activedescendant');
  }
}
