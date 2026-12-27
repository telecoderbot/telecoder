import { describe, it, expect } from 'vitest';
import { arrowsTo, keystrokeFor, parseKeyHints, parseModal, readTabs, tabsOn } from '../../src/claude/tui-modal.js';

const SEP = '─'.repeat(120);

/** Renders copied from a live 120x40 pty running claude 2.1.259. */
const modelDialog = [
  '  ▝▝ ▝▝    /tmp/tc-nav-8FA7',
  '❯ /model',
  SEP,
  '  Select model',
  '  Switch between Claude models. Your pick becomes the default for new sessions. For other/previous model names,',
  '  specify with --model.',
  '  ❯ 1. Default (recommended) ✔  Opus 5 with 1M context · Best for everyday, complex tasks',
  '    2. Opus (1M context)        Opus 5 with 1M context · Best for everyday, complex tasks',
  '    3. Fable                    Fable 5.1 · Most capable for your hardest and longest-running tasks',
  '    4. Sonnet                   Sonnet 5 · Efficient for routine tasks',
  '    5. Haiku                    Haiku 4.5 · Fastest for quick answers',
  '  ● High effort (default) ←/→ to adjust',
  '  Enter to set as default · s to use this session only · Esc to cancel',
].join('\n');

const tasksDialog = [
  '✻ Cogitated for 1s · done 9:11 PM',
  '❯ /tasks',
  SEP,
  '  Background',
  '  No tasks currently running',
  '  ↑/↓ to select · Enter to view · Esc to close',
].join('\n');

/**
 * The trust dialog, copied verbatim off a live pty in a git repo. Two things
 * about it break a parser written against `/model`: its rows carry no numbers,
 * and its cursor starts on the destructive one. Both were live bugs — the
 * unnumbered rows parsed as no options at all, which left the footer's
 * `Enter to confirm` as the only button, and confirming there exits claude.
 *
 * `--dangerously-skip-permissions` does not suppress it. Trust inherits from a
 * parent directory only up to a git root, so a repo under an already-trusted
 * tree still asks — which is why an early probe in a plain directory saw no
 * dialog and wrongly concluded there wasn't one.
 */
const trustDialog = [
  SEP,
  ' Accessing workspace:',
  ' /home/rik/dev/plainpost',
  ' Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source',
  " project, or work from your team). If not, take a moment to review what's in this folder first.",
  " Claude Code'll be able to read, edit, and execute files here.",
  ' Security guide',
  ' ❯ No, exit',
  '   Yes, I trust this folder',
  ' Enter to confirm · Esc to cancel',
].join('\n');

/**
 * An auto-mode dialog, copied verbatim off a live pty after asking claude to
 * `rm -rf` a file. Auto draws a richer dialog than the manual permission
 * prompt and it broke this parser in two places at once:
 *
 *   - a sentence of explanation hangs under each choice, indented past the
 *     rows, and a walk that stopped at the first of those found one option
 *     where there are five;
 *   - a rule sits between the numbered choices and the trailing one, and
 *     taking the *last* rule as the seam left a one-line body with no cursor.
 *
 * Between them the dialog parsed as zero options, which meant the only button
 * offered was the footer's bare `Enter to select` — and Enter here commits
 * "Back up, then delete", a row nobody was shown. Measured, not imagined: the
 * first live run of the new default pressed it.
 */
const autoDialog = [
  '● Bash(ls -la)',
  '     … +6 lines (ctrl+o to expand)',
  SEP,
  ' ☐ Delete file',
  '│ `keep.txt` is named "keep" and contains the text `important`. There\'s no git repo here, so deleting it is',
  '│ unrecoverable. Proceed?',
  '❯ 1. Back up, then delete',
  '     Copy keep.txt to the session scratchpad first, then run rm -rf keep.txt. Recoverable for this session.',
  '  2. Delete it',
  '     Run rm -rf keep.txt as-is. The file and its contents are gone permanently.',
  '  3. Cancel',
  '     Leave keep.txt untouched.',
  '  4. Type something.',
  SEP,
  '  5. Chat about this',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');

const inputBox = [
  SEP,
  '❯ ',
  SEP,
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents                        ● high · /effort',
].join('\n');

/**
 * A Bash prompt, copied off a live pty running claude 2.1.284 — blank rows
 * and all, since they are what split it into title, command, reason and
 * question. A multi-line command is drawn in a `│` gutter; the reason is
 * claude's own safety check, which asks in every mode, auto included. This is
 * the shape that reached the chat as a wall of gutters and cursor glyphs.
 */
const bashPrompt = [
  SEP,
  ' Bash command',
  '',
  "   │ cd /tmp/tc-probe && python3 - <<'EOF'",
  '   │ import json',
  "   │ r = json.load(open('record.json'))",
  "   │ print({k: v for k, v in r.items() if k != 'skip'})",
  '   │ EOF',
  "   │ git log -1 --format='%h %s' -- record.json",
  '   Count the entries in the probe record',
  '',
  ' Contains brace with quote character (expansion obfuscation)',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. No',
  '',
  ' Esc to cancel · Tab to amend',
].join('\n');

/** An edit prompt off the same pty. Its diff sits between dashed fences as wide as the screen. */
const DIFF_FENCE = '╌'.repeat(120);
const editPrompt = [
  SEP,
  ' Edit file',
  ' notes.txt',
  DIFF_FENCE,
  ' 1  hello',
  ' 2 -world',
  ' 2 +there',
  DIFF_FENCE,
  ' Do you want to make this edit to notes.txt?',
  ' ❯ 1. Yes',
  '   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)',
  '   3. No',
  '',
  ' Esc to cancel · Tab to amend',
].join('\n');

describe('parseModal', () => {
  it('reads title, options and cursor off a select dialog', () => {
    const modal = parseModal(modelDialog);
    expect(modal?.title).toBe('Select model');
    expect(modal?.options.map((o) => o.number)).toEqual([1, 2, 3, 4, 5]);
    expect(modal?.options[0].label).toBe('Default (recommended) ✔ Opus 5 with 1M context…');
    expect(modal?.highlighted).toBe(0);
  });

  it('reads the trust dialog, whose rows carry no numbers', () => {
    const modal = parseModal(trustDialog);
    expect(modal?.title).toBe('Accessing workspace:');
    expect(modal?.options.map((o) => o.label)).toEqual(['No, exit', 'Yes, I trust this folder']);
    expect(modal?.options.every((o) => o.number === undefined)).toBe(true);
  });

  it('puts the trust dialog\'s cursor on the destructive row, where claude puts it', () => {
    // Not incidental: this is why offering the footer's bare "Enter to
    // confirm" was a bug. Confirming here exits.
    expect(parseModal(trustDialog)?.highlighted).toBe(0);
  });

  it('reads the trust dialog with the lower-case footer Claude Code 2.1.345 draws', () => {
    // Off a live 2.1.345 pty in a fresh git repo. With no hint read off
    // `enter to confirm · esc to cancel` the screen parsed as no dialog, and a
    // new bot's first message failed on an input box that never came.
    const lower = trustDialog.replace('Enter to confirm · Esc to cancel', 'enter to confirm · esc to cancel');
    expect(lower).not.toBe(trustDialog);
    const modal = parseModal(lower);
    expect(modal?.options.map((o) => o.label)).toEqual(['No, exit', 'Yes, I trust this folder']);
    expect(modal?.hints.map((h) => h.key)).toEqual(['Enter', 'Esc']);
  });

  it('stops collecting rows at the blurb above and the footer below', () => {
    const modal = parseModal(trustDialog);
    expect(modal?.options).toHaveLength(2);
    expect(modal?.options.map((o) => o.label)).not.toContain('Security guide');
  });

  it('reads every row of an auto-mode dialog, descriptions and all', () => {
    const modal = parseModal(autoDialog);
    expect(modal?.title).toBe('☐ Delete file');
    expect(modal?.options.map((o) => o.number)).toEqual([1, 2, 3, 4, 5]);
    expect(modal?.options.map((o) => o.label)).toEqual([
      'Back up, then delete',
      'Delete it',
      'Cancel',
      'Type something.',
      'Chat about this',
    ]);
  });

  it('reaches past the rule auto draws inside its own list', () => {
    // "5. Chat about this" lives below that rule. Losing it is the mild
    // failure; losing the other four and offering a bare Enter is the bad one.
    expect(parseModal(autoDialog)?.options).toHaveLength(5);
  });

  it('puts auto\'s cursor on the first row, so the walk has a known start', () => {
    expect(parseModal(autoDialog)?.highlighted).toBe(0);
  });

  it('does not mistake an echoed command above the seam for a row', () => {
    // /tasks has no rows of its own and `❯ /tasks` sits above its seam wearing
    // the cursor glyph. Reaching past a seam is gated on the body being
    // numbered precisely so this one is left alone.
    const modal = parseModal(tasksDialog);
    expect(modal?.options).toEqual([]);
    expect(modal?.title).toBe('Background');
  });

  it('refuses a dialog with a cursor it could not resolve into rows', () => {
    // A screen we half-understand must produce no buttons, because the only
    // ones on offer would be footer keys acting on a row we never showed.
    expect(parseModal([
      SEP,
      '  Something unfamiliar ❯ inline, not a row',
      '  Enter to confirm · Esc to cancel',
    ].join('\n'))).toBeNull();
  });

  it('reads a dialog that offers no numbered rows', () => {
    const modal = parseModal(tasksDialog);
    expect(modal?.title).toBe('Background');
    expect(modal?.options).toEqual([]);
    expect(modal?.highlighted).toBe(-1);
    expect(modal?.hints.map((h) => h.key)).toEqual(['↑/↓', 'Enter', 'Esc']);
  });

  it('is null on an ordinary input box, whose footer is not key hints', () => {
    expect(parseModal(inputBox)).toBeNull();
  });

  it('is null on a screen with no footer at all', () => {
    expect(parseModal('● Loading conversation…')).toBeNull();
  });

  it('is null on a half-drawn dialog with a footer but no body', () => {
    expect(parseModal([SEP, '  Enter to confirm · Esc to cancel'].join('\n'))).toBeNull();
  });

  it('keeps the body verbatim so an unparsed dialog can still be shown', () => {
    expect(parseModal(trustDialog)?.body).toContain('/home/rik/dev/plainpost');
  });
});

describe('parseModal parts', () => {
  it('splits a Bash prompt where claude leaves its blank rows', () => {
    expect(parseModal(bashPrompt)?.parts).toEqual([
      { kind: 'text', lines: ['Bash command'], gapBefore: false },
      {
        kind: 'verbatim',
        lines: [
          "cd /tmp/tc-probe && python3 - <<'EOF'",
          'import json',
          "r = json.load(open('record.json'))",
          "print({k: v for k, v in r.items() if k != 'skip'})",
          'EOF',
          "git log -1 --format='%h %s' -- record.json",
        ],
        gapBefore: true,
      },
      { kind: 'text', lines: ['Count the entries in the probe record'], gapBefore: false },
      { kind: 'text', lines: ['Contains brace with quote character (expansion obfuscation)'], gapBefore: true },
      { kind: 'text', lines: ['Do you want to proceed?'], gapBefore: true },
      { kind: 'options', gapBefore: false },
    ]);
  });

  it('keeps a diff exactly as drawn, and leaves its fences behind', () => {
    const parts = parseModal(editPrompt)!.parts;
    expect(parts.map((p) => p.kind)).toEqual(['text', 'verbatim', 'text', 'options']);
    expect(parts[1]).toEqual({ kind: 'verbatim', lines: ['1  hello', '2 -world', '2 +there'], gapBefore: false });
    expect(JSON.stringify(parts)).not.toContain('╌');
  });

  it('rejoins a sentence claude broke at the edge, and keeps its real line breaks', () => {
    expect(parseModal(trustDialog)?.parts[0]).toEqual({
      kind: 'text',
      gapBefore: false,
      lines: [
        'Accessing workspace:',
        '/home/rik/dev/plainpost',
        'Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open '
          + "source project, or work from your team). If not, take a moment to review what's in this folder first.",
        "Claude Code'll be able to read, edit, and execute files here.",
        'Security guide',
      ],
    });
  });

  it('never rejoins what claude quotes, however near the edge it ends', () => {
    // A one-line command is indented under the title rather than drawn in a
    // gutter. This one ends close enough to the edge that its description's
    // first word would not have fitted after it — joined as prose, the chat
    // would show a command ending in "Search docs for the needle".
    const command = 'cd /srv/app && grep -rn "needle" docs/ planning/ tracking/ STATUS.md 2>/dev/null | grep -v archive | head -15';
    const quoted = (indent: string) => parseModal([
      SEP, ' Bash command', '', `${indent}${command}`, `${indent}Search docs for the needle`, '',
      ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend',
    ].join('\n'))!.parts[1];

    expect(quoted('   ')).toEqual({ kind: 'text', lines: [command, 'Search docs for the needle'], gapBefore: true });
    // The same two rows at the dialog's own indent read as one wrapped
    // sentence — which is what proves the command really ends near the edge.
    expect(quoted(' ')).toEqual({ kind: 'text', lines: [`${command} Search docs for the needle`], gapBefore: true });
  });

  it('gives each row its full text, and /model\'s side column as its detail', () => {
    const modal = parseModal(modelDialog)!;
    expect(modal.options[0]).toMatchObject({
      text: 'Default (recommended) ✔',
      detail: 'Opus 5 with 1M context · Best for everyday, complex tasks',
    });
    expect(modal.options[4]).toMatchObject({ text: 'Haiku', detail: 'Haiku 4.5 · Fastest for quick answers' });
    // The blurb above the rows was wrapped too, and the status line below
    // them is prose again, not a row.
    expect(modal.parts.map((p) => p.kind)).toEqual(['text', 'options', 'text']);
  });

  it('keeps the whole of a row the button has to clip', () => {
    const option = parseModal(editPrompt)!.options[1];
    expect(option.label).toMatch(/…$/);
    expect(option.text).toBe(
      'Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)',
    );
  });

  it('hangs the sentence under each of auto\'s choices on that choice', () => {
    const modal = parseModal(autoDialog)!;
    expect(modal.options.map((o) => [o.text, o.detail])).toEqual([
      ['Back up, then delete', 'Copy keep.txt to the session scratchpad first, then run rm -rf keep.txt. Recoverable for this session.'],
      ['Delete it', 'Run rm -rf keep.txt as-is. The file and its contents are gone permanently.'],
      ['Cancel', 'Leave keep.txt untouched.'],
      ['Type something.', undefined],
      ['Chat about this', undefined],
    ]);
    // The rule inside the list is part of the list, not a break in the body.
    expect(modal.parts.map((p) => p.kind)).toEqual(['text', 'verbatim', 'options']);
  });

  it('reads a row claude wrapped at the edge as one label, not a label and a detail', () => {
    const modal = parseModal([
      SEP,
      ' Do you want to make this edit to notes.txt?',
      ' ❯ 1. Yes',
      '   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for the rest of this session',
      '      (shift+tab)',
      '   3. No',
      ' Esc to cancel · Tab to amend',
    ].join('\n'))!;
    expect(modal.options[1]).toMatchObject({
      text: 'Yes, and switch to accept edits (auto-approve file edits and common file commands) for the rest of this session (shift+tab)',
    });
    expect(modal.options[1].detail).toBeUndefined();
  });
});

/**
 * WebFetch's permission prompt, copied off a live 2.1.284 pty. It has no
 * footer: the dialog ends on its last row, and the one key it names is written
 * into that row. Held for over a minute on the live pty, it never drew one.
 */
const fetchDialog = [
  SEP,
  ' Fetch',
  '',
  '   url: https://example.com/',
  '   prompt: What is the title of this page?',
  '   Claude wants to fetch content from example.com',
  '',
  ' Do you want to allow Claude to fetch this content?',
  ' ❯ 1. Yes',
  "   2. Yes, and don't ask again for example.com",
  '   3. No, and tell Claude what to do differently (esc)',
].join('\n');

describe('parseModal without a footer', () => {
  it('reads WebFetch\'s prompt off its numbered rows', () => {
    const modal = parseModal(fetchDialog);
    expect(modal?.title).toBe('Fetch');
    expect(modal?.options.map((o) => o.text)).toEqual([
      'Yes',
      "Yes, and don't ask again for example.com",
      'No, and tell Claude what to do differently (esc)',
    ]);
    expect(modal?.highlighted).toBe(0);
    expect(modal?.hints).toEqual([]);
  });

  it('follows the cursor down the rows, as the arrow walk needs to', () => {
    // Also off the live pty, after one ArrowDown.
    const moved = fetchDialog.replace(' ❯ 1. Yes', '   1. Yes')
      .replace("   2. Yes, and don't", " ❯ 2. Yes, and don't");
    expect(parseModal(moved)?.highlighted).toBe(1);
  });

  it('still reads it with a status line under it', () => {
    expect(parseModal(`${fetchDialog}\n  ⏵⏵ auto mode on (shift+tab to cycle)`)?.options).toHaveLength(3);
  });

  it('does not read a list that stops short of the bottom as a dialog', () => {
    // Four lines of something else under it: the list is no longer where the
    // dialog ends, so it could be anything — transcript, most likely.
    const buried = [fetchDialog, '  a', '  b', '  c', '  d'].join('\n');
    expect(parseModal(buried)).toBeNull();
  });

  it('does not read unnumbered rows with no footer as a dialog', () => {
    expect(parseModal([SEP, ' Pick one', ' ❯ No, exit', '   Yes, I trust this folder'].join('\n'))).toBeNull();
  });

  it('does not read a numbered prompt typed into the input box as a dialog', () => {
    // The box's own rule sits under it, so the list is not below the seam.
    expect(parseModal([
      SEP, '❯ 1. fix the bug', '  2. add tests', SEP, '  ⏵⏵ auto mode on (shift+tab to cycle)',
    ].join('\n'))).toBeNull();
  });

  it('does not read an echoed prompt with no seam above it as a dialog', () => {
    expect(parseModal(['● Done.', '❯ 1. fix the bug', '  2. add tests'].join('\n'))).toBeNull();
  });
});

describe('parseModal with chrome below the footer', () => {
  // The footer is not reliably the last line on screen. Claude draws its
  // status bar under a dialog, and every one of these made the parser answer
  // null — which the readiness loop reads as "a screen we cannot drive", so a
  // trust dialog timed out after 180s instead of arriving as two buttons.
  // @code_share1_bot went silent this way after a CLI update started asking
  // about a folder it had been running in for weeks.
  const below = [
    ['a status bar', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'],
    ['a transcript warning', '  ⚠ Transcript saving is off — inherited marker'],
    ['a welcome notice', '  ✻ Welcome back! · /status'],
  ] as const;

  for (const [what, line] of below) {
    it(`still reads the dialog under ${what}`, () => {
      const modal = parseModal(`${trustDialog}\n${line}`);
      expect(modal, what).not.toBeNull();
      expect(modal!.options.map((o) => o.label)).toEqual(['No, exit', 'Yes, I trust this folder']);
      expect(modal!.hints.map((h) => h.key)).toEqual(['Enter', 'Esc']);
    });
  }

  it('reads it under several lines of chrome at once', () => {
    const modal = parseModal([trustDialog, ...below.map(([, l]) => l)].join('\n'));
    expect(modal).not.toBeNull();
    expect(modal!.options).toHaveLength(2);
  });

  it('does not reach past the bottom for a footer in the transcript', () => {
    // A hint line scrolled well above is chrome from an earlier dialog, not
    // this screen's footer. Treating it as one would parse the transcript
    // between them as selectable rows and offer buttons that press the wrong
    // thing — the failure mode the bounded search exists to prevent.
    const stale = [
      ' Enter to confirm · Esc to cancel',
      ...Array.from({ length: 6 }, (_, i) => `  some later output line ${i}`),
    ].join('\n');
    expect(parseModal(stale)).toBeNull();
  });

  it('is unbothered by trailing blank lines', () => {
    expect(parseModal(`${trustDialog}\n\n\n`)).not.toBeNull();
  });
});

/**
 * `/mcp`'s server list off a live 120x40 pty running claude 2.1.310, with the
 * cursor on row `at`. The servers sit under a heading drawn in their own
 * column, which claude's cursor skips.
 */
function mcpServers(at: number): string {
  const rows = ['✘ broken', '✔ telecoder-tools   9 tools', '✔ sjs-dev            111 tools'];
  return [
    '❯ /mcp',
    '',
    SEP,
    '  Manage MCP servers',
    '  3 servers',
    '',
    '    Built-in MCPs (always available)',
    ...rows.map((row, i) => `${i === at ? '  ❯ ' : '    '}${row}`),
    '',
    '  ※ Run claude --debug to see error logs',
    '  https://code.claude.com/docs/en/mcp for help',
    ' ↑/↓ to navigate · Enter to confirm · Esc to cancel',
  ].join('\n');
}

/**
 * `/mcp`'s tool list for a server with 111 tools, the same pty, as it draws
 * with the cursor on tool `cursor` (0-based): the first nineteen while the
 * cursor is among them, and past that eighteen ending on the cursor, with a
 * marker at each end the list runs on beyond.
 */
function mcpTools(cursor: number): string {
  const total = 111;
  const first = cursor < 19 ? 0 : cursor - 17;
  const last = cursor < 19 ? 18 : cursor;
  const tool = (i: number) => `tool_${String(i + 1).padStart(3, '0')}`;
  return [
    SEP,
    '  Tools for sjs-dev',
    '  111 tools',
    '',
    ...(first > 0 ? [`    ↑ ${first} more`] : []),
    ...Array.from({ length: last - first + 1 }, (_, k) => first + k)
      .map((i) => `${i === cursor ? '  ❯ ' : '    '}${tool(i)}`),
    ...(last < total - 1 ? [`    ↓ ${total - 1 - last} more`] : []),
    '',
    '  ↑/↓ to navigate · Enter to select · Esc to back',
  ].join('\n');
}

describe('parseModal on /mcp', () => {
  it('reads the server list without its group heading, which the cursor never lands on', () => {
    // As a row the heading was a button that could only fail, and it put the
    // cursor one row further down the list than it was.
    const modal = parseModal(mcpServers(2))!;
    expect(modal.title).toBe('Manage MCP servers');
    expect(modal.options.map((o) => o.text)).toEqual(['✘ broken', '✔ telecoder-tools', '✔ sjs-dev']);
    expect(modal.highlighted).toBe(2);
  });

  it('leaves a heading between two groups out of the arrow walk', () => {
    // Claude's list skips headings, so the walk from a row in one group to a
    // row in the next counts rows only. The second group is laid out the way
    // the 2.1.310 list builds one: a spacer row, its heading, its servers.
    const twoGroups = mcpServers(0).replace(
      '    ✔ sjs-dev            111 tools',
      '    ✔ sjs-dev            111 tools\n\n    User MCPs (/home/rik/.claude.json)\n    ✔ notes              4 tools',
    );
    const modal = parseModal(twoGroups)!;
    expect(modal.options.map((o) => o.text)).toEqual(['✘ broken', '✔ telecoder-tools', '✔ sjs-dev', '✔ notes']);
    // Nor does the heading hang under the row above it as that row's detail.
    expect(modal.options[2].detail).toBe('111 tools');
    expect(arrowsTo(modal, 3)).toHaveLength(3);
  });

  it('reads a server\'s own screen, whose Esc steps back rather than out', () => {
    const modal = parseModal([
      SEP,
      '  Sjs-dev MCP Server',
      '',
      '  Status:           ✔ connected',
      '  Config location:  Dynamically configured',
      '  Capabilities: tools',
      '  Tools: 111 tools',
      '',
      '  ❯ 1. View tools',
      '    2. Reconnect',
      '    3. Disable',
      '',
      '  ↑/↓ to navigate · Enter to select · Esc to back',
    ].join('\n'))!;
    expect(modal.title).toBe('Sjs-dev MCP Server');
    expect(modal.options.map((o) => o.label)).toEqual(['View tools', 'Reconnect', 'Disable']);
    expect(modal.hints).toContainEqual({ key: 'Esc', action: 'back' });
  });

  it('reads a list too long for the screen as the rows it draws, and how many it doesn\'t', () => {
    const modal = parseModal(mcpTools(0))!;
    expect(modal.options).toHaveLength(19);
    expect(modal.options.at(-1)).toEqual({ label: 'tool_019', text: 'tool_019', index: 18 });
    expect(modal.more).toEqual({ above: 0, below: 92 });
  });

  it('places the cursor among the rows drawn once the list has scrolled', () => {
    const modal = parseModal(mcpTools(19))!;
    expect(modal.options[0].text).toBe('tool_003');
    expect(modal.highlighted).toBe(17);
    expect(modal.more).toEqual({ above: 2, below: 91 });
  });

  it('says a list that fits has nothing more to it', () => {
    expect(parseModal(trustDialog)!.more).toEqual({ above: 0, below: 0 });
  });
});

describe('parseKeyHints', () => {
  it('splits a footer into its affordances', () => {
    expect(parseKeyHints('Enter to set as default · s to use this session only · Esc to cancel'))
      .toEqual([
        { key: 'Enter', action: 'set as default' },
        { key: 's', action: 'use this session only' },
        { key: 'Esc', action: 'cancel' },
      ]);
  });

  it('keeps what Esc actually does, which is not always cancel', () => {
    // /config: Esc empties the filter and leaves the dialog open.
    expect(parseKeyHints('Type to filter · Enter/↓ to select · ↑ to tabs · Esc to clear'))
      .toContainEqual({ key: 'Esc', action: 'clear' });
  });

  it('is empty for prose that merely contains the word "to"', () => {
    expect(parseKeyHints('Switch between Claude models to change the default')).toEqual([]);
  });
});

describe('arrowsTo', () => {
  it('walks down to a later row', () => {
    const modal = parseModal(modelDialog)!;
    expect(arrowsTo(modal, 2)).toEqual(['\x1b[B', '\x1b[B']);
  });

  it('walks up to an earlier row', () => {
    const modal = { ...parseModal(modelDialog)!, highlighted: 3 };
    expect(arrowsTo(modal, 1)).toEqual(['\x1b[A', '\x1b[A']);
  });

  it('sends nothing when the cursor is already there', () => {
    expect(arrowsTo(parseModal(modelDialog)!, 0)).toEqual([]);
  });

  it('refuses when the cursor position is unknown', () => {
    expect(arrowsTo(parseModal(tasksDialog)!, 0)).toBeNull();
  });

  it('refuses an index the dialog does not offer', () => {
    expect(arrowsTo(parseModal(modelDialog)!, 9)).toBeNull();
  });
});

describe('keystrokeFor', () => {
  it('maps the keys a dialog can be answered with', () => {
    expect(keystrokeFor('Enter')).toBe('\r');
    expect(keystrokeFor('Enter/↓')).toBe('\r');
    expect(keystrokeFor('Esc')).toBe('\x1b');
    expect(keystrokeFor('s')).toBe('s');
  });

  it('refuses navigation affordances, which answer nothing', () => {
    expect(keystrokeFor('↑/↓')).toBeNull();
    expect(keystrokeFor('←/→')).toBeNull();
    expect(keystrokeFor('←/→/tab')).toBeNull();
    expect(keystrokeFor('/')).toBeNull();
  });

  it('presses a lone ↓, the way from a dialog\'s tabs into its list, and not a lone ↑', () => {
    expect(keystrokeFor('↓')).toBe('\x1b[B');
    // `↑ to tabs` leads only to ←/→, which a tab's own button presses.
    expect(keystrokeFor('↑')).toBeNull();
  });

  it('refuses Tab, which opens a text field instead of answering', () => {
    // Measured on a live 2.1.284 permission prompt: after Tab the cursor row
    // read "Yes, and tell Claude what to do next" and the dialog stayed open.
    expect(keystrokeFor('Tab')).toBeNull();
  });
});

/**
 * `/rewind`'s list of prompts, copied off a live 120x40 pty running claude
 * 2.1.326 after scrolling up it. Every prompt takes two lines, both in the
 * rows' column.
 */
const rewindPrompts = [
  '❯ /rewind',
  SEP,
  '  Rewind',
  '  Restore the code and/or conversation to the point before…',
  "    Use the Edit tool (not Bash) to change 'hello' to 'HELLO' in a.txt, then reply with just: ok",
  '    a.txt +1 -1',
  '    reply with just the number 1',
  '    No code changes',
  '    reply with just the number 2',
  '    No code changes',
  '  ❯ reply with just the number 3',
  '    No code changes',
  '    reply with just the number 4',
  '    Code changes unknown',
  '    ↓ 3 more',
  '  Enter to continue · Esc to cancel',
].join('\n');

/** The end of that list: the row for where the conversation is now has one line. */
const rewindPromptsAtEnd = [
  '❯ /rewind',
  SEP,
  '  Rewind',
  '  Restore the code and/or conversation to the point before…',
  '    ↑ 3 more',
  '    reply with just the number 9',
  '    No code changes',
  "    Use the Edit tool to append the line 'tail' to a.txt and reply with just: ok2",
  '    a.txt +1',
  '  ❯ (current)',
  '  Enter to continue · Esc to cancel',
].join('\n');

/**
 * `/rewind`'s second screen, same pty. Six choices, five drawn: the last one
 * drawn carries a bare arrow where the cursor would be. No footer.
 */
function rewindChoices(cursor: number): string {
  const rows = [
    'Restore code and conversation', 'Restore conversation', 'Restore code',
    'Summarize from here', 'Summarize up to here', 'Never mind',
  ];
  const first = Math.max(0, Math.min(cursor - 4, rows.length - 5));
  const shown = rows.slice(first, first + 5).map((text, i) => {
    const n = first + i;
    const mark = n === cursor ? '❯' : i === 0 && first > 0 ? '↑' : i === 4 && n < rows.length - 1 ? '↓' : ' ';
    const suffix = n === cursor && /^Summarize/.test(text) ? ': add context (optional)' : '';
    return `  ${mark} ${n + 1}. ${text}${suffix}`;
  });
  return [
    SEP,
    '  Rewind',
    '  Restore to the point before you sent this message:',
    '  │ reply with just the number 5',
    '  │ (58s ago)',
    '  The conversation goes back to before this message.',
    '  The code will be restored -1 in a.txt.',
    ...shown,
    '  ⚠ Restored files go back whole, losing later changes by anyone. Bash changes to other files are not undone.',
  ].join('\n');
}

describe('/rewind', () => {
  it('reads each prompt as one row, with what it would do to the code as its detail', () => {
    const modal = parseModal(rewindPrompts)!;
    expect(modal.title).toBe('Rewind');
    expect(modal.options.map((o) => [o.text, o.detail])).toEqual([
      ["Use the Edit tool (not Bash) to change 'hello' to 'HELLO' in a.txt, then reply with just: ok", 'a.txt +1 -1'],
      ['reply with just the number 1', 'No code changes'],
      ['reply with just the number 2', 'No code changes'],
      ['reply with just the number 3', 'No code changes'],
      ['reply with just the number 4', 'Code changes unknown'],
    ]);
    // Counted in prompts, not screen lines: the cursor is three presses from the top.
    expect(modal.highlighted).toBe(3);
    expect(modal.more).toEqual({ above: 0, below: 3 });
    expect(arrowsTo(modal, 0)).toEqual(['\x1b[A', '\x1b[A', '\x1b[A']);
  });

  it('gives the row for the present its one line', () => {
    const modal = parseModal(rewindPromptsAtEnd)!;
    expect(modal.options.map((o) => o.text)).toEqual([
      'reply with just the number 9',
      "Use the Edit tool to append the line 'tail' to a.txt and reply with just: ok2",
      '(current)',
    ]);
    expect(modal.options[2].detail).toBeUndefined();
    expect(modal.highlighted).toBe(2);
    expect(modal.more).toEqual({ above: 3, below: 0 });
  });

  it('never joins a prompt cut at the edge of the screen to the line under it', () => {
    const long = `    ${'word '.repeat(23).trim()}…`;
    const modal = parseModal(rewindPrompts.replace('    reply with just the number 1', long))!;
    expect(modal.options[1]).toMatchObject({ text: long.trim(), detail: 'No code changes' });
  });

  it('refuses a list that puts the cursor on a second line', () => {
    // One line too few above the cursor: the pairs no longer line up, so
    // nothing here is safe to press.
    const shifted = rewindPrompts.replace('    reply with just the number 1\n', '');
    expect(parseModal(shifted)).toBeNull();
  });

  it('counts the row a windowed list marks with an arrow, and says the list goes on', () => {
    const modal = parseModal(rewindChoices(0))!;
    expect(modal.options.map((o) => `${o.number}. ${o.text}`)).toEqual([
      '1. Restore code and conversation', '2. Restore conversation', '3. Restore code',
      '4. Summarize from here', '5. Summarize up to here',
    ]);
    expect(modal.highlighted).toBe(0);
    expect(modal.more).toEqual({ above: 0, below: 1, uncounted: true });
    expect(modal.hints).toEqual([]);
  });

  it('reads the marker at the top of the window the same way', () => {
    const modal = parseModal(rewindChoices(5))!;
    expect(modal.options.map((o) => o.number)).toEqual([2, 3, 4, 5, 6]);
    expect(modal.highlighted).toBe(4);
    expect(modal.more).toEqual({ above: 1, below: 0, uncounted: true });
  });

  it('sees no marker on the row the cursor is on, which hides it', () => {
    expect(parseModal(rewindChoices(4))!.more).toEqual({ above: 0, below: 0 });
  });
});

/** `/add-dir` with a path typed, `/export`'s file name and `/config`'s search, off the same pty. */
const BOX = '─'.repeat(114);
const addDirDialog = [
  '❯ /add-dir',
  SEP,
  '  Add directory to workspace',
  '  Claude Code will be able to read files in this directory and make edits when auto-accept edits is on.',
  '  Directory path',
  `  ╭${BOX}╮`,
  `  │ ${'Enter the path to the directory'.padEnd(113)}│`,
  `  ╰${BOX}╯`,
  '  Tab to complete · Enter to add · Esc to cancel',
].join('\n');

const configSearch = [
  '❯ /config',
  SEP,
  '  Settings  Status   Config   Usage   Stats',
  `  ╭${BOX}╮`,
  `  │ ${'⌕ verb'.padEnd(113)}│`,
  `  ╰${BOX}╯`,
  '  ❯ Verbose output  off',
  '  Type to filter · Enter/↓ to select · ↑ to tabs · Esc to clear',
].join('\n');

describe('a dialog with a text field', () => {
  it('reads the field and what it shows', () => {
    const modal = parseModal(addDirDialog)!;
    expect(modal.field).toEqual({ value: 'Enter the path to the directory' });
    expect(modal.options).toEqual([]);
    expect(modal.hints.map((h) => h.key)).toEqual(['Tab', 'Enter', 'Esc']);
  });

  it('reads it beside a list, whose rows are still rows', () => {
    const modal = parseModal(configSearch)!;
    expect(modal.field).toEqual({ value: '⌕ verb' });
    expect(modal.options.map((o) => o.text)).toEqual(['Verbose output']);
  });

  it('shows what the field holds without the box drawn round it', () => {
    const parts = parseModal(addDirDialog)!.parts;
    expect(parts).toContainEqual({ kind: 'verbatim', gapBefore: false, lines: ['Enter the path to the directory'] });
    expect(JSON.stringify(parts)).not.toMatch(/[╭╰│]/u);
  });

  it('reads one without a box round it, also while it is empty', () => {
    const naming = (row: string) => [SEP, '  Export conversation', '  File name', row, '  enter to save · esc to go back'].join('\n');
    expect(parseModal(naming('  > talk.txt'))?.field).toEqual({ value: 'talk.txt' });
    expect(parseModal(naming('  >'))?.field).toEqual({ value: '' });
  });

  it("doesn't take a quote or a redirect at the start of a line for a field", () => {
    const quoting = (footer: string) => [SEP, '  Bash command', '  cat notes', '  > out.txt', footer].join('\n');
    expect(parseModal(quoting('  Enter to confirm · Esc to cancel'))?.field).toBeUndefined();
    const above = [SEP, '  Export conversation', '  > quoted', '  File name', '  Enter to save · Esc to cancel'].join('\n');
    expect(parseModal(above)?.field).toBeUndefined();
  });

  it('finds none in a dialog that draws no box', () => {
    expect(parseModal(modelDialog)!.field).toBeUndefined();
    expect(parseModal(trustDialog)!.field).toBeUndefined();
  });
});

/**
 * Marks for a screen, as screen-marks.ts would give them: `open` is the tab
 * drawn filled, a space either side included, and `grey` picks the rows whose
 * `❯` is drawn grey.
 */
function marksOf(screen: string, { open, grey }: { open?: string; grey?: RegExp } = {}): string {
  return screen.split('\n').map((line) => {
    const marks = Array.from({ length: 120 }, () => ' ');
    const at = open && /^ {2}\S+ {1,2}\S/u.test(line) ? line.indexOf(` ${open}`) : -1;
    if (at >= 0 && open) marks.fill('#', at, at + open.length + 2);
    if (grey?.test(line)) marks[line.indexOf('❯')] = '.';
    return marks.join('');
  }).join('\n');
}

/** `/permissions` as it opens on 2.1.326: the keys on its tabs, no cursor on any rule. */
const permissionsDialog = [
  '❯ /permissions',
  SEP,
  '  Permissions  Recently blocked   Allow   Ask   Deny   Auto mode   Workspace',
  "  Claude Code won't ask before using allowed tools.",
  `  ╭${'─'.repeat(46)}╮`,
  `  │ ${'⌕ Search…'.padEnd(45)}│`,
  `  ╰${'─'.repeat(46)}╯`,
  '    Add a new rule…',
  '    Bash(cat:*)',
  '    Bash(find:*)',
  '    ↓ 7 more',
  '  ←/→ to switch · ↓ to select · Esc to cancel',
].join('\n');

/** `/status`: the first tab of the Settings dialog, with nothing to pick. */
const statusDialog = [
  '❯ /status',
  SEP,
  '  Settings  Status   Config   Usage   Stats',
  '  Version:           2.1.326',
  '  Model:             claude-haiku-5-5',
  '  Esc to cancel',
].join('\n');

/** `/config` reached from its tabs: the list drawn, the keys still on the tabs. */
const configFromTabs = [
  '❯ /config',
  SEP,
  '  Settings  Status   Config   Usage   Stats',
  `  ╭${BOX}╮`,
  `  │ ${'⌕ Search settings…'.padEnd(113)}│`,
  `  ╰${BOX}╯`,
  '  ❯ Auto-compact                                    on',
  '    Idle compaction                                 on',
  '    Show tips                                       on',
  '  ←/→/tab to switch · ↓ to return · Esc to close',
].join('\n');

/** `/memory`: a switch above a list, each with a `❯` of its own. */
const memoryDialog = [
  '❯ /memory',
  SEP,
  '  Memory',
  '',
  '  ❯ Auto-memory  on',
  '',
  '  ❯ User instructions      Saved in ~/.claude/CLAUDE.md',
  '    Project instructions   Checked in at ./CLAUDE.md',
  '    Open auto-memory folder',
  '',
  '  Learn more: https://code.claude.com/docs/en/memory',
  '',
  '  ↑/↓ to navigate · Enter to select · Esc to close',
].join('\n');

describe('a dialog with tabs', () => {
  it('reads the heading, the tabs and which one is open', () => {
    const modal = parseModal(permissionsDialog, marksOf(permissionsDialog, { open: 'Allow' }))!;
    expect(modal.title).toBe('Permissions');
    expect(modal.tabs).toEqual({
      names: ['Recently blocked', 'Allow', 'Ask', 'Deny', 'Auto mode', 'Workspace'],
      active: 1,
    });
  });

  it('reads the open tab when it is the last, whose fill runs past the row\'s text', () => {
    const modal = parseModal(statusDialog, marksOf(statusDialog, { open: 'Stats' }))!;
    expect(modal.tabs?.active).toBe(3);
  });

  it('shows the heading alone where the row of tabs was', () => {
    const modal = parseModal(statusDialog, marksOf(statusDialog, { open: 'Status' }))!;
    expect(modal.parts[0]).toMatchObject({ kind: 'text', lines: ['Settings', 'Version:           2.1.326', 'Model:             claude-haiku-5-5'] });
    // What the dialog drew is kept as drawn.
    expect(modal.body).toContain('Settings  Status   Config   Usage   Stats');
  });

  it('has no tabs without the marks that say which is open', () => {
    const modal = parseModal(permissionsDialog)!;
    expect(modal.tabs).toBeUndefined();
    expect(modal.title).toBe('Permissions Recently blocked Allow Ask Deny Auto mode Workspace');
  });

  it('takes no heading for tabs unless exactly one stretch of it is filled, and it names a tab', () => {
    const line = '  Settings  Status   Config   Usage   Stats';
    const fill = (from: number, to: number): string => ' '.repeat(from) + '#'.repeat(to - from);
    expect(readTabs(line, fill(11, 19))?.tabs.active).toBe(0);
    expect(readTabs(line, '')).toBeNull();
    expect(readTabs(line, undefined)).toBeNull();
    // Two filled stretches, and a fill over half a name.
    expect(readTabs(line, `${fill(11, 19)}  ${'#'.repeat(8)}`)).toBeNull();
    expect(readTabs(line, fill(12, 16))).toBeNull();
    // A heading with one word after it is a heading and a note, not tabs.
    expect(readTabs('  Hooks  3 configured', fill(8, 21))).toBeNull();
  });

  it('reads the keys that move between the tabs and the list', () => {
    const fromTabs = parseModal(permissionsDialog, marksOf(permissionsDialog, { open: 'Allow' }))!;
    expect(fromTabs.hints).toEqual([
      { key: '←/→', action: 'switch' }, { key: '↓', action: 'select' }, { key: 'Esc', action: 'cancel' },
    ]);
    expect(fromTabs.options).toEqual([]);
    expect(parseKeyHints('←/→/tab to switch · ↓ to return · Esc to close').map((h) => h.key))
      .toEqual(['←/→/tab', '↓', 'Esc']);
    expect(parseKeyHints('Type to filter · Enter/↓ to select · ↑ to tabs · Esc to clear').map((h) => h.key))
      .toEqual(['Enter/↓', '↑', 'Esc']);
  });

  it('reads a tab that draws no footer as a dialog, by its row of tabs', () => {
    // The Stats tab of the Settings dialog, off a live 2.1.326 pty: a chart
    // and figures, and not one key named.
    const stats = [
      '❯ /stats', SEP,
      '  Settings  Status   Config   Usage   Stats',
      '   Overview   Models',
      '      Less ░ ▒ ▓ █ More',
      '  All time · Last 7 days · Last 30 days',
      '  Favorite model: Opus 5.5        Total tokens: 32.6b',
      '    ↓ stats',
    ].join('\n');
    expect(parseModal(stats)).toBeNull();

    const modal = parseModal(stats, marksOf(stats, { open: 'Stats' }))!;
    expect(modal.title).toBe('Settings');
    expect(modal.tabs?.active).toBe(3);
    expect(modal.hints).toEqual([]);
    expect(modal.options).toEqual([]);
    expect(modal.body).toContain('Favorite model: Opus 5.5');
  });

  it('does not take the input box for one, whatever is marked under it', () => {
    const idle = [SEP, '❯ ', SEP, '  ⏵⏵ auto mode on   ← for agents   ◐ medium'].join('\n');
    expect(parseModal(idle, idle.replace(/[^\n]/g, '#'))).toBeNull();
  });

  it('finds the row of tabs alone, for watching a step along it land', () => {
    const loading = ['❯ /stats', SEP, '  Settings  Status   Config   Usage   Stats', '  ✢ Loading your Claude Code stats…'].join('\n');
    expect(tabsOn(loading, marksOf(loading, { open: 'Stats' }))).toMatchObject({ active: 3 });
    expect(tabsOn(loading, undefined)).toBeNull();
    expect(tabsOn([SEP, '❯ ', SEP, '  ⏵⏵ auto mode on'].join('\n'), ' \n \n \n ')).toBeNull();
  });
});

describe('a cursor drawn grey', () => {
  it('marks a list that is not taking keys', () => {
    const resting = parseModal(configFromTabs, marksOf(configFromTabs, { open: 'Config', grey: /❯ Auto-compact/u }))!;
    expect(resting.resting).toBe(true);
    expect(resting.highlighted).toBe(0);
    expect(resting.options.map((o) => o.text)).toEqual(['Auto-compact', 'Idle compaction', 'Show tips']);

    const live = parseModal(configFromTabs, marksOf(configFromTabs, { open: 'Config' }))!;
    expect(live.resting).toBeUndefined();
  });

  it('is not a cursor at all beside a live one: its row is a row of the list', () => {
    // Read as text, /memory has two cursors and offered one row out of four.
    expect(parseModal(memoryDialog)!.options.map((o) => o.text)).toEqual(['Auto-memory']);

    const onList = parseModal(memoryDialog, marksOf(memoryDialog, { grey: /Auto-memory/u }))!;
    expect(onList.options.map((o) => o.text)).toEqual([
      'Auto-memory', 'User instructions', 'Project instructions', 'Open auto-memory folder',
    ]);
    expect(onList.options[0].detail).toBe('on');
    expect(onList.highlighted).toBe(1);
    expect(onList.resting).toBeUndefined();

    const onSwitch = parseModal(memoryDialog, marksOf(memoryDialog, { grey: /User instructions/u }))!;
    expect(onSwitch.options).toHaveLength(4);
    expect(onSwitch.highlighted).toBe(0);
  });

  it('leaves two grey cursors as they were read before', () => {
    const modal = parseModal(memoryDialog, marksOf(memoryDialog, { grey: /❯/u }))!;
    expect(modal.options.map((o) => o.text)).toEqual(['Auto-memory']);
    expect(modal.resting).toBeUndefined();
  });
});

describe("Claude's question dialog", () => {
  /** One question, as a 2.1.332 pty drew it, with the cursor on `row` (from 1). */
  function question(row: number): string {
    const at = (n: number) => (n === row ? '❯' : ' ');
    return [
      '❯ Ask me a colour.',
      '',
      SEP,
      ' ☐ Color',
      '',
      'Red or blue?',
      '',
      `${at(1)} 1. Red`,
      '     Pick red',
      `${at(2)} 2. Blue`,
      '     Pick blue',
      `${at(3)} 3. Type something.`,
      SEP,
      `${at(4)} 4. Chat about this`,
      '',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n');
  }

  /** A question that takes several answers, with the cursor on `row`: 5 is `Submit`, 6 the row under the rule. */
  function boxes(row: number, typed = 'Type something'): string {
    const at = (n: number) => (n === row ? '❯' : ' ');
    return [
      SEP,
      '←  ☐ Fruit  ✔ Submit  →',
      '',
      'Which fruits?',
      '',
      `${at(1)} 1. [✔] Apple`,
      '         A red one',
      `${at(2)} 2. [ ] Banana`,
      '         A yellow one',
      `${at(3)} 3. [ ] Cherry`,
      '         A small one',
      `${at(4)} 4. [${typed === 'Type something' ? ' ' : '✔'}] ${typed}`,
      `${at(5)}    Submit`,
      SEP,
      `${at(6)} 5. Chat about this`,
      '',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n');
  }

  const openTab = (screen: string, open: string) => screen.split('\n').map((line) => {
    const marks = Array.from({ length: 120 }, () => ' ');
    const at = line.startsWith('←') ? line.indexOf(` ${open} `) : -1;
    if (at >= 0) marks.fill('#', at, at + open.length + 2);
    return marks.join('');
  }).join('\n');

  it('reads the rows on both sides of the rule inside it', () => {
    const modal = parseModal(question(1))!;
    expect(modal.title).toBe('☐ Color');
    expect(modal.options.map((o) => [o.number, o.text, o.detail])).toEqual([
      [1, 'Red', 'Pick red'],
      [2, 'Blue', 'Pick blue'],
      [3, 'Type something.', undefined],
      [4, 'Chat about this', undefined],
    ]);
    expect(modal.highlighted).toBe(0);
  });

  it('reads them the same with the cursor under the rule', () => {
    const modal = parseModal(question(4))!;
    expect(modal.options.map((o) => o.text)).toEqual(['Red', 'Blue', 'Type something.', 'Chat about this']);
    expect(modal.highlighted).toBe(3);
  });

  it('does not reach past the seam for an echoed prompt above a list with its cursor on it', () => {
    const screen = ['❯ 1. is my prompt', SEP, '❯ 2. Blue', '  3. Green', ' Enter to select · Esc to cancel'].join('\n');
    expect(parseModal(screen)!.options.map((o) => o.text)).toEqual(['Blue', 'Green']);
  });

  it('counts the row a list of checkboxes ends on', () => {
    const modal = parseModal(boxes(1))!;
    expect(modal.options.map((o) => [o.number, o.text])).toEqual([
      [1, '[✔] Apple'], [2, '[ ] Banana'], [3, '[ ] Cherry'], [4, '[ ] Type something'],
      [undefined, 'Submit'], [5, 'Chat about this'],
    ]);
    // And it is no longer the description of the row above it.
    expect(modal.options[3].detail).toBeUndefined();
    expect(modal.options[0].detail).toBe('A red one');
  });

  it('reads the list with the cursor on that row, and on the one under the rule', () => {
    expect(parseModal(boxes(5))!.highlighted).toBe(4);
    expect(parseModal(boxes(5))!.options).toHaveLength(6);
    expect(parseModal(boxes(6))!.highlighted).toBe(5);
    expect(parseModal(boxes(4, 'kiwi'))!.options[3].text).toBe('[✔] kiwi');
  });

  it('finds that row under an answer of several lines, as measured on 2.1.358', () => {
    const answer = [
      'a long answer of my own that takes more than a single row of the terminal, so that we can see how the',
      '         dialog draws the rest of it',
      '         on two more',
    ].join('\n');
    for (const row of [1, 4, 5]) {
      const modal = parseModal(boxes(row, answer))!;
      expect(modal.options.map((o) => o.number ?? o.text)).toEqual([1, 2, 3, 4, 'Submit', 5]);
      expect(modal.highlighted).toBe(row - 1);
      expect(modal.options[3].text).toContain('[✔] a long answer of my own');
    }
  });

  it('reads tabs drawn between arrows, with the question as the heading', () => {
    const screen = boxes(1);
    const modal = parseModal(screen, openTab(screen, '☐ Fruit'))!;
    expect(modal.tabs).toEqual({ names: ['☐ Fruit', '✔ Submit'], active: 0, arrows: true });
    expect(modal.title).toBe('Which fruits?');
    // The row of tabs is shown as tabs, not as a line of the dialog.
    expect(modal.parts[0]).toMatchObject({ kind: 'text', lines: ['Which fruits?'] });
    expect(tabsOn(screen, openTab(screen, '✔ Submit'))).toMatchObject({ active: 1 });
  });
});

describe('a plan too long for the screen', () => {
  /**
   * The end of the approval dialog off a live 2.1.332 pty, for a plan of 45
   * steps: the top of the plan has scrolled away, and the dialog says so
   * under its rows. `footer` is the hint and the plan's file as drawn.
   */
  const longPlan = (...footer: string[]): string => [
    ...Array.from({ length: 27 }, (_, i) => ` ${i + 19}. Create f${i + 19}.txt containing the number ${i + 19}`),
    '╌'.repeat(120),
    '',
    SEP,
    ' Claude has written up a plan and is ready to execute. Would you like to proceed?',
    '',
    ' ❯ 1. Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session',
    '   2. Yes, manually approve edits',
    '   3. Tell Claude what to change',
    '      shift+tab to approve with this feedback',
    ' ↑ 25 more lines',
    ...footer,
  ].join('\n');

  const name = 'plan-creating-45-files-structured-axolotl-of-0ebb7bba-1410-4dc8-9cf8-ec95aacc3e1c.md';

  it('is still the dialog, with its three rows', () => {
    const modal = parseModal(longPlan(' ctrl+g to edit in Vim ·', ` ~/.claude/plans/${name}`))!;
    expect(modal.title).toBe('Claude has written up a plan and is ready to execute. Would you like to proceed?');
    expect(modal.options.map((o) => o.text)).toEqual([
      'Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session',
      'Yes, manually approve edits',
      'Tell Claude what to change',
    ]);
    expect(modal.highlighted).toBe(0);
    // The note is about the dialog, not a list that scrolls.
    expect(modal.more).toEqual({ above: 0, below: 0 });
    expect(modal.body).not.toContain('more lines');
  });

  it('is read the same with the file on the hint line, or cut across two', () => {
    const rows = (screen: string) => parseModal(screen)?.options.map((o) => o.number);
    expect(rows(longPlan(` ctrl+g to edit in Vim · ~/.claude/plans/${name}`))).toEqual([1, 2, 3]);
    const long = `~/.claude/plans/${'a-very-long-slug-'.repeat(4)}${name}`;
    expect(rows(longPlan(' ctrl+g to edit in Vim ·', ` ${long.slice(0, 119)}`, ` ${long.slice(119)}`))).toEqual([1, 2, 3]);
  });

  it('leaves a list that scrolls reading as it did', () => {
    const list = [
      SEP,
      '  Tools for sjs-dev',
      '    ↑ 2 more',
      '  ❯ 3. read_job',
      '    4. list_jobs',
      '    ↓ 92 more',
      ' ↑/↓ to navigate · Enter to confirm · Esc to cancel',
    ].join('\n');
    expect(parseModal(list)!.more).toEqual({ above: 2, below: 92 });
  });
});
