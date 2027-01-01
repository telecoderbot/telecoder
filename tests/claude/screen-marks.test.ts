import { describe, it, expect } from 'vitest';
import headless from '@xterm/headless';
import { BOLD, FILLED, MUTED, screenMarks } from '../../src/claude/screen-marks.js';
import { parseModal } from '../../src/claude/tui-modal.js';

const { Terminal } = headless;

function write(term: headless.Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve));
}

function screenText(term: headless.Terminal): string {
  const buffer = term.buffer.active;
  let text = '';
  for (let i = 0; i < buffer.length; i++) text += `${buffer.getLine(i)?.translateToString(true)}\n`;
  return text.replace(/\n+$/, '');
}

/** The row of tabs as 2.1.326 writes it, the open tab in the given SGR. */
const strip = (open: string): string =>
  `  \x1b[1m\x1b[38;5;153mSettings\x1b[0m  Status  \x1b[${open}m Config \x1b[0m  Usage   Stats\r\n`;

describe('screenMarks', () => {
  it('marks a filled background, in colour or in reverse video', async () => {
    for (const sgr of ['1;38;5;16;48;5;153', '1;7', '48;2;10;20;30']) {
      const term = new Terminal({ cols: 60, rows: 4, allowProposedApi: true });
      await write(term, strip(sgr));
      const [row] = screenMarks(term).split('\n');
      expect(row).toHaveLength(60);
      // ` Config ` with its padding, and nothing else on the row but the heading, in bold.
      expect(row.indexOf(FILLED)).toBe(screenText(term).indexOf(' Config'));
      expect(row.replace(/ /g, '')).toBe(BOLD.repeat('Settings'.length) + FILLED.repeat(8));
    }
  });

  it('marks grey text, by palette, by RGB and by the dim attribute', async () => {
    for (const sgr of ['38;5;246', '90', '38;2;128;128;130', '2']) {
      const term = new Terminal({ cols: 40, rows: 3, allowProposedApi: true });
      await write(term, `  \x1b[${sgr}m❯\x1b[0m Auto-memory  on\r\n  \x1b[38;5;153m❯\x1b[39m User instructions\r\n`);
      const rows = screenMarks(term).split('\n');
      expect(rows[0][2], sgr).toBe(MUTED);
      expect(rows[1].trim()).toBe('');
    }
  });

  it('keeps each mark under its character, wide ones included', async () => {
    const term = new Terminal({ cols: 30, rows: 2, allowProposedApi: true });
    await write(term, '日本 \x1b[7mopen\x1b[0m x\r\n');
    const text = screenText(term).split('\n')[0];
    const marks = screenMarks(term).split('\n')[0];
    expect(text.slice(marks.indexOf(FILLED), marks.lastIndexOf(FILLED) + 1)).toBe('open');
  });

  it('reads only the rows on screen, and still counts the ones scrolled off', async () => {
    const term = new Terminal({ cols: 30, rows: 3, scrollback: 50, allowProposedApi: true });
    await write(term, `${'\x1b[7mold\x1b[0m\r\n'.repeat(6)}\x1b[7mnew\x1b[0m`);
    const rows = screenMarks(term).split('\n');
    expect(rows).toHaveLength(term.buffer.active.length);
    expect(rows.slice(0, -3).every((row) => row === '')).toBe(true);
    expect(rows.at(-1)!.startsWith(FILLED.repeat(3))).toBe(true);
  });

  it('lines up with the screen text row for row, so a dialog reads its open tab from it', async () => {
    const term = new Terminal({ cols: 80, rows: 12, allowProposedApi: true });
    await write(term, `❯ /status\r\n${'─'.repeat(80)}\r\n\r\n${strip('1;7')}\r\n  Version:  2.1.326\r\n\r\n  Esc to cancel\r\n`);
    const modal = parseModal(screenText(term), screenMarks(term))!;
    expect(modal.title).toBe('Settings');
    expect(modal.tabs).toEqual({ names: ['Status', 'Config', 'Usage', 'Stats'], active: 1 });
  });
});
