/**
 * Claude Code's own `/btw`, read off the screen of the chat's claude.
 *
 * `/btw` is an `immediate` command: typed while a turn runs, it doesn't queue
 * behind it. It answers from the conversation as it stands, with no tools, in a
 * panel drawn between the transcript and the input box, and the turn carries on
 * underneath. Measured on 2.1.332 at 120x40, blank rows and all:
 *
 *       /btw what is my favourite colour?
 *
 *         ✻ Answering…
 *
 *       Esc to close
 *
 *     ──────────────────────────────────────────
 *     ❯
 *
 * and once the answer is in:
 *
 *       /btw what is my favourite colour?
 *
 *         Teal
 *
 *       c to copy · f to fork · Esc to close
 *
 *     ──────────────────────────────────────────
 *
 * With earlier side questions to browse, the panel lists them over the new
 * one, and while it answers it can fill the bottom of the screen with no input
 * box drawn under it.
 *
 * An answer taller than the panel scrolls inside it, and the footer grows
 * `↑/↓ to scroll · ⇧←/→ to browse · … · x to clear history`. So the screen
 * holds all of a short answer and the top of a long one, drawn rather than in
 * Markdown. `c` has Claude Code copy the whole answer, as the model wrote it,
 * and a terminal hears of that as an OSC 52 clipboard write on the pty's
 * output: that is where the bot takes the answer from, and the screen is the
 * fallback. Esc closes the panel; it interrupts nothing while the panel is up.
 *
 * Nothing of a side question is written to the session log.
 */

/** What the panel shows, or null when none is open. */
export interface BtwPanel {
  /** The spinner is still up: no answer yet. */
  answering: boolean;
  /** The answer is in and `c` copies it. */
  canCopy: boolean;
  /** The answer is taller than the panel, so `text` is only its top. */
  scrolls: boolean;
  /** The panel's answer as drawn, unindented. Empty while answering. */
  text: string;
}

/** The panel's footer: its own key hints, always ending with this one (`esc` since 2.1.345). */
const FOOTER_RE = /^ {2}(?:\S.* · )?[Ee]sc to close\s*$/;
/** The input box's top edge, which the footer sits on, a blank row between. */
const BOX_RULE_RE = /^─{10,}\s*$/;
/** The question the panel answers, echoed as its first row. */
const QUESTION_RE = /^ {2}\/btw\b/;
/** The spinner row while the answer is on its way: a glyph, then the word. */
const ANSWERING_RE = /^\s+\S\s+Answering…/;
/** How far the answer is indented under its question. */
const ANSWER_INDENT = 4;
/** Blank rows allowed between the footer and the input box. */
const FOOTER_GAP = 2;

/**
 * The `/btw` panel on `screenText`, or null. It is the footer just above the
 * input box, or at the bottom of the screen, under a `/btw` question row, with
 * every row between them indented as the panel draws them: the transcript's
 * own rows start at column 0.
 */
export function scrapeBtwPanel(screenText: string): BtwPanel | null {
  const lines = screenText.split('\n');
  let footer = -1;
  // Taller, with earlier questions to browse, it can take the bottom of the
  // screen while it answers, with no input box under it.
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last--;
  if (last >= 0 && FOOTER_RE.test(lines[last])) footer = last;
  for (let i = lines.length - 1; i > 0 && footer < 0; i--) {
    if (!BOX_RULE_RE.test(lines[i])) continue;
    for (let j = i - 1; j >= 0 && j >= i - 1 - FOOTER_GAP; j--) {
      if (FOOTER_RE.test(lines[j])) { footer = j; break; }
      if (lines[j].trim()) break;
    }
  }
  if (footer < 0) return null;

  let question = -1;
  for (let i = footer - 1; i >= 0; i--) {
    if (QUESTION_RE.test(lines[i])) {
      question = i;
      break;
    }
    if (/^\S/.test(lines[i])) break;
  }
  if (question < 0) return null;

  const hints = lines[footer];
  const body = lines.slice(question + 1, footer);
  const answering = body.some((l) => ANSWERING_RE.test(l));
  return {
    answering,
    canCopy: /\bc to copy\b|Copied to clipboard/.test(hints),
    scrolls: /to scroll\b/.test(hints),
    text: answering ? '' : unindent(body),
  };
}

function unindent(rows: string[]): string {
  const out = rows.map((r) => {
    const lead = r.length - r.trimStart().length;
    return r.slice(Math.min(lead, ANSWER_INDENT)).trimEnd();
  });
  while (out.length && !out[0]) out.shift();
  while (out.length && !out[out.length - 1]) out.pop();
  return out.join('\n');
}

/**
 * The text of the first OSC 52 clipboard write in `output`, or null when it
 * holds none yet. `ESC ] 52 ; <targets> ; <base64> BEL`, or ST for BEL.
 */
export function readOsc52(output: string): string | null {
  const m = /\x1b\]52;[a-z0-9]*;([A-Za-z0-9+/=]*)(?:\x07|\x1b\\)/.exec(output);
  if (!m) return null;
  return Buffer.from(m[1], 'base64').toString('utf8');
}

/**
 * What to type for a question: one line, since Enter is what runs it and a
 * newline in a paste would be the box's, not the question's.
 */
export function btwCommand(question: string): string {
  return `/btw ${question.replace(/\s+/g, ' ').trim()}`;
}
