import { describe, it, expect } from 'vitest';
import {
  PERMISSION_MODES,
  approvesPlan,
  ensurePermissionMode,
  modeClaudeChose,
  parsePermissionMode,
  parsePermissionModeArg,
  permissionModeInfo,
  defaultPermissionMode,
  launchesBypassed,
  type ModePty,
  type PermissionModeId,
} from '../../src/claude/permission-mode.js';

import { parseModal } from '../../src/claude/tui-modal.js';

const SEP = '─'.repeat(120);

/**
 * The indicator rows, copied verbatim off a live 120x40 pty — including the
 * status-line suffix that shares the row and manual's odd `? for shortcuts`
 * where every other mode says `(shift+tab to cycle)`.
 */
const INDICATORS: Record<PermissionModeId, string> = {
  manual: '  ⏸ manual mode on · ? for shortcuts · ← for agents            ● high · /effort',
  acceptEdits: '  ⏵⏵ accept edits on (shift+tab to cycle) · ← for agents      ● high · /effort',
  plan: '  ⏸ plan mode on (shift+tab to cycle) · ← for agents          ● high · /effort',
  auto: '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents          ● high · /effort',
  bypassPermissions:
    '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents ● high · /effort',
};

/** A settled input box showing `mode`, the way the provider reads one. */
function screenIn(mode: PermissionModeId): string {
  return [
    '● Done. The rename is committed.',
    SEP,
    '❯ ',
    SEP,
    INDICATORS[mode],
  ].join('\n');
}

/** The order a pty launched with --dangerously-skip-permissions cycles in. */
const BYPASS_CYCLE: PermissionModeId[] = [
  'bypassPermissions', 'auto', 'manual', 'acceptEdits', 'plan',
];

/**
 * A pty that advances through a real measured cycle on Shift+Tab and ignores
 * anything else — so a test can tell a switch that read the screen from one
 * that counted presses and hoped.
 */
function fakePty(cycle: PermissionModeId[], start = 0): ModePty & { written: string[] } {
  const written: string[] = [];
  let i = start;
  return {
    written,
    write(data: string) {
      written.push(data);
      if (data === '\x1b[Z') i = (i + 1) % cycle.length;
    },
    screen: () => screenIn(cycle[i]),
  };
}

describe('parsePermissionMode', () => {
  it('reads every mode off its real indicator row', () => {
    for (const mode of PERMISSION_MODES) {
      expect(parsePermissionMode(screenIn(mode.id))).toBe(mode.id);
    }
  });

  it('reads manual, whose row omits the shift+tab hint the others carry', () => {
    expect(INDICATORS.manual).not.toContain('shift+tab');
    expect(parsePermissionMode(screenIn('manual'))).toBe('manual');
  });

  it('is null when the screen carries no indicator', () => {
    expect(parsePermissionMode([SEP, '❯ ', SEP].join('\n'))).toBeNull();
  });

  it('is null on a dialog, where the indicator is covered rather than changed', () => {
    const dialog = [SEP, ' Select model', ' ❯ 1. Default', '   2. Opus', ' Esc to cancel'].join('\n');
    expect(parsePermissionMode(dialog)).toBeNull();
  });

  it('ignores the phrase in transcript prose above the chrome', () => {
    const screen = [
      '● I would put that behind plan mode on the next turn.',
      '● Then we can look at it again.',
      '● Committed.',
      SEP,
      '❯ ',
      SEP,
      INDICATORS.bypassPermissions,
    ].join('\n');
    expect(parsePermissionMode(screen)).toBe('bypassPermissions');
  });
});

describe('ensurePermissionMode', () => {
  it('presses nothing when the session is already in the mode', async () => {
    const pty = fakePty(BYPASS_CYCLE);
    const outcome = await ensurePermissionMode(pty, 'bypassPermissions', 0);
    expect(outcome).toEqual({ kind: 'already', mode: 'bypassPermissions' });
    expect(pty.written).toEqual([]);
  });

  it('cycles to the target and stops the moment it arrives', async () => {
    const pty = fakePty(BYPASS_CYCLE);
    const outcome = await ensurePermissionMode(pty, 'manual', 0);
    expect(outcome).toEqual({ kind: 'switched', from: 'bypassPermissions', to: 'manual' });
    // bypass → auto → manual. Two presses, and no press after arriving.
    expect(pty.written).toEqual(['\x1b[Z', '\x1b[Z']);
  });

  it('reaches every mode from every starting point within the press budget', async () => {
    for (let start = 0; start < BYPASS_CYCLE.length; start++) {
      for (const target of BYPASS_CYCLE) {
        const pty = fakePty(BYPASS_CYCLE, start);
        const outcome = await ensurePermissionMode(pty, target, 0);
        expect(outcome.kind === 'already' || outcome.kind === 'switched').toBe(true);
        expect(parsePermissionMode(pty.screen())).toBe(target);
      }
    }
  });

  it('waits for a press to show before pressing again, on a screen that is slow to redraw', async () => {
    // The indicator catches up two reads after each press, as on a busy machine.
    const written: string[] = [];
    let actual = 0;
    let shown = 0;
    let readsSincePress = 0;
    const pty: ModePty = {
      write(data) {
        written.push(data);
        actual = (actual + 1) % BYPASS_CYCLE.length;
        readsSincePress = 0;
      },
      screen() {
        if (++readsSincePress > 2) shown = actual;
        return screenIn(BYPASS_CYCLE[shown]);
      },
    };

    // The first read of the loop is the one before any press.
    readsSincePress = 2;
    const outcome = await ensurePermissionMode(pty, 'auto', 0);

    expect(outcome).toEqual({ kind: 'switched', from: 'bypassPermissions', to: 'auto' });
    // One press, where pressing at the first unchanged read went on to manual.
    expect(written).toEqual(['\x1b[Z']);
    expect(BYPASS_CYCLE[actual]).toBe('auto');
  });

  it('presses nothing at a screen it cannot read', async () => {
    const written: string[] = [];
    const pty: ModePty = { write: (d) => written.push(d), screen: () => `${SEP}\n❯ \n${SEP}` };
    expect(await ensurePermissionMode(pty, 'plan', 0)).toEqual({ kind: 'unreadable' });
    expect(written).toEqual([]);
  });

  it('gives up rather than cycle forever when the mode will not move', async () => {
    const written: string[] = [];
    const pty: ModePty = { write: (d) => written.push(d), screen: () => screenIn('manual') };
    const outcome = await ensurePermissionMode(pty, 'plan', 0);
    expect(outcome).toEqual({ kind: 'stuck', from: 'manual', last: 'manual' });
    expect(written.length).toBeGreaterThan(0);
  });
});

describe('mode names', () => {
  it('resolves what someone might type', () => {
    expect(parsePermissionModeArg('plan')).toBe('plan');
    expect(parsePermissionModeArg('Accept Edits')).toBe('acceptEdits');
    expect(parsePermissionModeArg('accept-edits')).toBe('acceptEdits');
    expect(parsePermissionModeArg('default')).toBe('manual');
    expect(parsePermissionModeArg('bypass')).toBe('bypassPermissions');
    expect(parsePermissionModeArg('nonsense')).toBeNull();
  });
});

describe('defaultPermissionMode', () => {
  it("is auto, now that the pty's dialogs can be answered", () => {
    // It ran bypassed only for as long as a prompt there was a dead end.
    expect(defaultPermissionMode()).toBe('auto');
  });

  it('keeps bypass reachable as a choice, not a default', () => {
    // Bypass is out of the shift+tab cycle of a claude launched without
    // --dangerously-skip-permissions, so a chat in bypass gets a claude
    // launched with it (launchesBypassed).
    expect(parsePermissionModeArg('bypass')).toBe('bypassPermissions');
    expect(PERMISSION_MODES.some((m) => m.id === 'bypassPermissions')).toBe(true);
  });

  it('only ever names a mode the table knows', () => {
    // /mode prints this through permissionModeInfo, which throws on a stranger.
    expect(() => permissionModeInfo(defaultPermissionMode())).not.toThrow();
  });
});

describe('modeClaudeChose', () => {
  const applied = { mode: 'auto', target: 'auto' } as const;

  it('is the mode on screen when Claude Code left the one the bot set', () => {
    // `/plan`, or Claude entering plan mode with its own tool.
    expect(modeClaudeChose(applied, 'plan', 'auto')).toBe('plan');
    // A plan approved with "auto-accept edits", from a chat that was in plan.
    expect(modeClaudeChose({ mode: 'plan', target: 'plan' }, 'acceptEdits', 'plan')).toBe('acceptEdits');
  });

  it('is nothing while the session is still where the bot put it', () => {
    expect(modeClaudeChose(applied, 'auto', 'auto')).toBeNull();
  });

  it('is nothing before the bot has set a mode: a new pty starts in bypass', () => {
    expect(modeClaudeChose(null, 'bypassPermissions', 'auto')).toBeNull();
  });

  it('is nothing when the screen names no mode', () => {
    expect(modeClaudeChose(applied, null, 'auto')).toBeNull();
  });

  it('gives way to a /mode choice made since', () => {
    // Claude Code went to plan, then the chat picked manual: manual stands.
    expect(modeClaudeChose(applied, 'plan', 'manual')).toBeNull();
  });
});

describe('approvesPlan', () => {
  /** The dialog as a 2.1.332 pty started with the bypass flag drew it. */
  const PLAN_DIALOG = [
    '● Updated plan',
    '  ⎿  /plan to preview',
    '',
    SEP,
    ' Ready to code?',
    '',
    " Here is Claude's plan:",
    '╌'.repeat(120),
    ' Plan: create hello.txt',
    '',
    ' 1. Create hello.txt containing the single word hi, in the working directory.',
    ' 2. Verify the file exists and its contents are hi.',
    '╌'.repeat(120),
    '',
    SEP,
    ' Claude has written up a plan and is ready to execute. Would you like to proceed?',
    '',
    ' ❯ 1. Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session',
    '   2. Yes, manually approve edits',
    '   3. Tell Claude what to change',
    '      shift+tab to approve with this feedback',
    '',
    ' ctrl+g to edit in Vim · ~/.claude/plans/create-hello-file.md',
  ].join('\n');

  /** A Bash prompt in manual mode, which also has a row that opens with Yes. */
  const BASH_DIALOG = [
    SEP,
    ' Bash command',
    '',
    '   echo "Claude has written up a plan and is ready to execute. Would you like to proceed?"',
    '   Print a line',
    '',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. Yes, and switch to accept edits (auto-approve file edits) for this session',
    '   3. No',
    '',
    ' Esc to cancel · Tab to amend',
  ].join('\n');

  const answered = (screen: string, row: number) => {
    const dialog = parseModal(screen)!;
    return [{ dialog, label: dialog.options[row].label, option: dialog.options[row] }];
  };

  it('reads the plan dialog', () => {
    const dialog = parseModal(PLAN_DIALOG)!;
    expect(dialog.options.map((o) => o.text)).toEqual([
      'Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session',
      'Yes, manually approve edits',
      'Tell Claude what to change',
    ]);
  });

  it('is true for either Yes', () => {
    expect(approvesPlan(answered(PLAN_DIALOG, 0))).toBe(true);
    expect(approvesPlan(answered(PLAN_DIALOG, 1))).toBe(true);
  });

  it('is false for feedback, which leaves plan mode on', () => {
    expect(approvesPlan(answered(PLAN_DIALOG, 2))).toBe(false);
  });

  it('is false for a Yes to another dialog, whatever its command says', () => {
    expect(approvesPlan(answered(BASH_DIALOG, 0))).toBe(false);
    expect(approvesPlan(answered(BASH_DIALOG, 1))).toBe(false);
  });

  it('is false for a dialog answered with a key or a typed note', () => {
    const dialog = parseModal(PLAN_DIALOG)!;
    expect(approvesPlan([{ dialog, label: 'Esc — cancel' }])).toBe(false);
    expect(approvesPlan([])).toBe(false);
  });
});

describe('launchesBypassed', () => {
  it('launches only a chat in bypass with the flag, so plan mode elsewhere stops edits', () => {
    for (const { id } of PERMISSION_MODES) {
      expect(launchesBypassed(id)).toBe(id === 'bypassPermissions');
    }
  });
});
