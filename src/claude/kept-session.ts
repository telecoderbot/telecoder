/**
 * What the bot keeps with a claude in the Claude host (pty-backend.ts), to go on
 * with it after a restart: everything about the session that neither claude's
 * screen nor its log can tell the next bot.
 *
 * Written by one build and read by the next, so it carries a version. Raise it
 * when a field changes meaning; the claudes of the build before are then
 * started anew, each resuming its conversation, as a restart always did.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import { fingerprintModuleGraph } from '../utils/stale-launcher.js';
import type { KeptRelay } from './monitor-relay.js';
import type { AppliedMode } from './permission-mode.js';
import type { PausedTurn } from './paused-turn.js';
import type { Pending } from './session-wakeups.js';

export const KEPT_VERSION = 1;

export interface KeptSession {
  version: number;
  sessionKey: string;
  cwd: string;
  executable: string;
  userSetup: boolean;
  bypassLaunch: boolean;
  claudeSessionId: string;
  startedAs: string;
  /** The other sessions this claude has been in, whose hooks still name them. */
  aliases: string[];
  /** See launchFingerprint. */
  launch: string;
  /** The bot was in the middle of something at this claude's keyboard. */
  busy: boolean;
  /**
   * A turn of the chat's was running, which the next bot goes on with: it is in the
   * inbox (bot/inbox.ts). A build from before turns were kept doesn't have this,
   * nor noted what it left at the keyboard.
   */
  inTurn?: boolean;
  /** A command of the bot's had its screen open over claude's, such as `/tasks`. */
  overlayOpen?: boolean;
  /** A name the chat was given, to be typed at claude with the next prompt. */
  heldRename?: HeldRename;
  /** Claude has no conversation yet: it was started ahead of the chat's first message. */
  idUnclaimed: boolean;
  awaitingResumeReplay: boolean;
  updateBannerChecked: boolean;
  lastUsedAt: number;
  screenChangedAt: number;
  lastTypedPrompt?: string;
  boxMayHold?: string;
  appliedMode: AppliedMode | null;
  pausedTurn: PausedTurn | null;
  relay?: KeptRelay;
  wakeups?: Pending;
}

/** A `/rename` that waits for a turn to type it at, and the session it is meant for. */
export interface HeldRename {
  command: string;
  claudeSessionId: string | undefined;
}

/** `meta` as this build wrote it, or null for anything else. */
export function readKeptSession(meta: unknown): KeptSession | null {
  const kept = meta as KeptSession | null;
  return kept && typeof kept === 'object' && kept.version === KEPT_VERSION && typeof kept.sessionKey === 'string'
    ? kept
    : null;
}

/**
 * What a claude was launched with, as a hash: its arguments, its environment,
 * its binary and the code of our MCP server. A claude from before an update or a
 * change of settings has another one than this bot would launch, and gets
 * replaced once it has nothing to lose.
 */
export function launchFingerprint(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  mcpServerJs: string,
): string {
  let binary = executable;
  try { binary = fs.realpathSync(executable); } catch { /* a bare name, looked up in PATH */ }
  return createHash('sha256')
    .update(JSON.stringify([binary, args, Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1)), fingerprintModuleGraph(mcpServerJs)]))
    .digest('hex');
}
