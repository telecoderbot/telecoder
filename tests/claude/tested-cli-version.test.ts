import { describe, it, expect } from 'vitest';
import { compareToTested, describeClaudeVersion } from '../../src/claude/tested-cli-version.js';
import { claudeVersionResult } from '../../src/cli/commands/doctor.js';

describe('compareToTested', () => {
  it('reads `claude --version` as printed', () => {
    expect(compareToTested('2.1.332 (Claude Code)', '2.1.332')).toBe('tested');
    expect(compareToTested('2.1.340 (Claude Code)', '2.1.332')).toBe('newer');
    expect(compareToTested('2.2.0', '2.1.332')).toBe('newer');
    expect(compareToTested('2.1.99', '2.1.332')).toBe('older');
  });

  it('says unknown rather than guessing', () => {
    expect(compareToTested(null)).toBe('unknown');
    expect(compareToTested('claude: command not found')).toBe('unknown');
  });
});

describe('describeClaudeVersion', () => {
  it('names the tested version beside a different one', () => {
    expect(describeClaudeVersion('2.1.340', '2.1.332')).toBe('2.1.340, newer than the 2.1.332 TeleCoder was tested with');
    expect(describeClaudeVersion('2.1.300', '2.1.332')).toBe('2.1.300, older than the 2.1.332 TeleCoder was tested with');
    expect(describeClaudeVersion('2.1.332', '2.1.332')).toBe('2.1.332, the version TeleCoder was tested with');
  });

  it('passes an unreadable answer through', () => {
    expect(describeClaudeVersion('dev build', '2.1.332')).toBe('dev build');
  });
});

describe("doctor's Claude Code line", () => {
  it('is ok for the tested version and a newer one, saying so for the newer', () => {
    expect(claudeVersionResult('2.1.332 (Claude Code)', '2.1.332')).toEqual({ status: 'ok', label: 'Claude Code 2.1.332 (Claude Code)', detail: [] });
    const newer = claudeVersionResult('2.1.340 (Claude Code)', '2.1.332');
    expect(newer.status).toBe('ok');
    expect(newer.detail?.[0]).toMatch(/^Newer than 2\.1\.332/);
  });

  it('warns for an older one', () => {
    const older = claudeVersionResult('2.1.300 (Claude Code)', '2.1.332');
    expect(older.status).toBe('warn');
    expect(older.detail?.[0]).toMatch(/claude update/);
  });
});
