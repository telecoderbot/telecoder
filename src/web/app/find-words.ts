/**
 * Finding a quote in a reply as it is drawn.
 *
 * The quote comes from the markdown, and from Haiku, so its asterisks,
 * backticks and spaces aren't in the page, or not the same ones. Only the
 * letters and digits are compared.
 */

const WORD_CHARACTER = /[\p{L}\p{N}]/u;
/** What has letters or digits in the markdown and isn't in the text: a link's address, and the number of a list item. */
const NOT_SHOWN = /\]\([^)\s]*\)|^\s*\d+[.)]\s/g;
/** Less than this could be anywhere. */
const MIN_CHARACTERS = 4;

/** The letters and digits of a text, and where in it each of them is. */
function lettersOf(text: string): { letters: string; at: number[] } {
  let letters = '';
  const at: number[] = [];
  let index = 0;
  for (const character of text) {
    if (WORD_CHARACTER.test(character)) {
      letters += character;
      for (let i = 0; i < character.length; i++) at.push(index + i);
    }
    index += character.length;
  }
  return { letters, at };
}

/** Where a text has these words for the last time, with the punctuation that ends them. */
export function findWords(text: string, words: string): { start: number; end: number } | undefined {
  const wanted = lettersOf(words.replace(NOT_SHOWN, '')).letters;
  if (wanted.length < MIN_CHARACTERS) return undefined;
  const { letters, at } = lettersOf(text);
  const found = letters.lastIndexOf(wanted);
  if (found === -1) return undefined;
  const start = at[found]!;
  let end = at[found + wanted.length - 1]! + 1;
  while (end < text.length && /[^\s\p{L}\p{N}]/u.test(text[end]!)) end++;
  return { start, end };
}

/** The same in an element of the page. */
export function rangeOf(element: Element, words: string): Range | undefined {
  const found = findWords(element.textContent ?? '', words);
  if (!found) return undefined;
  const range = document.createRange();
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let before = 0;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const after = before + node.length;
    if (found.start >= before && found.start < after) range.setStart(node, found.start - before);
    if (found.end <= after) {
      range.setEnd(node, found.end - before);
      return range;
    }
    before = after;
  }
  return undefined;
}
