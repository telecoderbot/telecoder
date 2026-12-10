/**
 * Reading Claude Code's /btw panel, on screens taken from claude 2.1.332 at
 * 120x40 (btw-panel.ts). The panel's blank rows are part of the shape: a first
 * reader built on screens with them filtered out found no panel at all.
 */

import { describe, it, expect } from 'vitest';
import { btwCommand, readOsc52, scrapeBtwPanel } from '../../src/claude/btw-panel.js';

const RULE = '─'.repeat(120);
const BOX = [RULE, '❯ ', RULE, '  ⏵⏵ auto mode on                                                                                   ◐ medium · /effort'];
const TURN = [
  '❯ My favourite colour is teal. Run python3 slow.py 25 in the foreground, then reply DONE.',
  '',
  '● Bash(python3 slow.py 25)',
  '  ⎿  Running…',
  '',
  '✻ Whisking… (4s · ↓ 105 tokens)',
  '',
];

const screen = (...rows: string[][]) => rows.flat().join('\n');

describe('scrapeBtwPanel', () => {
  it('sees the panel while the answer is on its way', () => {
    const panel = scrapeBtwPanel(screen(TURN, [
      '  /btw what is my favourite colour?',
      '',
      '    ✻ Answering…',
      '',
      '  Esc to close',
      '',
    ], BOX));
    expect(panel).toEqual({ answering: true, canCopy: false, scrolls: false, text: '' });
  });

  it('reads an answer that fits, under a running turn', () => {
    const panel = scrapeBtwPanel(screen(TURN, [
      '  /btw what is my favourite colour? answer in **bold**',
      '',
      '    Teal',
      '',
      '  c to copy · f to fork · Esc to close',
      '',
    ], BOX));
    expect(panel).toEqual({ answering: false, canCopy: true, scrolls: false, text: 'Teal' });
  });

  it('keeps the rows of a paragraph, without their indent', () => {
    const panel = scrapeBtwPanel(screen([
      '  /btw write a 4 sentence paragraph about lemons',
      '    Lemons are bright yellow citrus fruits that have been cultivated for thousands of years, likely originating in Asia',
      '    before spreading across the Mediterranean and beyond.',
      '',
      '      - indented further',
      '',
      '  c to copy · f to fork · Esc to close',
      '',
    ], BOX));
    expect(panel?.text).toBe(
      'Lemons are bright yellow citrus fruits that have been cultivated for thousands of years, likely originating in Asia\n'
      + 'before spreading across the Mediterranean and beyond.\n'
      + '\n'
      + '  - indented further',
    );
  });

  it('says when the answer scrolls, and takes the last question of the history', () => {
    const panel = scrapeBtwPanel(screen([
      '  /btw what is my favourite fruit?',
      '  /btw list 60 fruits, numbered, one per line, then the word END',
      '    1. Apple',
      '    2. Banana',
      '',
      '  ↑/↓ to scroll · ⇧←/→ to browse · c to copy · f to fork · x to clear history · Esc to close',
      '',
    ], BOX));
    expect(panel).toEqual({ answering: false, canCopy: true, scrolls: true, text: '1. Apple\n2. Banana' });
  });

  it('still counts the panel once its answer is copied', () => {
    const panel = scrapeBtwPanel(screen([
      '  /btw q',
      '    a',
      '  Copied to clipboard · f to fork · Esc to close',
    ], BOX));
    expect(panel?.canCopy).toBe(true);
  });

  it('sees a panel with a history, answering at the bottom of the screen with no box', () => {
    const panel = scrapeBtwPanel(screen([
      '● FINISHED',
      '',
      '✻ Baked for 33s · done 11:24 AM',
      '',
      '❯ /btw list 45 fruits, numbered, one per line, then the word END',
      '',
      '  /btw what is my favourite colour? answer in **bold**, one word',
      '  /btw list 45 fruits, numbered, one per line, then the word END',
      '',
      '    ✢ Answering…',
      '',
      '  ⇧←/→ to browse · x to clear history · Esc to close',
      '',
    ]));
    expect(panel).toEqual({ answering: true, canCopy: false, scrolls: false, text: '' });
  });

  it('reads the panel with its footer right on the box, too', () => {
    expect(scrapeBtwPanel(screen(['  /btw q', '    a', '  c to copy · f to fork · Esc to close'], BOX))?.text).toBe('a');
  });

  it('finds no panel on a plain turn, a dialog, or a reply that ends in the same words', () => {
    expect(scrapeBtwPanel(screen(TURN, BOX))).toBeNull();
    expect(scrapeBtwPanel(screen(TURN, [RULE, ' Bash command', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel']))).toBeNull();
    // The reply's head sits at column 0, where no row of the panel does.
    expect(scrapeBtwPanel(screen([
      '● The /btw panel says:',
      '  c to copy · f to fork · Esc to close',
      '',
    ], BOX))).toBeNull();
    // The footer without a question over it.
    expect(scrapeBtwPanel(screen(['  Esc to close'], BOX))).toBeNull();
  });
});

describe('readOsc52', () => {
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

  it('decodes the copy Claude Code writes, ended with BEL or ST', () => {
    expect(readOsc52(`x\x1b]52;c;${b64('**Teal**')}\x07\r\x1b[2C`)).toBe('**Teal**');
    expect(readOsc52(`\x1b]52;c;${b64('- 🍋 lemon\n- lime')}\x1b\\`)).toBe('- 🍋 lemon\n- lime');
  });

  it('waits for the whole sequence', () => {
    expect(readOsc52('')).toBeNull();
    expect(readOsc52(`\x1b]52;c;${b64('half')}`)).toBeNull();
  });
});

describe('btwCommand', () => {
  it('puts the question on one line', () => {
    expect(btwCommand('  what about\n\nthe   tests? ')).toBe('/btw what about the tests?');
  });
});
