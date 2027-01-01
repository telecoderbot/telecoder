/**
 * Reading a blocking dialog off Claude Code's TUI.
 *
 * A pty has no one at the keyboard, so every dialog claude opens is a dead
 * end: the input box is gone, the prompt we paste is swallowed by a list that
 * ignores it, and whatever we press next lands on whichever option happens to
 * be highlighted. The bot's answer is to put the dialog in the chat and let a
 * person tap — which needs the dialog read off the screen first.
 *
 * What follows is a parser for the two shapes claude actually draws, measured
 * against a live 120x40 pty:
 *
 *   ❯ /model                          ← the command that opened it, scrolled up
 *   ──────────────────────────────    ← the seam between transcript and body
 *     Select model                    ← title
 *     Switch between Claude models…   ← blurb
 *     ❯ 1. Default (recommended) ✔    ← options, the glyph marking the cursor
 *       2. Opus (1M context)
 *     Enter to set as default · s to use this session only · Esc to cancel
 *
 * the same list without the numbers, which is how the trust dialog draws its
 * `No, exit` / `Yes, I trust this folder`, and dialogs with no list at all
 * (`/tasks`, `/config`) where the footer's key hints are the only affordances
 * there are. WebFetch's permission prompt is the odd one out the other way: a
 * numbered list and no footer at all, so there the list has to mark where the
 * dialog ends ({@link findListEnd}).
 *
 * The footer is parsed rather than assumed, because the keys do not mean the
 * same thing twice. `/model` closes on Esc; `/tasks` closes on Esc; `/config`
 * reads `Esc to clear`, where Esc empties the filter box and leaves the dialog
 * open — pressing it there on the belief that Esc always cancels is how a
 * probe session silently turned off auto-compact. Offer what the dialog says
 * it offers, and nothing else.
 *
 * Two things a dialog says in colour alone, and plain text loses: which of its
 * tabs is open, and whether its list is the part taking keys. Those come from
 * a second reading of the screen, its marks (screen-marks.ts), which the
 * parse takes when the caller has one. Without it a dialog reads as it always
 * did, with no tabs and a list assumed to be listening.
 */

import { BOLD, FILLED, MUTED } from './screen-marks.js';

/** One selectable row of a numbered dialog. */
export interface ModalOption {
  /** The number claude printed, when it numbered its rows at all. */
  number?: number;
  /** The row's text, glyph and number stripped, clipped to fit a button. */
  label: string;
  /** The row's text in full, for the message body — the button clips it. */
  text: string;
  /**
   * What the dialog says about the row, when it says anything: the column
   * `/model` prints beside it, or the sentence auto hangs underneath it.
   */
  detail?: string;
  /** Index into {@link TuiModal.options} — the arrow-key distance travels this. */
  index: number;
}

/**
 * One stretch of a dialog's body, read for showing in a chat rather than for
 * pressing. The screen's layout does not survive the trip on its own: a phone
 * rewraps every line of it, and in a proportional font the indentation that
 * tells a command from the prose around it means nothing.
 */
export type ModalPart =
  /**
   * Prose, with claude's wraps at the terminal edge undone — each line is a real
   * break. `bold` is the indexes of the lines claude drew in bold, when it drew any.
   */
  | { kind: 'text'; lines: string[]; gapBefore: boolean; bold?: number[] }
  /**
   * Drawn content, exactly as drawn: the command in its `│` gutter, the diff
   * between an edit's dashed fences. Rewrapping either would change what it says.
   */
  | { kind: 'verbatim'; lines: string[]; gapBefore: boolean }
  /** Where the selectable rows sit. Their text is on {@link TuiModal.options}. */
  | { kind: 'options'; gapBefore: boolean };

/** One `<key> to <action>` affordance from the footer. */
export interface ModalKeyHint {
  /** The literal key, as claude names it: `Enter`, `Esc`, `s`, … */
  key: string;
  /** What claude says it does: `cancel`, `use this session only`, … */
  action: string;
}

export interface TuiModal {
  /**
   * How many of the dialog's lines are missing above {@link body}, when it is
   * too tall for the screen. Its heading is among them, so {@link title} is
   * then only the first line that is left.
   */
  cutOff?: number;
  /** The dialog's heading, or the first body line when it has no heading. */
  title: string;
  /** Numbered rows, empty for a dialog that offers none. */
  options: ModalOption[];
  /** Index of the row the cursor sits on, or -1 when nothing is marked. */
  highlighted: number;
  /**
   * Rows the list holds beyond the ones it draws, zero when it fits. `/mcp`
   * shows 19 of a server's 111 tools and says `↓ 92 more` under them.
   */
  more: {
    above: number;
    below: number;
    /**
     * Set when the list says only *that* it goes on, not how far. `/rewind`'s
     * six choices show five at a time, with a bare `↓` in the cursor's column
     * on the last row drawn. `above` and `below` are then 1 for "some".
     */
    uncounted?: true;
  };
  /** Affordances parsed from the footer, in the order claude listed them. */
  hints: ModalKeyHint[];
  /**
   * The dialog's tabs, when its heading is a row of them and the screen's
   * marks say which is open: `Settings  Status   Config   Usage   Stats`.
   * {@link TuiModal.title} is then the heading alone.
   */
  tabs?: ModalTabs;
  /**
   * Set when the cursor's glyph is drawn grey: the list shows where its cursor
   * was, and the keys are going somewhere else. `/config` opens like that,
   * typing into its search box, and its first ↓ moves to the list without
   * moving down it. A walk counted from here would stop a row short.
   */
  resting?: true;
  /**
   * The dialog's text field, when it draws one: `/add-dir`'s path, `/export`'s
   * file name, `/config`'s search. `value` is what the field shows, which for
   * an empty one is its placeholder — the two look the same in plain text.
   */
  field?: { value: string };
  /** The body as rendered, for relaying a dialog we could not fully parse. */
  body: string;
  /** The body read into prose, drawn blocks and the option list, in screen order. */
  parts: ModalPart[];
}

/** A dialog's row of tabs. See {@link readTabs}. */
export interface ModalTabs {
  /** Every tab's name, in the order drawn. */
  names: string[];
  /** Index of the open one. */
  active: number;
  /**
   * Set when the row is drawn between `←` and `→`, as the question dialog's
   * is. Those keys move along it from anywhere in the dialog's list.
   */
  arrows?: true;
}

/** The seam rule between the transcript and a dialog's body. */
const RULE = /^\s*─{10,}\s*$/u;
/**
 * The dashed rules an edit prompt draws above and below its diff. What sits
 * between a pair is file content, and is shown exactly as drawn.
 */
const FENCE = /^\s*╌{10,}\s*$/u;
/** A row in claude's quote gutter — how a Bash prompt draws its command. */
const GUTTER = /^\s*│ ?(.*)$/u;
/**
 * How far short of the terminal's edge claude's prose wraps. Dialogs are
 * padded, so a row breaks a column or two early: `/model`'s blurb broke at a
 * row its next word would only have taken to column 119 of 120.
 */
const WRAP_SLACK = 4;
/**
 * The cursor's row: indent, the glyph, a gap, then the label. The capture
 * groups give the column its label starts at, which is what finds the rows
 * beside it.
 */
const CURSOR_ROW = /^(\s*)❯(\s+)(\S.*)$/u;
/** A leading `1. `, when the dialog numbers its rows. Many do not. */
const ROW_NUMBER = /^(\d{1,2})\.\s+(\S.*)$/u;
/**
 * What a list too long for the screen draws past the rows it shows: `↑ 2 more`
 * above them, `↓ 92 more` below. It sits in the rows' own column, so without
 * this the walk out from the cursor took it for one more row.
 */
const MORE_ROWS = /^\s*([↑↓])\s+(\d+)\s+more\s*$/u;
/**
 * What a dialog too tall for the screen draws under its rows: `↑ 25 more
 * lines`, for the part of it that has scrolled off the top. A plan of any
 * length does this. It is about the dialog and not its list, though it sits in
 * the cursor's column with its words where a row's would be, which is how a
 * list marks a row at the edge of its window. Read as that, it was a fourth
 * row without a number under a plan's three, the dialog no longer ended on a
 * numbered list, and the screen was not a dialog at all: a plan longer than
 * the screen was never offered for approval, and its turn sat there until the
 * ceiling. Measured on Claude Code 2.1.332.
 */
const SCROLLED_OFF = /^\s*[↑↓]\s+(\d+)\s+more\s+lines?\s*$/u;
/**
 * An entry of a list in a dialog's prose. The rest of an entry that wraps goes
 * further left than its dot, which is how the two are told apart:
 *
 *         · Protected namespaces: nas, patchright, x11vnc (none
 *       named prod/production)
 *
 * Measured on `/auto-mode-setup`'s review, Claude Code 2.1.358.
 */
const BULLET = /^\s*· /u;
/**
 * A text field: a rounded box one row high, drawn the dialog's full width.
 *
 *     ╭──────────────────────────────╮
 *     │ Enter the path to the directory │
 *     ╰──────────────────────────────╯
 *
 * Measured on `/add-dir`, `/export` → Save to file and `/config`, Claude Code
 * 2.1.326. A box with more than one row inside is drawn content, not a field.
 */
const FIELD_TOP = /^\s*╭─{10,}/u;
const FIELD_BOTTOM = /^\s*╰─{10,}/u;
const FIELD_ROW = /^\s*│ ?(.*?)\s*│?\s*$/u;
/**
 * The same field without its box, as Claude Code draws it since 2.1.358 or a
 * little before: `> value`, and `⌕ words` for a search. Prose and commands can
 * have a `>` at the start of a line too, so that one only counts as the last row
 * of its dialog, bar the suggestions under it, and see {@link TYPES_IN}.
 */
const BARE_FIELD = /^ {1,4}>(?: (.*))?$/u;
const BARE_SEARCH = /^ {1,4}(⌕ .*)$/u;
/** What Enter does with what is in a field. In a list of choices it selects or confirms. */
const TYPES_IN = /^(?:add|save)\b/i;
/**
 * The heading of `/rewind`'s first screen, the list of prompts to go back to.
 * Its rows come in pairs, see {@link foldRewindRows}.
 */
const REWIND_TITLE = /^\s*Rewind\s*$/u;
/** The row that stands for "where the conversation is now". It has no second line. */
const REWIND_CURRENT = /^\(current\)$/u;
/**
 * The group headings `/mcp` draws between its servers, in the rows' own
 * column: `Built-in MCPs (always available)`, `User MCPs (~/.claude.json)`,
 * `claude.ai` — the labels Claude Code 2.1.310's list gives its groups. Its
 * cursor skips them. Read as rows, the server list's heading became a button
 * that could only fail, and a second group's heading would put every row
 * below it one arrow further off than it is.
 */
const LIST_HEADING = /^\s*(?:[\w.-]+(?: [\w.-]+)* MCPs(?: \(.*\))?|claude\.ai)\s*$/u;
/**
 * A footer hint. Claude writes these as `Enter to confirm`, `Esc to cancel`,
 * `↑/↓ to select`, `s to use this session only` — a key, the word "to", and a
 * verb phrase. Keys are matched narrowly so a sentence in the body that
 * happens to contain " to " cannot pose as one.
 *
 * A lone arrow is a key of its own. A dialog with tabs has more than one
 * place its keys can go, and names the way between them: `↓ to select` under
 * `/permissions`' tabs, `↑ to tabs` and `↓ to return` in `/config`.
 */
const KEY_HINT = /^([Ee]nter(?:\/[^\s]+)?|[Ee]sc|[Tt]ab|[Ss]pace|[a-z]|↑\/↓|←\/→(?:\/tab)?|[↑↓]|\/)\s+to\s+(.+)$/u;
/**
 * The named keys, as the rest of the bot spells them. Claude Code 2.1.345
 * writes some footers in lower case (the trust dialog's `enter to confirm ·
 * esc to cancel`), which no hint matched: the dialog read as none, and a new
 * bot's first message waited on an input box the dialog was covering.
 */
const NAMED_KEY = /^(?:enter|esc|tab|space)(?=$|\/)/u;

function canonicalKey(key: string): string {
  return NAMED_KEY.test(key) ? key[0].toUpperCase() + key.slice(1) : key;
}
/**
 * The row a list of checkboxes ends on, which moves the dialog on: Claude
 * Code's question dialog draws `Next` under a question that takes several
 * answers, or `Submit` under the last. It is a row the cursor stops on, drawn
 * without a number, in the column the numbered rows' text starts in:
 *
 *       3. [ ] Cherry
 *              Cherry
 *       4. [ ] Type something
 *          Next
 *
 * Read as the description of the row above, it left every row below it one
 * arrow further away than the walk counted. Measured on Claude Code 2.1.332.
 */
const ADVANCE_ROW = /^(?:Next|Submit)$/u;
/** A numbered row with a checkbox, from the rows' own column on. */
const CHECKBOX_ROW = /^\d{1,2}\.\s\[.\]\s/u;
/** How far past the rows' column their text starts: a digit, a dot, a space. */
const NUMBER_WIDTH = 3;
/** How far up from the footer a dialog's body can reach. */
const MAX_BODY_ROWS = 30;
/**
 * How much of a dialog that fills the screen is kept, in characters. All of
 * its rows are the dialog's, so {@link MAX_BODY_ROWS} doesn't count for it, but
 * the message it goes out in has to stay under Telegram's 4096.
 */
const MAX_BODY_CHARS = 3500;
/**
 * How many lines of chrome may sit *below* the footer.
 *
 * The footer is not reliably the last thing on screen. Claude draws its status
 * bar under a dialog — `⏵⏵ bypass permissions on (shift+tab to cycle)` — and
 * adds notices there too, and every one of those pushed the hints off the last
 * line and made this parser answer null. The caller reads null as "a screen we
 * cannot drive", so a trust dialog with a status bar under it timed out after
 * 180 seconds instead of being offered as two buttons.
 *
 * Bounded rather than open-ended: the footer has to still be near the bottom,
 * or a hint line from the transcript scrolled above could pose as one.
 */
const MAX_FOOTER_CHROME = 3;
/**
 * Longest option label we keep. Telegram caps a button at 64 bytes and the
 * ask-user contract at 60 chars; claude pads its rows out to the full 120
 * columns with a trailing description, so most need clipping.
 */
const MAX_LABEL = 48;

/**
 * The screen's non-blank rows, the bottom {@link MAX_BODY_ROWS} of them, and
 * for each whether a blank row sat above it. The parse reads only the rows;
 * the gaps are for showing the result, since they are how claude splits a
 * dialog into its title, command, reason and question. `styles` is each kept
 * row's marks, empty strings when the caller had none to give.
 *
 * A dialog that says it is too tall for the screen ({@link SCROLLED_OFF}) has
 * every row of it, and is kept whole. Which rows those are is in the marks:
 * the scrollback above has none. `dropped` is how many had to go even so.
 */
function bodyLines(
  screenText: string, marks?: string,
): { lines: string[]; gaps: boolean[]; styles: string[]; dropped: number } {
  const lines: string[] = [];
  const gaps: boolean[] = [];
  const styles: string[] = [];
  const markRows = marks?.split('\n');
  let gap = false;
  screenText.split('\n').forEach((raw, row) => {
    const line = raw.trimEnd();
    if (!line.trim()) {
      gap = true;
      return;
    }
    lines.push(line);
    gaps.push(gap);
    styles.push(markRows?.[row] ?? '');
    gap = false;
  });
  let from = Math.max(0, lines.length - MAX_BODY_ROWS);
  let dropped = 0;
  const onScreen = styles.findIndex((style) => style !== '');
  if (onScreen !== -1 && lines.slice(-1 - MAX_FOOTER_CHROME).some((line) => SCROLLED_OFF.test(line))) {
    let chars = 0;
    from = lines.length;
    while (from > onScreen && chars + lines[from - 1].length < MAX_BODY_CHARS) chars += lines[--from].length + 1;
    dropped = from - onScreen;
  }
  return { lines: lines.slice(from), gaps: gaps.slice(from), styles: styles.slice(from), dropped };
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clip(text: string, max: number): string {
  const collapsed = collapse(text);
  // trimEnd after slicing: a cut that lands on a space would otherwise render
  // the gap before the ellipsis, which reads as a missing word.
  return collapsed.length > max ? `${collapsed.slice(0, max - 1).trimEnd()}…` : collapsed;
}

/**
 * Find the footer: the lowest line that reads as key hints, allowing for the
 * status chrome claude draws beneath a dialog. Returns null when the bottom of
 * the screen holds no hints at all.
 */
function findFooter(lines: string[]): { index: number; hints: ModalKeyHint[] } | null {
  const floor = Math.max(0, lines.length - 1 - MAX_FOOTER_CHROME);
  for (let i = lines.length - 1; i >= floor; i--) {
    const hints = parseKeyHints(lines[i]);
    if (hints.length > 0) return { index: i, hints };
  }
  return null;
}

/**
 * Where a dialog with no footer ends, standing in for {@link findFooter}.
 *
 * WebFetch's permission prompt has none. It ends on its last row, and the one
 * key it names is written into that row — `3. No, and tell Claude what to do
 * differently (esc)` — so a parser that insisted on a footer never saw it,
 * and a turn that asked to fetch a page sat on the dialog, unrelayed, until
 * the hard ceiling. What marks the end instead is the list itself: numbered
 * rows with the cursor on one, under the seam, reaching the bottom of the
 * screen. The glyph's other haunts don't fit that shape — echoed prompts sit
 * above the seam, and the input box has a rule of its own beneath it.
 *
 * Numbered rows only, because that is how claude draws a list meant for
 * picking from, and it keeps this to the shape that was measured. The index is
 * just past the list, where a footer would be; there are no hints to go with it.
 *
 * A plan's approval is this shape too: its last line names a key this parser
 * doesn't count as one (`ctrl+g to edit in Vim`) and the plan's file, which
 * wraps onto a line or two of its own. The note that the dialog has scrolled
 * ({@link SCROLLED_OFF}) is not counted against what may follow the list, or
 * a long plan with a long name would have one line too many.
 */
function findListEnd(lines: string[], width: number): { index: number; hints: ModalKeyHint[] } | null {
  const seam = lastRuleBefore(lines, lines.length);
  if (seam < 0) return null;
  const { options, list } = extractOptions(lines.slice(seam + 1), width);
  if (!list || options.length < 2 || options.some((o) => o.number === undefined)) return null;
  const index = seam + 1 + list.end + 1;
  const after = lines.slice(index).filter((line) => !SCROLLED_OFF.test(line));
  return after.length <= MAX_FOOTER_CHROME ? { index, hints: [] } : null;
}

/**
 * Where a tab with no footer ends: the bottom of the screen.
 *
 * The Settings dialog's Stats tab draws a chart and names no key at all. Read
 * as no dialog, it was a screen the chat could open (`/stats`, or a tap on
 * the tab) and never leave. Its row of tabs, with one of them open, says it is
 * a dialog, and the tabs are the way out of it: every other one has a button,
 * and the tabs it leads to name their Esc.
 */
function findTabbedEnd(lines: string[], styles: string[]): { index: number; hints: ModalKeyHint[] } | null {
  const seam = lastRuleBefore(lines, lines.length);
  if (seam < 0 || seam + 2 >= lines.length) return null;
  return readTabs(lines[seam + 1], styles[seam + 1]) ? { index: lines.length, hints: [] } : null;
}

/**
 * Split the footer into its hints. Returns [] for a line that is prose rather
 * than chrome, which is what keeps a dialog we cannot drive from being offered
 * buttons that do nothing.
 */
export function parseKeyHints(footer: string): ModalKeyHint[] {
  const hints: ModalKeyHint[] = [];
  for (const part of footer.split('·')) {
    const match = KEY_HINT.exec(part.trim());
    if (match) hints.push({ key: canonicalKey(match[1]), action: clip(match[2], 40) });
  }
  return hints;
}

/**
 * Read the dialog covering the input box, or null when the screen holds none.
 *
 * The caller is expected to have established that the input box is absent
 * ({@link hasInputBox}); this only answers what is there instead. A null here
 * with no input box means a screen we cannot drive — mid-render, or a dialog
 * shaped in a way this parser does not know — and the caller should relay it
 * verbatim rather than press anything.
 *
 * `marks` is the screen's second reading (screen-marks.ts), for the tabs and
 * the resting cursor. With it, one more screen reads as a dialog: a tab that
 * draws no footer ({@link findTabbedEnd}).
 */
export function parseModal(screenText: string, marks?: string): TuiModal | null {
  const { lines, gaps, styles, dropped } = bodyLines(screenText, marks);
  if (lines.length === 0) return null;
  // The terminal's width, near enough: the seam is drawn edge to edge.
  const width = Math.max(...lines.map((l) => l.length));

  const footer = findFooter(lines) ?? findListEnd(lines, width) ?? findTabbedEnd(lines, styles);
  if (!footer) return null;
  const { hints, index: footerIndex } = footer;

  // Body starts below the seam rule when there is one; a dialog that redrew
  // the whole screen has no seam, and everything we kept is its body.
  let seam = lastRuleBefore(lines, footerIndex);
  // The note that the dialog has scrolled is about it, and not a line of it.
  const scrolled = SCROLLED_OFF.exec(lines[footerIndex - 1] ?? '');
  const bodyEnd = scrolled ? footerIndex - 1 : footerIndex;
  let body: string[] = lines.slice(seam + 1, bodyEnd);

  // A rule can also sit *inside* a dialog. Auto mode draws one between its
  // numbered choices and a trailing "Chat about this", which left a body of a
  // single line with no cursor in it — five options parsed as none, and the
  // only button on offer was a bare `Enter to select` committing the row
  // nobody had been shown. Reach back past a rule like that.
  //
  // Only when what's left below it is numbered, though. The transcript above
  // a dialog carries the echoed command wearing this same glyph (`❯ /tasks`),
  // and reaching past the real seam would swallow it as an option. Claude
  // numbers a list exactly when its rows are selectable, so that is the line
  // between a continued list and a dialog that simply has no rows.
  //
  // The cursor can be on that trailing row too, and then it is the rows above
  // the rule that have no glyph. They are the same list when they carry the
  // number just before the trailing row's: `3. Type something.` over the rule,
  // `❯ 4. Chat about this` under it.
  const numbers = body.map((line) => ROW_NUMBER.exec(line.replace(/^(\s*)❯/u, '$1 ').trimStart())?.[1]);
  if (seam > 0 && body.length > 0 && numbers.every((n) => n !== undefined)) {
    const outer = lastRuleBefore(lines, seam);
    const extended = lines.slice(outer + 1, bodyEnd);
    const before = `${Number(numbers[0]) - 1}.`;
    const continues = body.some((line) => CURSOR_ROW.test(line))
      ? lines.slice(outer + 1, seam).some((line) => line.trimStart().startsWith(`${before} `))
      : extended.some((line) => CURSOR_ROW.test(line));
    if (continues) {
      seam = outer;
      body = extended;
    }
  }
  if (body.length === 0) return null;
  const bodyStyles = styles.slice(seam + 1, bodyEnd);

  // Read the rows with only the live cursor's glyph on them.
  const cursors = readCursors(body, bodyStyles);
  const drawn = body;
  body = cursors.body;

  const { options, highlighted, more, rows, list } = extractOptions(body, width);
  // A cursor we could not resolve into rows is the one state that must not
  // produce buttons. The footer's `Enter to confirm` would then be the only
  // thing on offer, and Enter commits whatever the cursor is on — which is
  // exactly how the trust dialog, whose default row is `No, exit`, got
  // answered with an exit. Better to relay the screen and press nothing.
  if (options.length === 0 && body.some((l) => l.includes('❯'))) return null;

  // The title is the first body row that isn't an option — dialogs lead with
  // their heading, and one that opens straight onto its list has none.
  const field = readField(body, rows, hints);
  // A row of tabs is the dialog's first line, and its first word the heading.
  // The question dialog's has no heading, and the question under it is one.
  const strip = rows.has(0) ? null : readTabs(body[0], bodyStyles[0]);
  const headless = strip !== null && strip.title === '';
  const title = body.find((_, i) => !rows.has(i) && !(headless && i === 0));
  const shown = strip && !headless
    ? [body[0].slice(0, indentOf(body[0])) + strip.title, ...body.slice(1)]
    : body;
  const parts = readParts(shown, gaps.slice(seam + 1, bodyEnd), bodyStyles, list, width, bareFieldRow(body, rows, hints));
  // Under a seam the dialog is there from its first line.
  const cutOff = scrolled ? Number(scrolled[1]) + (seam < 0 ? dropped : 0) : 0;

  return {
    title: strip && !headless ? clip(strip.title, 120) : title ? clip(title, 120) : clip(body[0], 120),
    options,
    highlighted,
    more,
    hints,
    ...(strip ? { tabs: strip.tabs } : {}),
    ...(cursors.resting && highlighted >= 0 ? { resting: true as const } : {}),
    ...(field ? { field } : {}),
    ...(cutOff > 0 ? { cutOff } : {}),
    body: drawn.join('\n'),
    parts: headless ? withoutFirstLine(parts) : parts,
  };
}

/** The parts less their first line of prose: a row of tabs that is shown as tabs. */
function withoutFirstLine(parts: ModalPart[]): ModalPart[] {
  const [first, ...rest] = parts;
  if (first?.kind !== 'text') return parts;
  if (first.lines.length <= 1) return rest.map((part, i) => (i === 0 ? { ...part, gapBefore: false } : part));
  const { bold, ...part } = first;
  const left = (bold ?? []).filter((n) => n > 0).map((n) => n - 1);
  return [{ ...part, lines: first.lines.slice(1), ...(left.length > 0 ? { bold: left } : {}) }, ...rest];
}

/**
 * A dialog's row of tabs, read off its first line: the heading, then each
 * tab's name, two or more spaces apart, with the open one filled in.
 *
 *     Permissions  Recently blocked   Allow   Ask   Deny   Auto mode   Workspace
 *                                    #######
 *
 * Measured on `/permissions`, the Settings dialog (`/status`, `/config`,
 * `/usage`) and `/plugin`, Claude Code 2.1.326. The fill covers the name and
 * a space either side, in the dialog's colour while the tabs take the keys
 * and in reverse video while something below them does.
 *
 * Null unless exactly one stretch of the line is filled and it is one of the
 * names. Without the marks there is no telling which tab is open, and a row
 * of tabs with no open one is a heading like any other.
 */
export function readTabs(line: string, marks: string | undefined): { title: string; tabs: ModalTabs } | null {
  if (!marks) return null;
  const filled: { start: number; end: number }[] = [];
  for (let i = 0; i < line.length; i++) {
    if (marks[i] !== FILLED) continue;
    const last = filled[filled.length - 1];
    if (last && last.end === i) last.end = i + 1;
    else filled.push({ start: i, end: i + 1 });
  }
  if (filled.length !== 1) return null;

  const pieces = line.trim().split(/\s{2,}/);
  // The question dialog draws its tabs between two arrows, and no heading:
  //     ←  ☐ Fruit  ☐ Color  ✔ Submit  →
  const arrowed = pieces.length > 2 && pieces[0] === '←' && pieces[pieces.length - 1] === '→';
  const [title, ...names] = arrowed ? ['', ...pieces.slice(1, -1)] : pieces;
  if ((!title && !arrowed) || names.length < 2) return null;
  const active = names.indexOf(line.slice(filled[0].start, filled[0].end).trim());
  return active < 0
    ? null
    : { title: title ?? '', tabs: { names, active, ...(arrowed ? { arrows: true as const } : {}) } };
}

/**
 * The row of tabs alone, for watching a walk along them. A step is checked
 * the moment its tab is drawn open, before what the tab holds has loaded.
 */
export function tabsOn(screenText: string, marks: string | undefined): ModalTabs | null {
  const { lines, styles } = bodyLines(screenText, marks);
  // Under the lowest rule that has them: the question dialog draws a rule of
  // its own inside its list, below the one its tabs sit under.
  for (let seam = lastRuleBefore(lines, lines.length); ; seam = lastRuleBefore(lines, seam)) {
    const first = lines[seam + 1];
    const tabs = first === undefined ? null : readTabs(first, styles[seam + 1])?.tabs ?? null;
    if (tabs || seam < 0) return tabs;
  }
}

/**
 * The body with only the live cursor's glyph left on it, and whether that
 * cursor is resting.
 *
 * A dialog with two lists draws a `❯` in each. `/memory` has its Auto-memory
 * switch above its list of files, and whichever of the two isn't taking keys
 * keeps its glyph, in grey:
 *
 *     ❯ Auto-memory  on                  ← grey while the list has the keys
 *     ❯ User instructions   Saved in …
 *       Project instructions   …
 *
 * Read as text, that is two cursors, and the walk out from the first one
 * stopped at the second: one row offered out of four. With the grey glyph
 * blanked, its row is a row like the others, and ↑ from the top of the list
 * does reach it.
 *
 * A grey glyph with no other on screen is the dialog's one cursor all the
 * same, and stays. It marks a list that isn't taking keys just now, see
 * {@link TuiModal.resting}.
 */
function readCursors(body: string[], styles: string[]): { body: string[]; resting: boolean } {
  const glyphs = body.flatMap((line, row) => {
    const match = CURSOR_ROW.exec(line);
    return match ? [{ row, col: match[1].length }] : [];
  });
  const muted = glyphs.filter(({ row, col }) => styles[row]?.[col] === MUTED);
  if (muted.length === 0) return { body, resting: false };
  if (muted.length === glyphs.length) return { body, resting: glyphs.length === 1 };

  const out = [...body];
  for (const { row, col } of muted) {
    out[row] = `${out[row].slice(0, col)} ${out[row].slice(col + 1)}`;
  }
  return { body: out, resting: false };
}

/** Index of the last rule strictly above `before`, or -1 when there is none. */
function lastRuleBefore(lines: string[], before: number): number {
  for (let i = before - 1; i >= 0; i--) {
    if (RULE.test(lines[i])) return i;
  }
  return -1;
}

/**
 * What `line` is, to a list whose rows begin at `col`.
 *
 * The three answers are the shape of every list claude draws. A row starts
 * exactly at the column its siblings do. Anything starting *deeper* hangs off
 * the row above — auto mode gives each choice a sentence of explanation
 * underneath, and a walk that stopped at the first of those found one option
 * where there were five. A rule can sit inside a list too, so it is stepped
 * over rather than treated as the end. Anything starting *shallower* is the
 * title, the blurb or prose, and that really is the end of the list. Two
 * things are drawn in the rows' column without being rows, and are told
 * apart by what they say: the `↓ 92 more` of a list that scrolls, and the
 * headings of one in groups. An entry of a list in the prose above
 * ({@link BULLET}) can be in that column too, and isn't a row either.
 *
 * One shape starts shallower and is a row all the same: a list that shows a
 * window of its rows marks the window's edge with a bare arrow where the
 * cursor would be. `/rewind` draws five of its six choices, the last as
 * `↓ 5. Summarize up to here`. Taken for the end of the list, that row was
 * never offered, and the one hidden past it could not be reached at all.
 */
function rowRole(line: string, col: number, glyphCol: number): 'row' | 'edge' | 'more' | 'skip' | 'end' {
  if (RULE.test(line)) return 'skip';
  const at = line.search(/\S/);
  if (at < 0) return 'skip';
  if (MORE_ROWS.test(line)) return 'more';
  if (SCROLLED_OFF.test(line)) return 'end';
  if (at === col && BULLET.test(line)) return 'end';
  if (at === col) return LIST_HEADING.test(line) ? 'skip' : 'row';
  if (at === glyphCol && /[↑↓]/u.test(line[at]!) && line.slice(at + 1).search(/\S/) === col - at - 1) {
    return 'edge';
  }
  return at > col ? 'skip' : 'end';
}

/** True for the row a list of checkboxes ends on. See {@link ADVANCE_ROW}. */
function isAdvanceRow(body: string[], i: number, col: number): boolean {
  const line = body[i];
  if (line === undefined || !ADVANCE_ROW.test(line.replace(/^(\s*)❯/u, '$1 ').trim())) return false;
  if (line.replace(/^(\s*)❯/u, '$1 ').search(/\S/) !== col + NUMBER_WIDTH) return false;
  return underCheckbox(body, i, col);
}

/** True when the row above the line at `i` has a checkbox. A long answer typed on that row runs on over the lines below it. */
function underCheckbox(body: string[], i: number, col: number): boolean {
  let row = i - 1;
  while (row > 0 && indentOf(body[row]!) > col) row--;
  return CHECKBOX_ROW.test((body[row] ?? '').slice(col));
}

/** Note the window edge a row marks: the list goes on past it, by an amount it doesn't give. */
function noteEdge(more: TuiModal['more'], line: string, glyphCol: number): void {
  if (line[glyphCol] === '↑') more.above = Math.max(more.above, 1);
  else more.below = Math.max(more.below, 1);
  more.uncounted = true;
}

/**
 * The rows of `/rewind`'s list of prompts that are entries, out of every line
 * drawn in the rows' column.
 *
 * Each prompt there takes two lines, both in that column: the prompt, and
 * under it what going back would do to the code.
 *
 *       reply with just the number 4
 *       No code changes
 *     ❯ Use the Edit tool to append the line 'tail' to a.txt
 *       a.txt +1
 *       (current)
 *
 * Read as five rows, every second button was a line nothing can select, and
 * the cursor was counted twice as far from each prompt as it is, so the walk
 * to a prompt ended on another one. The second lines say too many things to
 * tell by their text (`a.txt +1 -1`, `3 files changed +10 -2`, `Code changes
 * unknown`, `No code restore`), so they are told by position: the list draws
 * whole entries, the first line of one is its prompt, and only `(current)`,
 * which is always last, has no second line.
 *
 * Null when that puts the cursor on a second line, which means the list was
 * not drawn the way this reads it.
 */
function foldRewindRows(body: string[], indexes: number[], cursor: number, col: number): number[] | null {
  const entries: number[] = [];
  for (let k = 0; k < indexes.length; k++) {
    entries.push(indexes[k]!);
    if (!REWIND_CURRENT.test(body[indexes[k]!]!.slice(col).trim())) k++;
  }
  return entries.includes(cursor) ? entries : null;
}

/**
 * The dialog's selectable rows, found from the cursor outwards.
 *
 * Claude does not number them consistently — `/model` draws `❯ 1. Default`,
 * the trust dialog draws a bare `❯ No, exit` — so a pattern keyed on the
 * number misses the dialogs that matter most. What every list does share is
 * layout: the rows are the run of lines whose text starts in the same column
 * as the cursor's own label, and nothing else on the screen lines up there.
 * Walking out from the cursor until that alignment breaks picks up the rows
 * and stops at the blurb above and the footer below.
 */
function extractOptions(
  body: string[],
  width: number,
): {
  options: ModalOption[];
  highlighted: number;
  more: TuiModal['more'];
  rows: Set<number>;
  list: BodySpan | null;
} {
  const more: TuiModal['more'] = { above: 0, below: 0 };
  const none = { options: [], highlighted: -1, more, rows: new Set<number>(), list: null };

  const cursor = body.findIndex((l) => CURSOR_ROW.test(l));
  if (cursor < 0) return none;
  const match = CURSOR_ROW.exec(body[cursor])!;
  const glyphCol = match[1].length;
  // On a list's `Next` row the glyph is where it always is and the text is
  // not: the rows' column is still the one their numbers are in.
  const onAdvance = ADVANCE_ROW.test(match[3].trim()) && match[2].length === 1 + NUMBER_WIDTH
    && underCheckbox(body, cursor, glyphCol + 2);
  const labelCol = onAdvance ? glyphCol + 2 : glyphCol + 1 + match[2].length;
  const roleOf = (i: number): ReturnType<typeof rowRole> => (
    isAdvanceRow(body, i, labelCol) ? 'row' : rowRole(body[i], labelCol, glyphCol)
  );

  let indexes: number[] = [];
  // The list's first line, which is its `↑ 2 more` when it has one.
  let start = cursor;
  for (let i = cursor - 1; i >= 0; i--) {
    const role = roleOf(i);
    if (role === 'end') break;
    if (role === 'row' || role === 'edge') indexes.unshift(i);
    if (role === 'edge') noteEdge(more, body[i], glyphCol);
    if (role === 'more') more.above = Number(MORE_ROWS.exec(body[i])![2]);
    if (role !== 'skip') start = i;
  }
  indexes.push(cursor);
  // Where this walk stops is where the list ends: what hangs under its last
  // row still belongs to that row.
  let stop = cursor + 1;
  for (; stop < body.length; stop++) {
    const role = roleOf(stop);
    if (role === 'end') break;
    if (role === 'row' || role === 'edge') indexes.push(stop);
    if (role === 'edge') noteEdge(more, body[stop], glyphCol);
    if (role === 'more') more.below = Number(MORE_ROWS.exec(body[stop])![2]);
  }

  // `/rewind` numbers its second screen, the choices, and not its first, the
  // prompts — and only the first draws two lines to a row.
  const paired = REWIND_TITLE.test(body[0] ?? '')
    && !indexes.some((i) => ROW_NUMBER.test(body[i].slice(labelCol)));
  if (paired) {
    const entries = foldRewindRows(body, indexes, cursor, labelCol);
    if (!entries) return none;
    indexes = entries;
  }
  // However many rows sit above it is where the cursor is — the arrow walk
  // counts rows, not screen lines, and the two differ wherever a description
  // or a rule sits between them.
  const highlighted = indexes.indexOf(cursor);

  const options: ModalOption[] = [];
  const rows = new Set<number>();
  indexes.forEach((i, k) => {
    rows.add(i);
    const text = (i === cursor ? match[3] : body[i].slice(labelCol)).trim();
    const numbered = ROW_NUMBER.exec(text);
    const own = numbered ? numbered[2] : text;
    const under = body.slice(i + 1, indexes[k + 1] ?? stop)
      .filter((l) => !RULE.test(l) && !MORE_ROWS.test(l) && !LIST_HEADING.test(l));
    const detail = collapse(under.join(' '));
    options.push({
      ...(numbered ? { number: Number(numbered[1]) } : {}),
      label: clip(own, MAX_LABEL),
      // A rewind entry's second line is never the rest of its first, however
      // close to the edge a long prompt was cut.
      ...(paired
        ? { text: collapse(own), ...(detail ? { detail } : {}) }
        : readRow(body[i], own, under, width)),
      index: options.length,
    });
  });
  return { options, highlighted, more, rows, list: { start, end: stop - 1 } };
}

/** A run of body rows, first and last inclusive. */
interface BodySpan {
  start: number;
  end: number;
}

/**
 * A row's full text, and what the dialog says about it.
 *
 * `under` is whatever hangs beneath the row before the next one: the rest of
 * a label claude wrapped at the edge, then any description — auto writes a
 * sentence under each choice. `/model` puts its description beside the row
 * instead, a wide gap away, which is what splitting on a run of spaces finds.
 */
function readRow(
  row: string, own: string, under: string[], width: number,
): { text: string; detail?: string } {
  let text = own;
  let last = row;
  let n = 0;
  while (n < under.length && wrapsOnto(last, under[n], width)) {
    text += ` ${under[n].trim()}`;
    last = under[n++];
  }
  const [label, ...beside] = text.trim().split(/\s{2,}/);
  const detail = collapse([...beside, ...under.slice(n)].join(' '));
  return { text: collapse(label), ...(detail ? { detail } : {}) };
}

/** The dialog's text field and what it shows, when it draws one. See {@link FIELD_TOP}. */
function readField(body: string[], rows: ReadonlySet<number>, hints: ModalKeyHint[]): TuiModal['field'] {
  for (let i = 0; i + 2 < body.length; i++) {
    if (!FIELD_TOP.test(body[i]) || !FIELD_BOTTOM.test(body[i + 2])) continue;
    const row = FIELD_ROW.exec(body[i + 1]);
    if (row) return { value: row[1].trim() };
  }
  const bare = bareFieldRow(body, rows, hints);
  return bare === -1 ? undefined : { value: bareValue(body[bare]) };
}

/** Which row is a text field drawn without a box, or -1. */
function bareFieldRow(body: string[], rows: ReadonlySet<number>, hints: ModalKeyHint[]): number {
  const search = body.findIndex((line, i) => !rows.has(i) && BARE_SEARCH.test(line));
  if (search !== -1) return search;
  let last = body.length - 1;
  while (last >= 0 && rows.has(last)) last--;
  const takesText = hints.some((h) => h.key.toLowerCase() === 'enter' && TYPES_IN.test(h.action));
  return takesText && last !== -1 && BARE_FIELD.test(body[last]) ? last : -1;
}

function bareValue(row: string): string {
  return (BARE_FIELD.exec(row) ?? BARE_SEARCH.exec(row))?.[1]?.trim() ?? '';
}

/**
 * Read the body into what a chat can show, in the order claude drew it.
 *
 * Blank rows split it into parts, as they split the dialog on screen, and so
 * does any change between prose and drawn content — a Bash prompt's command
 * sits straight under its title, with nothing but its gutter to set it off.
 */
function readParts(
  body: string[], gaps: boolean[], styles: string[], list: BodySpan | null, width: number, field = -1,
): ModalPart[] {
  type Open = { kind: 'text' | 'verbatim'; lines: string[]; gapBefore: boolean; drawnBold: boolean[] };
  const parts: (Open | Exclude<ModalPart, { kind: 'text' }>)[] = [];
  let open: Open | null = null;
  let fenced = false;

  for (let i = 0; i < body.length; i++) {
    const line = body[i];
    if (list && i >= list.start && i <= list.end) {
      if (i === list.start) parts.push({ kind: 'options', gapBefore: gaps[i] });
      open = null;
      continue;
    }
    // What a field holds reads as quoted, with a box round it or without.
    if (i === field) {
      parts.push({ kind: 'verbatim', lines: [bareValue(line)], gapBefore: gaps[i] });
      open = null;
      continue;
    }
    if (FENCE.test(line)) {
      fenced = !fenced;
      open = null;
      continue;
    }
    // A box's borders are drawing. What's inside it reads as quoted, like a
    // command in its gutter: the box's sides are that same bar.
    if (RULE.test(line) || FIELD_TOP.test(line) || FIELD_BOTTOM.test(line)) {
      open = null;
      continue;
    }

    const gutter = fenced ? null : GUTTER.exec(line);
    const kind = fenced || gutter ? 'verbatim' : 'text';
    if (open?.kind === 'verbatim' && kind === 'verbatim' && gaps[i]) {
      // A blank row inside drawn content is part of the content.
      open.lines.push('');
    } else if (!open || open.kind !== kind || gaps[i]) {
      open = { kind, lines: [], gapBefore: gaps[i], drawnBold: [] };
      parts.push(open);
    }
    open.lines.push(gutter ? gutter[1].replace(/\s*│$/u, '') : line);
    if (kind === 'text') open.drawnBold.push(drawnBold(line, styles[i] ?? ''));
  }

  // The dialog's own prose sits at one indent; what it quotes — a one-line
  // command, a URL — is indented under it. Only the prose gets rejoined: a
  // command whose last row ends near the edge would otherwise swallow the
  // description under it, and show the user a command they aren't approving.
  const base = Math.min(...parts.flatMap((p) => (p.kind === 'text' ? p.lines.map(indentOf) : [])));

  return parts.map((part) => {
    if (part.kind === 'options') return part;
    const { kind, gapBefore } = part;
    if (kind === 'verbatim') return { kind, lines: dedent(part.lines), gapBefore };
    return { kind, gapBefore, ...unwrap(part.lines, 'drawnBold' in part ? part.drawnBold : [], width, base) };
  });
}

/** True when every character of the row is in bold. */
function drawnBold(line: string, style: string): boolean {
  return style !== '' && [...line.matchAll(/\S/g)].every(({ index }) => style[index] === BOLD);
}

/**
 * Undo claude's wraps at the terminal edge. It breaks prose where the width
 * runs out, and a phone then wraps both halves again, stranding the odd word
 * on a line of its own. A row carries on into the next exactly when the next
 * one's first word would not have fitted on it. That goes for prose at the
 * dialog's own indent, and for an entry of a list ({@link BULLET}).
 */
function unwrap(
  lines: string[], drawnBold: boolean[], width: number, indent: number,
): { lines: string[]; bold?: number[] } {
  const out: { text: string; bold: boolean }[] = [];
  lines.forEach((line, i) => {
    const above = lines[i - 1];
    const prose = above !== undefined && indentOf(line) === indent && indentOf(above) === indent;
    const entry = above !== undefined && BULLET.test(above) && indentOf(line) < indentOf(above);
    const last = out.at(-1);
    if (last && (prose || entry) && wrapsOnto(above, line, width)) {
      last.text += ` ${line.trim()}`;
      last.bold &&= drawnBold[i] ?? false;
    } else {
      out.push({ text: line.trim(), bold: drawnBold[i] ?? false });
    }
  });
  const bold = out.flatMap((line, n) => (line.bold ? [n] : []));
  return { lines: out.map((line) => line.text), ...(bold.length > 0 ? { bold } : {}) };
}

function indentOf(line: string): number {
  return line.search(/\S/);
}

/** True when claude broke `row` at the edge and `next` is the rest of it. */
function wrapsOnto(row: string, next: string, width: number): boolean {
  const word = next.trim().split(/\s/, 1)[0];
  return row.length + 1 + word.length > width - WRAP_SLACK;
}

/** Strip the indentation every line shares — the dialog's, not the content's. */
function dedent(lines: string[]): string[] {
  const depth = Math.min(...lines.filter((l) => l.trim()).map(indentOf));
  return Number.isFinite(depth) ? lines.map((l) => l.slice(depth)) : lines;
}

/**
 * The keystrokes that answer `modal` with the option at `index`.
 *
 * Arrow keys rather than the row's digit: not every dialog numbers its rows,
 * and the ones that do don't all take the number as a hotkey, whereas ↑/↓ move
 * the cursor in all of them. Moving is also checkable — the caller re-reads the
 * screen and confirms the glyph landed on the intended row before committing —
 * where a digit is a blind press.
 *
 * Returns null when the cursor's position is unknown, since every step from an
 * unknown start is a guess.
 */
export function arrowsTo(modal: TuiModal, index: number): string[] | null {
  if (modal.highlighted < 0) return null;
  if (index < 0 || index >= modal.options.length) return null;
  const distance = index - modal.highlighted;
  return Array.from({ length: Math.abs(distance) }, () => (distance > 0 ? '\x1b[B' : '\x1b[A'));
}

/**
 * The byte a footer hint's key sends. Null for keys that don't answer the
 * dialog, which are no use as a button.
 *
 * Tab is one of those, though claude's footers name it. A permission prompt's
 * `Tab to amend` turns the highlighted row into a text field — `Yes, and tell
 * Claude what to do next` — and waits for a note there, which a button cannot
 * type. Pressing it only ever changed the dialog without closing it, and the
 * turn then failed on a dialog that was still open.
 */
export function keystrokeFor(key: string): string | null {
  if (/^Enter/.test(key)) return '\r';
  if (key === 'Esc') return '\x1b';
  if (key === 'Space') return ' ';
  if (/^[a-z]$/.test(key)) return key;
  // `↓ to select`, under a dialog's tabs, is the one way into its list: there
  // is no cursor on any row until it is pressed, so no row can be offered.
  // Its opposite, `↑ to tabs`, is no use as a button. What it leads to is
  // ←/→, and a tab's own button makes that whole trip.
  if (key === '↓') return '\x1b[B';
  // ↑/↓, ←/→ and / are navigation or search affordances, not answers.
  return null;
}
