/**
 * The permission mode a chat runs claude in.
 *
 * Claude Code's modes differ in how much it asks before acting, and this bot
 * used to have no say in it: the pty spawned with
 * `--dangerously-skip-permissions`, so every chat on every project ran in
 * bypass.
 *
 * The five modes below are claude's own, described in its own words from the
 * shift+tab lesson text. Bypass is the one a pty has to be launched for (see
 * launchesBypassed); the other four are reached by cycling.
 *
 * `cli` is the word `--permission-mode` takes for a mode. Anything handed to
 * the pty goes through it, never through the id.
 */

import type { DialogStep } from './modal-relay.js';
import { asksToApprovePlan } from './plan-text.js';
import { tailLines } from './tui-state.js';

export type PermissionModeId = 'manual' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';

export interface PermissionModeInfo {
  id: PermissionModeId;
  /** How the mode is named in the chat. */
  label: string;
  /** Claude's own one-line description of what the mode does. */
  description: string;
  /**
   * The phrase the TUI prints in its indicator while this mode is on. Measured
   * against a live pty — claude draws `⏸ manual mode on · ? for shortcuts` and
   * `⏵⏵ accept edits on (shift+tab to cycle)`, so the phrase plus ` on` is the
   * only part every mode shares.
   */
  tuiPhrase: string;
}

export const PERMISSION_MODES: readonly PermissionModeInfo[] = [
  {
    id: 'manual',
    label: 'Manual',
    description: 'ask before every edit',
    tuiPhrase: 'manual mode',
  },
  {
    id: 'acceptEdits',
    label: 'Accept edits',
    description: 'edit freely, ask for commands',
    tuiPhrase: 'accept edits',
  },
  {
    id: 'plan',
    label: 'Plan',
    description: 'research and propose, never touch files',
    tuiPhrase: 'plan mode',
  },
  {
    id: 'auto',
    label: 'Auto',
    description: 'Claude decides what is safe',
    tuiPhrase: 'auto mode',
  },
  {
    id: 'bypassPermissions',
    label: 'Bypass',
    description: 'never ask; switching in or out restarts Claude Code',
    tuiPhrase: 'bypass permissions',
  },
];

export function permissionModeInfo(id: PermissionModeId): PermissionModeInfo {
  const info = PERMISSION_MODES.find((m) => m.id === id);
  if (!info) throw new Error(`unknown permission mode: ${id}`);
  return info;
}

export function isPermissionModeId(value: string): value is PermissionModeId {
  return PERMISSION_MODES.some((m) => m.id === value);
}

/**
 * The mode a chat runs in until it picks one with /mode: `auto`, which is also
 * what claude itself launches in when nobody passes a flag. The pty ran
 * bypassed for as long as it had no way to answer a permission prompt; now
 * that dialogs reach the chat mid-turn, the mode that never asks is a choice
 * rather than the only thing that worked. `/mode bypass` is one tap away for a
 * chat that wants it back. /mode prints this through permissionModeInfo, so
 * the menu cannot describe a mode a turn would not run in.
 */
export function defaultPermissionMode(): PermissionModeId {
  return 'auto';
}

/**
 * Resolve what someone typed into a mode id, so `/mode plan` works alongside
 * the buttons. Accepts the id and the label. `manual` and `default` both land
 * on manual: the TUI calls the mode manual, and Claude Code's settings and
 * flags have called it default.
 */
export function parsePermissionModeArg(arg: string): PermissionModeId | null {
  const norm = arg.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (norm === 'default') return 'manual';
  if (norm === 'bypass' || norm === 'yolo') return 'bypassPermissions';
  const hit = PERMISSION_MODES.find((m) =>
    norm === m.id.toLowerCase()
    || norm === m.label.toLowerCase().replace(/[\s_-]+/g, ''));
  return hit?.id ?? null;
}

/**
 * Whether a claude for a chat in `mode` is launched with
 * `--dangerously-skip-permissions`: only when the mode is bypass.
 *
 * That flag does more than start the session in bypass. It is what puts bypass
 * in the shift+tab cycle, and a session launched with it keeps bypass's rules
 * in plan mode: Claude Code says "Session was started with bypass permissions,
 * so plan mode won't ask before most edits or commands", and a Write it was
 * pushed into went through unasked. `--allow-dangerously-skip-permissions`,
 * which only adds bypass to the cycle, counts as started with bypass all the
 * same. Measured against 2.1.332. Launched without either, plan mode opens a
 * permission dialog before an edit, as in a terminal.
 *
 * Every pty used to launch with the flag, so that `/mode bypass` was a keypress
 * away. Now a chat that moves into bypass or out of it gets a new claude at its
 * next message, which resumes the conversation (see _getOrCreateSession).
 */
export function launchesBypassed(mode: PermissionModeId): boolean {
  return mode === 'bypassPermissions';
}

/** Rows from the bottom holding the mode indicator, which sits under the input box. */
const INDICATOR_ROWS = 6;

/**
 * Which mode the TUI says it is in, or null when the screen doesn't say.
 *
 * Null is a real answer and the caller must respect it. The indicator is
 * absent while a dialog covers the input box and while the screen is still
 * being painted, and pressing shift+tab at a screen we cannot read is how a
 * blind cycle walks the session into a mode nobody asked for.
 */
export function parsePermissionMode(screenText: string): PermissionModeId | null {
  const tail = tailLines(screenText, INDICATOR_ROWS).join('\n').toLowerCase();
  for (const mode of PERMISSION_MODES) {
    // `<phrase> on` — the suffix differs per mode (`(shift+tab to cycle)` for
    // most, `· ? for shortcuts` for manual), so only the phrase is matched.
    if (tail.includes(`${mode.tuiPhrase} on`)) return mode.id;
  }
  return null;
}

/** What the bot last put a pty in: the mode on screen, and the choice it was put there for. */
export interface AppliedMode {
  mode: PermissionModeId;
  target: PermissionModeId;
}

/**
 * The mode Claude Code moved the session to by itself since the bot last set
 * it, or null when it didn't.
 *
 * The mode is not only the bot's to change. `/plan` turns plan mode on, and
 * Claude enters it with a tool of its own. In a terminal each of those lasts.
 * Here every turn used to start by putting the session back in the chat's
 * `/mode`, so plan mode ended with the next message.
 *
 * A mode that differs from the one the bot established is one of those moves,
 * unless `/mode` has been used since: then `target` is no longer what the bot
 * applied, and the choice made in the chat is the newer of the two.
 *
 * Leaving plan mode by approving a plan from the chat is not one of them. See
 * {@link approvesPlan}.
 */
export function modeClaudeChose(
  applied: AppliedMode | null,
  onScreen: PermissionModeId | null,
  target: PermissionModeId,
): PermissionModeId | null {
  if (!applied || onScreen === null) return null;
  if (onScreen === applied.mode) return null;
  if (target !== applied.target) return null;
  return onScreen;
}

/**
 * True when the answers a dialog was given approved a plan: one of the `Yes`
 * rows under "Claude has written up a plan and is ready to execute. Would you
 * like to proceed?" (a bare "Would you like to proceed?" since 2.1.345).
 *
 * Each of those rows names the mode the session goes on in. In a terminal one
 * of them is the mode the session had before plan mode ("Yes, and use auto
 * mode"). A session started with `--dangerously-skip-permissions`, as a bypass
 * chat's is, gets "Yes, and switch to BYPASS PERMISSIONS" in its place, next
 * to "Yes, manually approve edits". Every pty was once launched that way, and
 * taking the row's mode over as the chat's own would have left an auto chat in
 * bypass for good on one tap of the only plain Yes. The row's mode holds for
 * the rest of the turn that carries the plan out, and the chat goes back to
 * the mode it had before plan mode.
 *
 * "Tell Claude what to change" approves nothing, and plan mode stays on.
 * Measured against Claude Code 2.1.330.
 */
export function approvesPlan(steps: DialogStep[]): boolean {
  return steps.some(({ dialog, option }) => (
    option !== undefined && /^Yes\b/.test(option.text) && asksToApprovePlan(dialog)
  ));
}

/** What the switcher needs from the pty, kept narrow so it can be tested. */
export interface ModePty {
  write(data: string): void;
  screen(): string;
}

/** Shift+Tab, as xterm encodes it: CSI Z, "back tab". */
const SHIFT_TAB = '\x1b[Z';
/** Settle time after a press, before re-reading the indicator. */
const PRESS_SETTLE_MS = 400;
/**
 * How many presses to spend looking for the target.
 *
 * The cycle is not a fixed list: a pty launched with
 * `--dangerously-skip-permissions` has five stops (bypass, auto, manual,
 * accept edits, plan) and one launched without it has four, so the distance
 * to any mode depends on how the session started. Measured against a live
 * pty, four presses reach every mode from every starting point; the spare
 * covers a release that adds one.
 */
const MAX_PRESSES = 6;

export type ModeSwitchOutcome =
  /** Already there. Nothing was pressed. */
  | { kind: 'already'; mode: PermissionModeId }
  /** Cycled to the target and saw it arrive. */
  | { kind: 'switched'; from: PermissionModeId; to: PermissionModeId }
  /** The screen never named a mode. Nothing was pressed. */
  | { kind: 'unreadable' }
  /** Pressed the whole cycle and the target never came up. */
  | { kind: 'stuck'; from: PermissionModeId; last: PermissionModeId | null };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Put the session in `target`, by pressing shift+tab until it says so.
 *
 * Reading the indicator after every press is what makes this safe to do on a
 * live session. The cycle's order and length both depend on how the pty was
 * launched, so counting presses would land somewhere plausible and wrong —
 * and "wrong" here means claude acting with more freedom than the chat asked
 * for. Every outcome other than `already` and `switched` means the mode was
 * not established, and the caller is expected to refuse the turn rather than
 * run it in whatever mode the session happens to be in.
 */
export async function ensurePermissionMode(
  pty: ModePty,
  target: PermissionModeId,
  settleMs: number = PRESS_SETTLE_MS,
): Promise<ModeSwitchOutcome> {
  const from = parsePermissionMode(pty.screen());
  if (from === null) return { kind: 'unreadable' };
  if (from === target) return { kind: 'already', mode: from };

  let last: PermissionModeId | null = from;
  for (let i = 0; i < MAX_PRESSES; i++) {
    pty.write(SHIFT_TAB);
    last = await modeAfterPress(pty, last, settleMs);
    if (last === target) return { kind: 'switched', from, to: target };
  }
  return { kind: 'stuck', from, last };
}

/**
 * How many settle periods a press gets to show on screen before it is taken
 * to have done nothing.
 */
const PRESS_PATIENCE = 5;

/**
 * The mode on screen once a press has shown there.
 *
 * One settle period is what a press takes on an idle machine. On a busy one
 * the indicator can still read the old mode at that point, and a second press
 * sent then is a second step: the session was seen to arrive at the target
 * from the first, counted as switched, and went one mode further a moment
 * later. Seen once against a live pty, with three claudes starting at the
 * same time: a chat set to auto ran its turn in manual. So a press is waited
 * on until the indicator changes, and only one that changes nothing for
 * PRESS_PATIENCE periods is followed by another.
 */
async function modeAfterPress(
  pty: ModePty, before: PermissionModeId | null, settleMs: number,
): Promise<PermissionModeId | null> {
  let seen: PermissionModeId | null = before;
  for (let waited = 0; waited < PRESS_PATIENCE; waited++) {
    await delay(settleMs);
    seen = parsePermissionMode(pty.screen());
    if (seen !== null && seen !== before) return seen;
  }
  return seen;
}
