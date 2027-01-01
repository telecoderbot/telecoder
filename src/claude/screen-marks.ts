/**
 * How the screen is drawn, for the things Claude Code says in colour and weight only.
 *
 * Which tab of a dialog is open: `/permissions` and `/config` print every
 * tab's name in one row and fill the open one's background. And which list
 * holds the cursor: `/memory` has two, each with a `❯` of its own, and
 * `/config` keeps its `❯` on screen while the keys go to the search box above
 * it. The glyph that isn't taking keys is drawn grey. As plain text, each of
 * those pairs reads the same. Headings inside a dialog are in bold, and are
 * lines like any other without it.
 *
 * So the screen gets a second reading, the same shape as its text: one mark
 * for every character, row for row, saying only what the dialog parser needs
 * to know about it. Colours themselves stay out of it. Which blue a theme
 * fills a tab with is no business of the parser's, and a test can write a
 * row of marks by hand.
 */

import type headless from '@xterm/headless';

type Terminal = headless.Terminal;
type Cell = NonNullable<ReturnType<NonNullable<ReturnType<Terminal['buffer']['active']['getLine']>>['getCell']>>;

/** Drawn on a filled background, or in reverse video: the open tab. */
export const FILLED = '#';
/** Drawn grey or dim: a cursor glyph whose list isn't taking keys. */
export const MUTED = '.';
/** Drawn in bold, and neither of the above: a heading. */
export const BOLD = '*';
/** Anything else. */
export const PLAIN = ' ';

/** The 256-colour palette's grey ramp, and the two greys of the 16 before it. */
function greyInPalette(index: number): boolean {
  return index === 7 || index === 8 || (index >= 232 && index <= 255);
}

/** How far apart an RGB grey's channels may sit. */
const GREY_SPREAD = 12;

function greyRgb(color: number): boolean {
  const channels = [(color >> 16) & 0xff, (color >> 8) & 0xff, color & 0xff];
  return Math.max(...channels) - Math.min(...channels) <= GREY_SPREAD;
}

function markFor(cell: Cell): string {
  if (cell.isInverse() || cell.isBgRGB() || cell.isBgPalette()) return FILLED;
  if (cell.isDim()) return MUTED;
  if (cell.isFgPalette() && greyInPalette(cell.getFgColor())) return MUTED;
  if (cell.isFgRGB() && greyRgb(cell.getFgColor())) return MUTED;
  return cell.isBold() ? BOLD : PLAIN;
}

/**
 * The marks for every row of the terminal's buffer, scrollback included,
 * joined by newlines: row `n` here is row `n` of the buffer read as text with
 * `translateToString`, and character `k` of one is character `k` of the
 * other. A row of marks runs the terminal's full width, so it is as long as
 * its text or longer.
 *
 * Only the rows on screen are read. A dialog is drawn there and nowhere else,
 * and the scrollback above can be thousands of rows, read cell by cell on
 * every poll of a relay waiting for a key to land. Its rows come back empty,
 * which reads as "nothing marked".
 */
export function screenMarks(term: Terminal): string {
  const buffer = term.buffer.active;
  const rows: string[] = [];
  let cell: Cell | undefined;
  const onScreen = Math.max(0, buffer.length - term.rows);
  for (let y = 0; y < buffer.length; y++) {
    if (y < onScreen) {
      rows.push('');
      continue;
    }
    const line = buffer.getLine(y);
    let row = '';
    for (let x = 0; x < term.cols; x++) {
      cell = line?.getCell(x, cell);
      if (!cell) {
        row += PLAIN;
        continue;
      }
      // The second half of a wide character adds nothing to the text either.
      if (cell.getWidth() === 0) continue;
      row += markFor(cell).repeat((cell.getChars() || ' ').length);
    }
    rows.push(row);
  }
  return rows.join('\n');
}
