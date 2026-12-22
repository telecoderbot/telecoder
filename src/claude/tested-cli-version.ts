import { isAtLeast, parseClaudeVersion } from '../utils/claude-version.js';

/**
 * The Claude Code release TeleCoder's screen readers were last checked
 * against: the version the TUI fixtures (tests/claude/fixtures/tui) were
 * captured from, with tests/claude/tui-fixtures.test.ts passing on them.
 *
 * The bot reads Claude Code's terminal, so a newer CLI may draw something the
 * bot misreads. Nothing stops at a newer version, since most releases change
 * nothing the bot reads; `telecoder doctor`, /botstatus and /botupdate say so,
 * so a chat that acts oddly after an update has a first thing to check.
 *
 * Raised after `npx tsx scripts/tui-capture.ts` and a green test run; a test
 * holds it to the fixtures' version.
 */
export const TESTED_CLAUDE_VERSION = '2.1.355';

export type TestedComparison = 'tested' | 'newer' | 'older' | 'unknown';

/** How a `claude --version` answer stands against {@link TESTED_CLAUDE_VERSION}. */
export function compareToTested(raw: string | null | undefined, tested: string = TESTED_CLAUDE_VERSION): TestedComparison {
  const version = raw ? parseClaudeVersion(raw) : undefined;
  const base = parseClaudeVersion(tested);
  if (!version || !base) return 'unknown';
  if (version.raw === base.raw) return 'tested';
  return isAtLeast(version, [base.major, base.minor, base.patch]) ? 'newer' : 'older';
}

/**
 * The installed version with how it stands, for a status line:
 * `2.1.340, newer than the 2.1.332 TeleCoder was tested with`.
 */
export function describeClaudeVersion(raw: string, tested: string = TESTED_CLAUDE_VERSION): string {
  const version = parseClaudeVersion(raw)?.raw ?? raw;
  switch (compareToTested(raw, tested)) {
    case 'tested': return `${version}, the version TeleCoder was tested with`;
    case 'newer': return `${version}, newer than the ${tested} TeleCoder was tested with`;
    case 'older': return `${version}, older than the ${tested} TeleCoder was tested with`;
    default: return version;
  }
}
