/**
 * Dialogs of Claude Code's with a place to type, as ptys that take the keys the way
 * the real ones were measured to: `/export`'s file name, a permission prompt with a
 * note to its No, and a question with a row for an answer of one's own.
 */

import type { ModalPty } from '../../src/claude/modal-relay.js';

const SEP = '─'.repeat(120);
const BOX = '─'.repeat(114);

/** Claude at work, or waiting for a prompt: no dialog. */
export const inputBox = [SEP, '❯ ', SEP, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n');

/** How much of a typed text goes on one row of the screen. */
const ROW = 100;

function rowsOf(text: string): string[] {
  return text === '' ? [''] : Array.from({ length: Math.ceil(text.length / ROW) }, (_, i) => text.slice(i * ROW, (i + 1) * ROW));
}

/** A typed text after Ctrl+U, which clears the row the cursor is on and no more (measured on 2.1.358). */
function lessARow(text: string): string {
  return rowsOf(text).slice(0, -1).join('');
}

export interface FakeDialog extends ModalPty {
  /** Every key pressed and text typed, in order. */
  written: string[];
  /** What it was answered with, once it has been. */
  answer(): string | null;
}

/** `/export`'s file-name screen. The field is one row high, and shows the end of a name that takes more. */
export function fakeExport(): FakeDialog & { value(): string } {
  let value = '2026-11-28-conversation.txt';
  let saved = false;
  const written: string[] = [];
  return {
    written,
    value: () => value,
    answer: () => (saved ? value : null),
    write(data) {
      written.push(data);
      if (data === '\x15') value = lessARow(value);
      else if (data === '\r') saved = true;
      else if (data !== '\x1b') value += data;
    },
    screen: () => (saved ? inputBox : [
      '❯ /export', SEP, '  Export conversation', '  File name',
      `  ╭${BOX}╮`, `  │ ${rowsOf(value).at(-1)!.padEnd(113)}│`, `  ╰${BOX}╯`,
      '  Enter to save · Esc to go back',
    ].join('\n')),
  };
}

/**
 * The permission prompt: Tab turns the row under the cursor into a note, on Yes
 * and on No alike, and what is typed then replaces the row's invitation. Tab again
 * closes it. A note with something in it stays open when the cursor leaves its row,
 * an empty one doesn't. `deaf` makes it ignore Tab.
 */
export function fakePermission({ deaf = false } = {}): FakeDialog {
  const rows = ['Yes', 'Yes, and always allow access to /tmp/x from this project', 'Yes, and switch to auto mode', 'No'];
  const invites: Record<number, string> = { 0: 'and tell Claude what to do next', 3: 'and tell Claude what to do differently' };
  let cursor = 0;
  let noted: number | null = null;
  let note = '';
  let answer: string | null = null;
  const written: string[] = [];
  const moveTo = (row: number): void => {
    if (note === '') noted = null;
    cursor = Math.min(rows.length - 1, Math.max(0, row));
  };
  return {
    written,
    answer: () => answer,
    write(data) {
      written.push(data);
      const typing = noted === cursor;
      if (data === '\x1b[B') moveTo(cursor + 1);
      else if (data === '\x1b[A') moveTo(cursor - 1);
      else if (data === '\t') noted = !typing && !deaf && cursor in invites ? cursor : null;
      else if (data === '\r') answer = typing ? `${rows[cursor]}, ${note}` : rows[cursor];
      else if (typing) note = data === '\x15' ? lessARow(note) : note + data;
    },
    screen() {
      if (answer !== null) return inputBox;
      const drawn = rows.flatMap((text, i) => {
        const [first, ...more] = rowsOf(noted === i ? note : '');
        const shown = noted === i ? `${text}, ${first || invites[i]}` : text;
        return [` ${i === cursor ? '❯' : ' '} ${i + 1}. ${shown}`, ...more.map((row) => `          ${row}`)];
      });
      return [
        SEP, ' Bash command', '   touch probe.txt', '   Create an empty probe.txt file', ' Do you want to proceed?',
        ...drawn,
        noted === cursor ? ' Esc to cancel' : ' Esc to cancel · Tab to amend',
      ].join('\n');
    },
  };
}

/**
 * A question of Claude's: the row above the rule is a line to type on, Enter there
 * sends what it holds and declines the question when it holds nothing. The footer goes
 * with the row the cursor is on. With `boxes` the question takes several answers:
 * typing ticks the row, and a `Submit` row follows it.
 */
export function fakeQuestion({ boxes = false } = {}): FakeDialog & { typed(): string } {
  const rows = boxes ? ['[ ] Apple', '[ ] Banana', '', 'Submit', 'Chat about this'] : ['Red', 'Blue', '', 'Chat about this'];
  const typeRow = 2;
  let cursor = 0;
  let text = '';
  let answer: string | null = null;
  const written: string[] = [];
  return {
    written,
    answer: () => answer,
    typed: () => text,
    write(data) {
      written.push(data);
      if (data === '\x1b[B') cursor = Math.min(rows.length - 1, cursor + 1);
      else if (data === '\x1b[A') cursor = Math.max(0, cursor - 1);
      else if (data === '\r') answer = cursor === typeRow ? text || 'declined' : rows[cursor];
      else if (cursor === typeRow) text = data === '\x15' ? lessARow(text) : text + data;
    },
    screen() {
      if (answer !== null) return inputBox;
      let number = 0;
      const drawn = rows.flatMap((label, i) => {
        const glyph = i === cursor ? '❯' : ' ';
        if (label === 'Submit') return [`${glyph}    Submit`];
        number += 1;
        const [first, ...more] = i === typeRow ? rowsOf(text) : [label];
        const shown = i !== typeRow ? label
          : boxes ? `[${text ? '✔' : ' '}] ${first || 'Type something'}` : first || 'Type something.';
        return [
          ...(label === 'Chat about this' ? [SEP] : []),
          `${glyph} ${number}. ${shown}`, ...more.map((row) => `         ${row}`),
        ];
      });
      const footer = cursor === typeRow ? 'Enter to submit · ctrl+g to edit in Vim' : 'Enter to select';
      return [SEP, ' ☐ Color', 'Red or blue?', ...drawn, `${footer} · ↑/↓ to navigate · Esc to cancel`].join('\n');
    },
  };
}
