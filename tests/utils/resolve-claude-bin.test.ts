import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/utils/resolve-bin.js', () => ({ resolveBin: (name: string) => `/resolved/${name}` }));

import { resolveClaudeBin } from '../../src/utils/resolve-claude-bin.js';

describe('resolveClaudeBin', () => {
  const saved = { bin: process.env.CLAUDE_BIN, old: process.env.CLAUDE_EXECUTABLE_PATH };
  afterEach(() => {
    for (const [k, v] of [['CLAUDE_BIN', saved.bin], ['CLAUDE_EXECUTABLE_PATH', saved.old]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  it('finds claude on PATH when nothing is set', () => {
    delete process.env.CLAUDE_BIN;
    delete process.env.CLAUDE_EXECUTABLE_PATH;
    expect(resolveClaudeBin()).toBe('/resolved/claude');
  });

  it('takes a CLAUDE_BIN path as given', () => {
    process.env.CLAUDE_BIN = '/opt/cc/claude';
    expect(resolveClaudeBin()).toBe('/opt/cc/claude');
  });

  it('resolves a bare name, so a service PATH still finds it', () => {
    process.env.CLAUDE_BIN = 'claude-beta';
    expect(resolveClaudeBin()).toBe('/resolved/claude-beta');
  });

  it('reads the old name, CLAUDE_EXECUTABLE_PATH, when CLAUDE_BIN is unset', () => {
    delete process.env.CLAUDE_BIN;
    process.env.CLAUDE_EXECUTABLE_PATH = '/old/claude';
    expect(resolveClaudeBin()).toBe('/old/claude');
    process.env.CLAUDE_BIN = '/new/claude';
    expect(resolveClaudeBin()).toBe('/new/claude');
  });
});
