import { describe, it, expect } from 'vitest';
import { findSupervisor, fullRestartQuestion } from '../../src/utils/full-restart.js';

describe('fullRestartQuestion', () => {
  it('says so when nothing would be cut off', () => {
    const text = fullRestartQuestion({ busy: [], unanswered: [] }, true);
    expect(text).toContain('Nothing is running that this would end.');
    expect(text).not.toContain('⚠️');
  });

  it('names what each bot would lose', () => {
    const text = fullRestartQuestion({
      busy: [{ name: 'TeleCoder 1', detail: '1 turn running' }, { name: 'TeleCoder 4', detail: '2 background tasks' }],
      unanswered: [],
    }, true);
    expect(text).toContain('⚠️ This ends:\n• TeleCoder 1: 1 turn running\n• TeleCoder 4: 2 background tasks');
    expect(text).not.toContain('Nothing is running');
  });

  it("doesn't call a bot that never answered idle", () => {
    const text = fullRestartQuestion({ busy: [], unanswered: ['TeleCoder 2'] }, true);
    expect(text).toContain('No answer from TeleCoder 2');
    expect(text).not.toContain('Nothing is running');
  });

  it("warns when it can't tell what starts TeleCoder again", () => {
    expect(fullRestartQuestion({ busy: [], unanswered: [] }, false)).toContain('every bot stays offline until you start it on the server');
  });
});

describe('findSupervisor', () => {
  it('knows pm2 and our own service units', () => {
    expect(findSupervisor({ pm_id: '12', autorestart: 'true' })).toBe('known');
    expect(findSupervisor({ pm_id: '12' })).toBe('known');
    expect(findSupervisor({ TELECODER_SERVICE: 'launchd' })).toBe('known');
  });

  it('knows a pm2 app that would stay down', () => {
    expect(findSupervisor({ pm_id: '12', autorestart: 'false' })).toBe('none');
  });

  it("doesn't guess", () => {
    expect(findSupervisor({})).toBe('unknown');
  });
});
