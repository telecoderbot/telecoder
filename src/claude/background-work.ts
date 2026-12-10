/**
 * What a chat's claude has going on besides a prompt of the chat's, all of
 * which dies with that claude: a turn it started itself, a background task,
 * Monitor or subagent still to report back, a wake-up still to fire (a
 * self-paced /loop), or a shell Claude left running in the background.
 *
 * The idle reaper and the memory guard ask before they end a claude
 * (pty-idle-reaper.ts), and so does a turn whose chat needs a claude launched
 * another way (_keepsLaunch in pty-provider.ts). Kept apart from the reaper,
 * which reaches the provider, so the provider can ask too.
 */

import { taskTracker } from '../telegram/task-tracker.js';
import { describeProcess, getDirectChildren } from '../utils/proc-children.js';
import { hasSelfStartedTurn } from './monitor-relay.js';
import { hasPendingWakeup } from './session-wakeups.js';

/**
 * Claude's Bash tool runs every command, a background one too, in a shell
 * that sources its snapshot of the user's shell first. Its MCP servers are
 * children of claude as well, and must not count.
 */
const BASH_TOOL_SHELL_MARKER = '/shell-snapshots/snapshot-';

export function hasBashToolShell(claudePid: number): boolean {
  return getDirectChildren(claudePid).some((pid) => describeProcess(pid)?.cmd.includes(BASH_TOOL_SHELL_MARKER));
}

/**
 * Whether this session's claude has work of its own under way. Not the chat's
 * own turn: the reaper adds that (sessionHasWork), and a turn about to start
 * must not count itself.
 */
export function hasBackgroundWork(sessionKey: string, claudePid: number): boolean {
  return hasSelfStartedTurn(sessionKey)
    || taskTracker.getBackgroundedCount(sessionKey) > 0
    || taskTracker.hasActiveMonitor(sessionKey)
    || hasPendingWakeup(sessionKey)
    || hasBashToolShell(claudePid);
}
