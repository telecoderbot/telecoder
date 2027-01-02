/**
 * Scrape Claude Code's "prompt suggestion" ghost text from the rendered
 * xterm buffer.
 *
 * Claude Code predicts the next prompt after each turn and renders it as ghost
 * text inside the input box, about a second after the turn's end. It does so
 * by default (measured on 2.1.358), unless the user's settings have
 * `promptSuggestionEnabled: false`; `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=1`
 * goes over that. The user would press Tab to accept; we scrape it and offer it
 * as a button in Telegram, and in the message box of the web app.
 *
 * Detection approach:
 *   The live input box always renders as three consecutive rows:
 *     ─────────────── (top border, U+2500 run)
 *     ❯ <content>     (prompt row, may be empty / have a suggestion)
 *     ─────────────── (bottom border)
 *   Walking bottom-up for that signature uniquely identifies the live box
 *   (vs. earlier `❯ ` rows belonging to submitted prompts that have
 *   scrolled into the conversation history).
 *
 *   Within the prompt row, anything past col 2 is either typed input, the
 *   suggestion ghost text, or claude's deterministic placeholder
 *   ("Try \"how does X work?\""). Typed input isn't dim and the other two are:
 *   a prompt the bot is typing, or one an early Esc put back in the box, is no
 *   suggestion. The placeholder is told apart by its prefix.
 */

import type headless from '@xterm/headless';

const PLACEHOLDER_PREFIXES = ['Try '] as const;
// U+2500 BOX DRAWINGS LIGHT HORIZONTAL — Claude Code uses this run for the
// input box top/bottom borders.
const BORDER_CHAR = '─';

function isBorderRow(line: headless.IBufferLine): boolean {
  // The border is a long run of U+2500; check the first ~10 cells.
  for (let c = 0; c < Math.min(10, line.length); c++) {
    const cell = line.getCell(c);
    if (!cell) return false;
    if (cell.getChars() !== BORDER_CHAR) return false;
  }
  return true;
}

/** Whether the row starts with ghost text. Its first cell can be drawn as the cursor instead. */
function isGhostText(line: headless.IBufferLine): boolean {
  return [2, 3].some((c) => !!line.getCell(c)?.isDim());
}

function readPromptRowText(line: headless.IBufferLine): string {
  let text = '';
  for (let c = 2; c < line.length; c++) {
    const cell = line.getCell(c);
    if (!cell) break;
    const ch = cell.getChars();
    text += ch === '' || ch == null ? ' ' : ch;
  }
  return text.replace(/\s+$/u, '');
}

/**
 * Return the ghost-text prompt suggestion currently rendered in the input
 * box, or null when none is present (input is empty, holds typed text, or
 * what's shown is the deterministic placeholder).
 */
export function scrapePromptSuggestion(xterm: headless.Terminal): string | null {
  const buf = xterm.buffer.active;
  for (let i = buf.length - 1; i >= 1; i--) {
    const line = buf.getLine(i);
    if (!line) continue;
    const cell0 = line.getCell(0);
    if (!cell0 || cell0.getChars() !== '❯') continue;

    // The live input box sits between two U+2500 border rows. Earlier `❯ `
    // rows in the conversation history (submitted prompts) won't satisfy
    // this — they're bare lines with no surrounding borders.
    const above = buf.getLine(i - 1);
    const below = buf.getLine(i + 1);
    if (!above || !below) continue;
    if (!isBorderRow(above) || !isBorderRow(below)) continue;

    const text = readPromptRowText(line);
    if (!text || !isGhostText(line)) return null;
    if (PLACEHOLDER_PREFIXES.some((p) => text.startsWith(p))) return null;
    return text;
  }
  return null;
}
