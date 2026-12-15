import { describe, it, expect } from 'vitest';
import {
  clearPresses,
  hasInputBox,
  inputBoxHolds,
  inputBoxPastePlaceholders,
  inputBoxText,
  isGenerating,
  newPastePlaceholder,
  pastePlaceholderIds,
  pastePlaceholders,
  replyFromScreen,
  screenSignature,
} from '../../src/claude/tui-state.js';

const SEP = '─'.repeat(120);

/**
 * The renders below are copied from a live 120x40 pty running claude through
 * a `sleep 25` tool call — the footer's hint is the only part that moves
 * between the working and settled states.
 */
const working = [
  '● I\'ll run that command.',
  SEP,
  '❯ ',
  SEP,
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← for agents     ● high · /effort',
  '                                                                                                  /rc',
].join('\n');

const settled = [
  '● Done — it printed done.',
  SEP,
  '❯ ',
  SEP,
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents                        ● high · /effort',
  '                                                                                                  /rc',
].join('\n');

/** A tool the model backgrounded keeps running, but the turn itself is over. */
const backgroundShell = [
  '● Backgrounded the shell.',
  SEP,
  '❯ ',
  SEP,
  '  ⏵⏵ bypass permissions on · 1 shell · ← for agents · ↓ to manage                                 /rc',
].join('\n');

describe('isGenerating', () => {
  it('reads the interrupt hint as a turn in flight', () => {
    expect(isGenerating(working)).toBe(true);
  });

  it('is false once the hint clears', () => {
    expect(isGenerating(settled)).toBe(false);
  });

  it('is false while only a backgrounded shell is left running', () => {
    expect(isGenerating(backgroundShell)).toBe(false);
  });

  it('reads a live spinner above the input box as a turn in flight', () => {
    expect(isGenerating([
      '✶ Percolating… (29s)',
      '  ⎿  Tip: run /code-review ultra to review your current branch.',
      SEP,
      '❯ ',
      SEP,
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents                                /rc',
    ].join('\n'))).toBe(true);
  });

  // Rows from a live 120x40 pty running claude 2.1.280. While its Stop hook
  // runs, as at the end of every turn, the spinner says so.
  it.each([
    '* Percolating… (12s · ↓ 1.2k tokens)',
    '✶ Improvising… (1m 3s · ↓ 56 tokens)',
    '· Inferring… (running Stop hook · 0s · ↓ 2 tokens)',
  ])('reads a live spinner above the input box as a turn in flight: %s', (spinner) => {
    expect(isGenerating([
      '● All set.',
      '',
      spinner,
      SEP,
      '❯ ',
      SEP,
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents                                /rc',
    ].join('\n'))).toBe(true);
  });

  it('does not read the completed-turn timer as a turn in flight', () => {
    expect(isGenerating([
      '● All set.',
      '✻ Brewed for 3m 5s',
      SEP,
      '❯ ',
      SEP,
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents                                /rc',
    ].join('\n'))).toBe(false);
  });

  it('does not take an assistant message quoting the hint as chrome', () => {
    expect(isGenerating([
      '● The footer shows `esc to interrupt` while a turn is running.',
      SEP,
      '❯ ',
      SEP,
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents                                /rc',
    ].join('\n'))).toBe(false);
  });

  it('ignores an interrupt hint scrolled up into the transcript', () => {
    const scrolled = [
      'esc to interrupt',
      ...Array.from({ length: 10 }, (_, i) => `● line ${i}`),
      SEP,
      '❯ ',
      SEP,
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents                                /rc',
    ].join('\n');
    expect(isGenerating(scrolled)).toBe(false);
  });
});

describe('replyFromScreen', () => {
  // Screen shape from a live 120x40 pty with a background agent running.
  const box = [SEP, '❯ ', SEP, '  ⏵⏵ auto mode on (shift+tab to cycle) · ↓ to manage'];
  const panel = ['  ● main', '  ◯ general-purpose  Run the checks                 3s · ↓ 23.1k tokens'];

  it('does not take the subagent panel for the reply', () => {
    const screen = ['● launched.', '✻ Waiting for 1 background agent to finish', ...box, ...panel].join('\n');
    expect(replyFromScreen(screen)).toBe('launched.');
  });

  it('returns nothing when only the panel has a bullet', () => {
    const screen = ['❯ start it', ...box, ...panel].join('\n');
    expect(replyFromScreen(screen)).toBe('');
  });

  it('keeps every row of a multi-line reply', () => {
    const screen = ['● First row', '  second row', '', '  third row', '✻ Brewed for 3s', ...box].join('\n');
    expect(replyFromScreen(screen)).toBe('First row\n  second row\n\n  third row');
  });

  it.each([
    ['a tool call', '● Bash(true)'],
    ['a tool call cut off by wrapping', '● Bash(python3 -c "import time; time.sl'],
    ['calls collapsed into one row', '● Read 1 file (ctrl+o to expand)'],
    ['collapsed calls still running', '● Reading 1 file… (ctrl+o to expand)'],
    ['an agent notice', '● Agent "Run the checks" finished · 4s'],
  ])('returns nothing when the turn ended on %s', (_name, row) => {
    const screen = ['● An earlier answer.', '❯ next question', row, '  ⎿  (No content)', '✻ Brewed for 3s', ...box].join('\n');
    expect(replyFromScreen(screen)).toBe('');
  });

  it('does not return an earlier reply when the latest prompt has no answer', () => {
    const screen = ['● An earlier answer.', '❯ next question', ...box].join('\n');
    expect(replyFromScreen(screen)).toBe('');
  });

  it('keeps a reply that merely mentions a call', () => {
    const screen = ['● Bash(true) exited cleanly.', ...box].join('\n');
    expect(replyFromScreen(screen)).toBe('Bash(true) exited cleanly.');
  });

  it('keeps a one-word reply', () => {
    expect(replyFromScreen(['● pineapple', ...box, ...panel].join('\n'))).toBe('pineapple');
  });

  // Claude draws a table in box drawing, and its rows open with `│ ` as an
  // input box's side border does.
  it('keeps a table and the text after it', () => {
    const table = [
      '  ┌───────┬────────┐',
      '  │ Step  │ Status │',
      '  ├───────┼────────┤',
      '  │ build │ ok     │',
      '  ├───────┼────────┤',
      '  │ test  │ failed │',
      '  └───────┴────────┘',
    ];
    const reply = ['● Here are the results:', '', ...table, '', '  The test step needs a look.'];
    const screen = [...reply, '✻ Brewed for 3s', ...box].join('\n');
    expect(replyFromScreen(screen)).toBe(reply.join('\n').slice('● '.length));
  });

  it('keeps a table of one column that opens the reply', () => {
    const reply = ['● ┌──────┐', '  │ only │', '  └──────┘', '', '  Done.'];
    expect(replyFromScreen([...reply, ...box].join('\n'))).toBe(reply.join('\n').slice('● '.length));
  });

  // While the turn runs, the spinner sits between the reply and the input box,
  // in any of its frames.
  it.each([
    '✢ Percolating… (4s · ↓ 120 tokens)',
    '* Percolating… (4s · ↓ 120 tokens)',
    '✶ Percolating… (4s · ↓ 120 tokens)',
    '✽ Percolating… (4s · ↓ 120 tokens)',
    '· Percolating… (4s · ↓ 120 tokens)',
    '✶ Improvising… (1m 3s · ↓ 56 tokens)',
    '· Inferring… (running Stop hook · 0s · ↓ 2 tokens)',
  ])('stops at the live spinner: %s', (spinner) => {
    const screen = ['● The first part of the answer.', '', spinner, ...box].join('\n');
    expect(replyFromScreen(screen)).toBe('The first part of the answer.');
  });

  // A running call's `●` blinks. These are the moments it is off.
  it('stops at calls after the text while their bullets are off', () => {
    const screen = [
      '● The package has two scripts.',
      '  Both run the build.',
      '',
      '  Reading 1 file… (ctrl+o to expand)',
      '  ⎿  package.json',
      '',
      '  Bash(echo done)',
      '  ⎿  Running…',
      '',
      '✢ Percolating… (6s · ↓ 210 tokens)',
      ...box,
    ].join('\n');
    expect(replyFromScreen(screen)).toBe('The package has two scripts.\n  Both run the build.');
  });

  it('leaves out the row of a call whose bullet is off', () => {
    const screen = ['● Running the check now.', '', '  Bash(npm test)', '  ⎿  Running…', ...box].join('\n');
    expect(replyFromScreen(screen)).toBe('Running the check now.');
  });

  it('stops at an input box with side borders', () => {
    const sideBordered = ['╭──────────────────╮', '│ ❯ typed text     │', '╰──────────────────╯'];
    expect(replyFromScreen(['● Done.', ...sideBordered].join('\n'))).toBe('Done.');
  });
});

describe('screenSignature', () => {
  it('is unchanged when only the spinner timer ticks', () => {
    const at = (secs: number) => [
      '● Reading file…',
      `✶ Percolating… (${secs}s)`,
      SEP,
      '❯ ',
    ].join('\n');
    expect(screenSignature(at(29))).toBe(screenSignature(at(30)));
  });

  it.each([
    [(secs: number) => `✶ Improvising… (1m ${secs}s · ↓ 56 tokens)`],
    [(secs: number) => `· Inferring… (running Stop hook · ${secs}s · ↓ 2 tokens)`],
  ])('is unchanged when only the spinner timer ticks, past a minute or waiting on a hook', (spinner) => {
    const at = (secs: number) => ['● All set.', spinner(secs), SEP, '❯ '].join('\n');
    expect(screenSignature(at(3))).toBe(screenSignature(at(4)));
  });

  // Rows as a live 120x40 pty draws them, from the moment a subagent starts.
  it.each([
    ['  ◯ general-purpose  Run the checks                 0s', '  ◯ general-purpose  Run the checks                 1s'],
    ['  ◯ general-purpose  Run the checks                 0s', '  ◯ general-purpose  Run the checks                 0s · ↑ 5 tokens'],
    ['  ◯ general-purpose  Run the checks                 3s · ↓ 23.1k tokens', '  ◯ general-purpose  Run the checks                 3s · ↓ 23.3k tokens'],
    ['  ◯ fork  Applying refinements to messages.test.ts  21m 57s · ↓ 486.9k tokens', '  ◯ fork  Comparing fixture against version 5 trace  23m 13s · ↓ 487.1k tokens'],
  ])('is unchanged when a running subagent\'s row updates: %s', (before, after) => {
    const at = (row: string) => [
      '✻ Waiting for 1 background agent to finish',
      SEP,
      '❯ ',
      SEP,
      '  ⏵⏵ auto mode on · 1 shell · ↓ to manage',
      '  ● main',
      row,
    ].join('\n');
    expect(screenSignature(at(before))).toBe(screenSignature(at(after)));
  });

  it('still sees transcript rows that end in a duration', () => {
    const before = ['● Reading file…', '❯ '].join('\n');
    const after = ['● Reading file…', '● Agent "Run the checks" finished · 4s', '❯ '].join('\n');
    expect(screenSignature(before)).not.toBe(screenSignature(after));
  });

  it('changes when the transcript does', () => {
    const before = ['● Reading file…', '✶ Percolating… (29s)', '❯ '].join('\n');
    const after = ['● Reading file…', '● Writing file…', '✶ Percolating… (29s)', '❯ '].join('\n');
    expect(screenSignature(before)).not.toBe(screenSignature(after));
  });

  it('ignores trailing whitespace the TUI pads rows with', () => {
    expect(screenSignature('❯   \n')).toBe(screenSignature('❯\n'));
  });

  // Frames of a live 130x50 pty on claude 2.1.332, about 0.6 seconds apart for
  // as long as the permission dialog under the row stayed open.
  it.each([
    ['● Reading 1 file… (ctrl+o to expand)', '  Reading 1 file… (ctrl+o to expand)'],
    ['● Searching for 2 patterns… (ctrl+o to expand)', '  Searching for 2 patterns… (ctrl+o to expand)'],
    ['● Bash(npm test)', '  Bash(npm test)'],
  ])('is unchanged when a call\'s bullet blinks: %s', (on, off) => {
    const at = (row: string) => [
      '❯ count the bytes',
      row,
      '  ⎿  $ tail -n 2 /var/log/app.log | wc -c',
      SEP,
      ' Bash command',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. No',
      ' Esc to cancel · Tab to amend',
    ].join('\n');
    expect(screenSignature(at(on))).toBe(screenSignature(at(off)));
  });

  it('still sees a bullet of Claude\'s text come and go', () => {
    expect(screenSignature('● All set.\n❯ ')).not.toBe(screenSignature('  All set.\n❯ '));
  });
});

/**
 * Overlay renders copied from a live 120x40 pty. Each is a real screen that
 * a bare `includes('❯')` reads as an open prompt, because the highlighted option
 * carries the same glyph the input box does.
 */
const modelOverlay = [
  '  ▝▝ ▝▝    /tmp/tc-nav-8FA7',
  '❯ /model',
  SEP,
  '  Select model',
  '  Switch between Claude models. Your pick becomes the default for new sessions.',
  '  ❯ 1. Default (recommended) ✔  Opus 5 with 1M context · Best for everyday, complex tasks',
  '    2. Opus (1M context)        Opus 5 with 1M context · Best for everyday, complex tasks',
  '    3. Fable                    Fable 5.1 · Most capable for your hardest tasks',
  '  Enter to set as default · s to use this session only · Esc to cancel',
].join('\n');

const tasksOverlay = [
  '✻ Cogitated for 1s · done 9:11 PM',
  '❯ /tasks',
  SEP,
  '  Background',
  '  No tasks currently running',
  '  ↑/↓ to select · Enter to view · Esc to close',
].join('\n');

const configOverlay = [
  '    Verbose output                             false',
  '    Default permission mode                    Manual',
  '  ↓ 22 more below',
  '  Type to filter · Enter/↓ to select · ↑ to tabs · Esc to clear',
].join('\n');

describe('hasInputBox', () => {
  it('accepts the box fenced by its two rules', () => {
    expect(hasInputBox(settled)).toBe(true);
  });

  it('accepts it mid-turn, when the footer carries the interrupt hint', () => {
    expect(hasInputBox(working)).toBe(true);
  });

  it('accepts the side-bordered render', () => {
    expect(hasInputBox('│ ❯ typed text                    │')).toBe(true);
  });

  it('rejects a select list whose highlighted option carries the glyph', () => {
    expect(modelOverlay.includes('❯')).toBe(true); // what we used to go on
    expect(hasInputBox(modelOverlay)).toBe(false);
  });

  it('rejects an overlay drawn under a single seam rule', () => {
    expect(tasksOverlay.includes('❯')).toBe(true);
    expect(hasInputBox(tasksOverlay)).toBe(false);
  });

  it('rejects a scrolled list with no rule near the bottom at all', () => {
    expect(hasInputBox(configOverlay)).toBe(false);
  });

  it('rejects a startup screen that has not drawn its box yet', () => {
    expect(hasInputBox('● Loading conversation…')).toBe(false);
  });

  it('ignores an input box scrolled up above an overlay', () => {
    // The box is real, but it is behind the overlay — a prompt written now
    // lands in the list, not the editor.
    expect(hasInputBox([
      SEP,
      '❯ ',
      SEP,
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents',
      '❯ /model',
      SEP,
      '  Select model',
      '  ❯ 1. Default (recommended) ✔',
      '    2. Opus (1M context)',
      '    3. Fable',
      '    4. Sonnet',
      '    5. Haiku',
      '  Enter to set as default · Esc to cancel',
    ].join('\n'))).toBe(false);
  });

  it('is not fooled by a model quoting rules in its reply', () => {
    expect(hasInputBox([
      '● The box renders as:',
      '●   ──────────────────────',
      '●   ❯ your prompt',
      '●   ──────────────────────',
      '  Enter to confirm · Esc to cancel',
    ].join('\n'))).toBe(false);
  });
});

/**
 * Copied from a live 120x40 pty on 2.1.330. A session with a name has it drawn
 * into the right end of the box's top border: after `/rename`, and after a
 * plan is approved, which names the session for the plan.
 */
describe('the input box of a session that has a name', () => {
  const named = (name: string) => `${'─'.repeat(120 - name.length - 3)} ${name} ─`;
  /** A name too long for the row: cut off, and no rule left but the last dash. */
  const crowded = ' a very long session name that goes on and on — with ── dashes, ünïcode 日本語 and more words to pass one hundred and… ─';
  const footer = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';
  const boxUnder = (top: string, typed = '') => [
    '● I created hello.txt in the working directory with the word hi in it.',
    '✻ Churned for 8s · done 7:03 PM',
    top,
    `❯ ${typed}`,
    SEP,
    footer,
  ].join('\n');

  it.each([
    ['a plan gave', named('create-hello-file')],
    ['/rename gave', named('probe-name')],
    ['of one letter', named('x')],
    ['too long for the row', crowded],
  ])('is found under a name %s', (_what, top) => {
    expect(top.length).toBeLessThanOrEqual(120);
    expect(hasInputBox(boxUnder(top))).toBe(true);
    expect(inputBoxText(boxUnder(top, 'half a prompt'))).toBe(`❯ half a prompt\n${SEP}\n${footer}`);
    expect(inputBoxHolds(boxUnder(top, 'half a prompt'), 'half a prompt')).toBe(true);
  });

  it('does not put the named border in the reply read from the screen', () => {
    expect(replyFromScreen(boxUnder(named('create-hello-file'))))
      .toBe('I created hello.txt in the working directory with the word hi in it.');
    expect(replyFromScreen(boxUnder(crowded)))
      .toBe('I created hello.txt in the working directory with the word hi in it.');
  });

  it('is still not found under an overlay, which draws its own rule below the named one', () => {
    expect(hasInputBox([
      '❯ /model',
      named('probe-name'),
      SEP,
      '  Select model',
      '  ❯ 5.  Haiku 5.5 ✔            Fastest for quick answers',
      '    ▸   More models',
      '  s to use this session only · Enter to save · Esc to cancel',
    ].join('\n'))).toBe(false);
  });

  it('is not made out of prose that ends in a dash above a submitted prompt', () => {
    expect(hasInputBox([
      '● The two options are yes and no ─',
      '❯ which one then',
      '● Yes.',
      '  Enter to confirm · Esc to cancel',
    ].join('\n'))).toBe(false);
  });
});

/**
 * The renders below are copied from a live 120x40 pty. Claude's editor drops a
 * pasted block that runs past 800 characters or two newlines and draws a
 * placeholder for it, so a photo-upload prompt — eleven lines of note plus the
 * staged image path — is never on screen as the text we wrote.
 */
describe('the input box in shell mode', () => {
  // Copied from a live 120x40 pty on 2.1.326, after pasting `!echo LIVE_A > a.txt`
  // and before Enter: the `!` takes the glyph's place and stands apart.
  const shellBox = (...rows: string[]) => [
    '● pong',
    SEP,
    ...rows,
    SEP,
    '  ! for shell mode                                                        ctrl+y to paste deleted text',
  ].join('\n');

  it('reads the command out of the box', () => {
    const screen = shellBox('! echo LIVE_A > a.txt');
    expect(inputBoxText(screen)).toContain('echo LIVE_A > a.txt');
    // The prompt as we pasted it has no space after the `!`.
    expect(inputBoxHolds(screen, '!echo LIVE_A > a.txt')).toBe(true);
  });

  it('reads a command of more than one row', () => {
    const screen = shellBox('! echo PROBE_C > c.txt', '  echo PROBE_C2 > c2.txt');
    expect(inputBoxHolds(screen, '!echo PROBE_C > c.txt')).toBe(true);
  });

  it('sees a collapsed paste waiting in it', () => {
    const screen = shellBox('! [Pasted text #4 +6 lines]');
    expect(inputBoxPastePlaceholders(screen)).toEqual([{ id: 4, lines: 6 }]);
  });

  it('does not find a command the box does not hold', () => {
    expect(inputBoxHolds(shellBox('! echo LIVE_A > a.txt'), '!rm -rf build')).toBe(false);
  });

  it('does not take a command already run for the box', () => {
    // The transcript draws a finished one on a `!` row too, with no rule on it.
    const screen = [
      '! echo LIVE_A > a.txt',
      '  ⎿  (Bash completed with no output)',
      SEP,
      '❯ ',
      SEP,
      '  ⏵⏵ auto mode on (shift+tab to cycle)',
    ].join('\n');
    expect(inputBoxText(screen)).not.toContain('LIVE_A');
    expect(inputBoxHolds(screen, '!echo LIVE_A > a.txt')).toBe(false);
  });

  it('is not a box to paste a prompt into', () => {
    // Whatever lands in it runs as a command, so readiness says no.
    expect(hasInputBox(shellBox('! '))).toBe(false);
    expect(hasInputBox(shellBox('! echo LIVE_A > a.txt'))).toBe(false);
  });
});

describe('pastePlaceholders', () => {
  it('reads the id and line count of a collapsed paste', () => {
    expect(pastePlaceholders([
      SEP,
      '❯ [Pasted text #2 +10 lines]',
      SEP,
    ].join('\n'))).toEqual([{ id: 2, lines: 10 }]);
  });

  it('counts a paste with no newlines as zero lines', () => {
    // Over 800 characters but on one line: claude drops the "+N lines" half.
    expect(pastePlaceholders('❯ [Pasted text #1]')).toEqual([{ id: 1, lines: 0 }]);
  });

  it('finds stale frames in the scrollback as well as the live box', () => {
    // Submitting expands a placeholder back to its text, so the two above are
    // frames of the box that scrolled off rather than transcript entries —
    // which is exactly why a caller has to compare ids rather than trust a hit.
    expect(pastePlaceholders([
      '❯ [Pasted text #1 +10 lines]',
      '❯ [Pasted text #2 +5 lines]',
      '● Done.',
      SEP,
      '❯ [Pasted text #3 +10 lines]',
      SEP,
    ].join('\n'))).toEqual([
      { id: 1, lines: 10 },
      { id: 2, lines: 5 },
      { id: 3, lines: 10 },
    ]);
  });

  it('finds nothing on a screen with no pastes', () => {
    expect(pastePlaceholders(settled)).toEqual([]);
  });
});

describe('inputBoxPastePlaceholders', () => {
  it('takes the paste waiting in the box, not the ones already sent', () => {
    expect(inputBoxPastePlaceholders([
      '❯ [Pasted text #1 +10 lines]',
      '● Sure — that image is a screenshot of a stack trace.',
      SEP,
      '❯ [Pasted text #2 +10 lines]',
      SEP,
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents',
    ].join('\n'))).toEqual([{ id: 2, lines: 10 }]);
  });

  it('is empty once the prompt has left the box', () => {
    // #1 is the frame the box scrolled off, not a prompt waiting to be sent.
    expect(inputBoxPastePlaceholders([
      '❯ [Pasted text #1 +10 lines]',
      '● Sure — that image is a screenshot of a stack trace.',
      SEP,
      '❯ ',
      SEP,
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents',
    ].join('\n'))).toEqual([]);
  });

  it('does not read a scrolled-off frame above a short transcript as unsent', () => {
    // The whole screen fits in any window counted from the bottom, so only the
    // ❯ row itself separates the editor from what has already gone out.
    expect(inputBoxPastePlaceholders([
      '❯ [Pasted text #1 +10 lines]',
      '● Sure — that image is a screenshot of a stack trace.',
      SEP,
      '❯ ',
      SEP,
    ].join('\n'))).toEqual([]);
  });

  it('keeps a wrapped input that spills below the ❯ row', () => {
    expect(inputBoxPastePlaceholders([
      SEP,
      '❯ have a look at [Pasted text #4 +10 lines] and also at',
      '  [Pasted text #5 +12 lines] before you answer',
      SEP,
    ].join('\n'))).toEqual([{ id: 4, lines: 10 }, { id: 5, lines: 12 }]);
  });

  it('finds nothing while an overlay has replaced the box', () => {
    // The list marks its highlighted option with the box's own glyph, so the
    // rows that have to be rejected here are `❯` rows — an overlay carrying no
    // glyph at all would pass without proving anything. What separates them is
    // the rule above the box, which neither an option row nor the command that
    // opened the overlay has.
    expect(inputBoxPastePlaceholders([
      '  [Pasted text #1 +10 lines]',
      '❯ /model',
      SEP,
      '  Select model',
      '  ❯ 1. Default (recommended) ✔  Opus 5',
      '    2. Opus (1M context)',
      '  Enter to set as default · Esc to cancel',
    ].join('\n'))).toEqual([]);
  });
});

describe('newPastePlaceholder', () => {
  // The screen TeleCoder 4 logged when a photo upload gave up. The staged
  // prompt went in with 10 newlines; claude pulled the /tmp image path out
  // into a chip and drew what was left as "+7 lines".
  const failureScreen = [
    '─────────────────────────────────────────',
    '❯  [Image #7] [Image #8][Pasted text #9 +7 lines]',
    '─────────────────────────────────────────',
    '  paste again to expand      Ctrl+Y to paste deleted text',
  ].join('\n');

  it('claims a placeholder whose line count does not match what was written', () => {
    const before = pastePlaceholderIds('❯  [Image #7] [Image #8]');
    expect(newPastePlaceholder(before, failureScreen)).toEqual({ id: 9, lines: 7 });
  });

  it('ignores a placeholder that was already on screen', () => {
    const before = pastePlaceholderIds(failureScreen);
    expect(newPastePlaceholder(before, failureScreen)).toBeUndefined();
  });

  it('picks the new placeholder when an old one is still drawn', () => {
    const before = pastePlaceholderIds('❯  [Pasted text #3 +4 lines]');
    const after = '❯  [Pasted text #3 +4 lines] [Pasted text #4 +9 lines]';
    expect(newPastePlaceholder(before, after)).toEqual({ id: 4, lines: 9 });
  });

  it('treats an empty screen as having nothing known', () => {
    expect(pastePlaceholderIds('').size).toBe(0);
    expect(newPastePlaceholder(new Set(), failureScreen)).toEqual({ id: 9, lines: 7 });
  });
});

describe('clearPresses', () => {
  // The pty provider's INPUT_BOX_COLS: on a live 120-column pty a 115-character
  // row fits and a 117-character one wraps.
  const BOX = 115;

  /**
   * Rows claude's editor fills with `line`: greedy word wrap, the space at a
   * break dropped, a word longer than a row broken across rows.
   */
  function wrappedRows(line: string, width: number): number {
    let rows = 1;
    let used = 0;
    for (const word of line.split(' ')) {
      let rest = word.length;
      if (used > 0 && used + 1 + rest > width) { rows++; used = 0; }
      else if (used > 0) used++;
      while (used + rest > width) { rest -= width - used; rows++; used = 0; }
      used += rest;
    }
    return rows;
  }

  /** One press per row, plus one for each line break a press lands on. */
  function pressesNeeded(prompt: string, width: number): number {
    const lines = prompt.split('\n');
    return lines.reduce((sum, line) => sum + wrappedRows(line, width), 0) + lines.length - 1;
  }

  it('covers the prompt one press left three copies of', () => {
    // Measured on a live pty: two rows, so two presses.
    const prompt = "I'm about to submit https://boards.corp.example.org/t/03-14-publish-the-next-release-summary-listing-of-changes-v110-p do a final check";
    expect(pressesNeeded(prompt, BOX)).toBe(2);
    expect(clearPresses(prompt, BOX)).toBeGreaterThanOrEqual(2);
  });

  it('covers a wrapped prompt with line breaks', () => {
    // Measured on a live pty: four rows and two line breaks took six presses.
    const prompt = [
      'line one of a multi-line message that is long enough to wrap around the one hundred and twenty column input box xx yy',
      'second line',
      'third https://boards.corp.example.org/t/03-14-publish-the-next-release-summary-listing-of-changes-v110-p end',
    ].join('\n');
    expect(pressesNeeded(prompt, BOX)).toBe(6);
    expect(clearPresses(prompt, BOX)).toBeGreaterThanOrEqual(6);
  });

  it('covers any prompt claude draws in full, however its words fall', () => {
    // Claude draws a paste of up to 800 characters and two line breaks as
    // text; anything bigger becomes a one-row placeholder. Words of every
    // length, including longer than a row, are what make wrapping wasteful.
    let seed = 7;
    const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    for (let trial = 0; trial < 2000; trial++) {
      const lines: string[] = [];
      for (let l = 0, n = 1 + random(3); l < n; l++) {
        const words: string[] = [];
        for (let w = 0, count = random(12); w < count; w++) words.push('x'.repeat(1 + random(BOX * 1.5)));
        lines.push(words.join(' '));
      }
      const prompt = lines.join('\n').slice(0, 800);
      expect(clearPresses(prompt, BOX)).toBeGreaterThanOrEqual(pressesNeeded(prompt, BOX));
    }
  });

  it('stays small for a short prompt', () => {
    expect(clearPresses('push', BOX)).toBeLessThanOrEqual(3);
  });

  it('caps a prompt claude would collapse anyway', () => {
    expect(clearPresses('x'.repeat(50_000), BOX)).toBe(64);
  });
});

/**
 * `/config` typed into the box, off a live 120x40 pty running claude 2.1.326
 * on a machine whose plugins add commands with "config" in their names. The
 * menu of matches takes the footer's place and runs to ten rows, which puts
 * the box above the rows the reader looks at.
 */
const RULE_120 = '─'.repeat(120);
const longCommandMenu = [
  ' ▝▝   ▝▝   /tmp/probe',
  RULE_120,
  '❯ /config',
  RULE_120,
  '  ❯ /config                           Open settings',
  '    /update-config                    Change settings: hooks, permissions, environment variables',
  '    /context-mode:upgrade             (context-mode) Update context-mode from GitHub and fix hooks/settings. Pulls',
  '                                      latest, builds, installs, updates npm global, configures hooks. Trigger: /conte…',
  '    /doctor                           Health-check your setup and fix issues: installation, unused extensions,',
  '                                      duplicated or bloated memory files, slow hooks, updates, permissions',
  '    /import                           Import config from another AI coding agent',
  '    /usage-credits                    Configure usage credits or request them from your admin when you hit a limit',
  '    /hooks                            View hook configurations for tool events',
  '    /sandbox                          ◯ sandbox disabled (⏎ to configure)',
].join('\n');

describe('the input box above a long command menu', () => {
  it('is still found, and holds the command typed into it', () => {
    expect(inputBoxText(longCommandMenu)).toBe('❯ /config');
    expect(inputBoxHolds(longCommandMenu, '/config')).toBe(true);
    expect(inputBoxHolds(longCommandMenu, '/doctor')).toBe(false);
  });

  it('is not looked for above anything but a command menu', () => {
    // A box from an earlier frame, with a dialog drawn under it: typing there
    // would be keys pressed at the dialog.
    const dialogUnderOldBox = [
      RULE_120, '❯ /config', RULE_120,
      '  Settings', '  ❯ Auto-compact   on', '    Show tips      on', '    Verbose output off', '    Fast mode      off',
      '    Thinking mode  on', '    Reduce motion  off', '    Artifacts      on', '    Session recap  on',
      '    Show turn duration on', '  Enter to select · Esc to close',
    ].join('\n');
    expect(inputBoxText(dialogUnderOldBox)).toBeUndefined();
  });
});

describe('the input box above the menu of a command typed by its alias', () => {
  // Off a live 2.1.326 pty. The menu's one row is marked, sits right under the
  // box's closing rule, and names the command, not what was typed.
  const aliasMenu = [
    '● ok',
    RULE_120,
    '❯ /allowed-tools',
    RULE_120,
    '  ❯ /permissions (allowed-tools)      Manage allow and deny tool permission rules',
  ].join('\n');

  it('is the box, not the menu row under it', () => {
    expect(inputBoxText(aliasMenu)!.split('\n')[0]).toBe('❯ /allowed-tools');
    expect(inputBoxHolds(aliasMenu, '/allowed-tools')).toBe(true);
  });

  it('still reads a box whose own text looks like a menu row', () => {
    const box = [RULE_120, '❯ /config', RULE_120, '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\n');
    expect(inputBoxText(box)!.split('\n')[0]).toBe('❯ /config');
  });
});

/**
 * Off a live 2.1.345 pty, from the log of the failure it fixes. A prompt of
 * two lines and 700 characters is drawn in full, not as a placeholder, and
 * wraps over eight rows: the box's top border is above the bottom ten.
 */
describe('an input box taller than the rows read for it', () => {
  const RULE_100 = '─'.repeat(100);
  const typed = [
    '❯ > use AI to spot possible issues',
    "  where did you get this info from actually? I rather not put it like that on my resume. G2i also wants the",
    "  developer's personal opinion / taste, and they don't necessarily encourage using AI to find the issues, they only",
    '  clearly say that using AI is not allowed for writing the findings. Maybe you can look up some info about the job',
    '  online, to see how they talk about it. maybe that contains some more valuable info also. I would actually also like',
    '  to maybe process that opinion / taste thing in one of the achievements. And maybe in the story we can also say that',
    '  G2i looks for experienced senior / staff / principle level engineers to get a personal view from an experienced dev',
    '  or something',
  ];
  const screen = [
    ' ▐▛███▛█   Claude Code v2.1.345',
    '▝▜██████▀  Opus 5.5 with high effort · Claude Ultra',
    ' ▝▝   ▝▝   ~/dev/sjs-ops',
    RULE_100,
    ...typed,
    RULE_100,
    '  ⏵⏵ auto mode on (shift+tab to cycle)                                                          ctrl+g to edit in Nvim',
  ].join('\n');

  it('is found, and holds the prompt', () => {
    expect(inputBoxText(screen)!.split('\n')[0]).toBe(typed[0]);
    expect(inputBoxHolds(screen, '> use AI to spot possibl')).toBe(true);
    expect(hasInputBox(screen)).toBe(true);
  });

  it('does not count with a dialog drawn under it', () => {
    const dialogUnder = [
      RULE_100, ...typed, RULE_100,
      '  Select model', '  ❯ 1. Default (recommended) ✔', '    2. Opus', '  Enter to set as default · Esc to cancel',
    ].join('\n');
    expect(inputBoxText(dialogUnder)).toBeUndefined();
    expect(hasInputBox(dialogUnder)).toBe(false);
  });

  it('is not made of a submitted prompt in the transcript', () => {
    const transcript = [
      ...typed, '', '● Sure.', RULE_100, '❯ ', RULE_100, '  ⏵⏵ auto mode on (shift+tab to cycle)',
    ].join('\n');
    expect(inputBoxText(transcript)!.split('\n')[0]).toBe('❯ ');
  });
});
