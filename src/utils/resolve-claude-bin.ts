import { resolveBin } from './resolve-bin.js';

/**
 * The `claude` the bot runs, for everything: the chats' ptys, the Haiku side
 * calls (topic names, the charter judge), `/update`, `/usage`, `doctor`.
 * CLAUDE_BIN, else the CLI found on PATH with ~/.local/bin searched first (see
 * resolve-bin.ts). CLAUDE_EXECUTABLE_PATH is the old name of the setting.
 *
 * One binary on purpose: the side calls used to run the copy bundled with the
 * agent SDK, often a different release from the chats', so a model or option
 * the chats had could be missing from them, and `/update` updated a `claude`
 * the side calls didn't use.
 *
 * A path, not a bare name: node-pty execs the name as given, in the service's
 * PATH, and a systemd user unit gets the bare default without ~/.local/bin,
 * which is where the native installer puts the CLI. That failure is silent in
 * the worst way: execvp writes "No such file or directory" into the pty and
 * exits, so the bot sees a session that produced nothing and reports that the
 * input box never appeared.
 */
export function resolveClaudeBin(): string {
  const set = process.env.CLAUDE_BIN || process.env.CLAUDE_EXECUTABLE_PATH;
  if (!set) return resolveBin('claude');
  return set.includes('/') ? set : resolveBin(set);
}
