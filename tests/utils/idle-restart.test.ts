import { describe, it, expect } from 'vitest';
import { IdleRestart } from '../../src/utils/idle-restart.js';

const ORIGIN = { instance: 'TeleCoder 1', chatId: 42, messageId: 7 };

function tally(names = ['TeleCoder 1', 'TeleCoder 2', 'TeleCoder 3']): IdleRestart {
  return new IdleRestart(ORIGIN, names);
}

describe('IdleRestart', () => {
  it('lists every instance as waiting until it reports', () => {
    const t = tally();
    const { text, buttons } = t.render();

    expect(buttons).toBe(true);
    expect(text).toContain('⏳ TeleCoder 1 — checking');
    expect(text).toContain('⏳ TeleCoder 3 — checking');
    expect(t.isFinished()).toBe(false);
  });

  it('shows what a busy instance says it is doing', () => {
    const t = tally();
    expect(t.busy('TeleCoder 2', '1 turn running')).toBe(true);

    expect(t.render().text).toContain('⏳ TeleCoder 2 — 1 turn running');
  });

  it('ignores reports from instances it is not waiting on', () => {
    const t = tally(['TeleCoder 1']);
    t.restarting('TeleCoder 1');

    expect(t.busy('TeleCoder 1', '1 turn running')).toBe(false);
    expect(t.busy('TeleCoder 9', '1 turn running')).toBe(false);
  });

  /** Asked to go, gone, and up again. */
  function comesBack(t: IdleRestart, ...names: string[]): void {
    for (const name of names) {
      t.restarting(name);
      t.down(name);
      t.up(name);
    }
  }

  it('counts an instance as restarted once it is up again, not when it is asked to go', () => {
    const t = tally();
    expect(t.restarting('TeleCoder 1')).toBe(true);
    expect(t.restarting('TeleCoder 1')).toBe(false);
    expect(t.waitingOn()).toEqual(['TeleCoder 2', 'TeleCoder 3']);
    expect(t.render().text).toContain('🔁 TeleCoder 1');

    // The one that is on its way out, only now done starting itself.
    expect(t.up('TeleCoder 1')).toBe(false);
    t.down('TeleCoder 1');
    expect(t.render().text).toContain('🔁 TeleCoder 1');
    expect(t.up('TeleCoder 1')).toBe(true);
    expect(t.render().text).toContain('✅ TeleCoder 1');
  });

  it('finishes when the last one is back, without buttons', () => {
    const t = tally(['TeleCoder 1', 'TeleCoder 2']);
    comesBack(t, 'TeleCoder 2');
    t.restarting('TeleCoder 1');
    t.down('TeleCoder 1');
    expect(t.isFinished()).toBe(false);
    expect(t.render()).toEqual({
      text: '🔄 Restarting the bots on the new build.\n\n✅ TeleCoder 2\n🔁 TeleCoder 1',
      buttons: false, final: false, version: false,
    });

    t.up('TeleCoder 1');
    expect(t.isFinished()).toBe(true);
    expect(t.render()).toEqual({ text: '✅ All 2 bots are on the new build.', buttons: false, final: true, version: true });
  });

  it('takes one that went down by itself for restarted, since it comes back on the new build', () => {
    const t = tally(['TeleCoder 1', 'TeleCoder 2']);
    expect(t.down('TeleCoder 2')).toBe(true);
    expect(t.waitingOn()).toEqual(['TeleCoder 1']);
    expect(t.up('TeleCoder 2')).toBe(true);
    expect(t.render().text).toContain('✅ TeleCoder 2');
  });

  it("names one that isn't back after a while, until it is", () => {
    const t = tally(['TeleCoder 1', 'TeleCoder 2']);
    comesBack(t, 'TeleCoder 1');
    expect(t.late('TeleCoder 1')).toBe(false);
    t.restarting('TeleCoder 2');
    t.down('TeleCoder 2');
    expect(t.late('TeleCoder 2')).toBe(true);
    // It crashed as it started, and is started once more.
    t.down('TeleCoder 2');
    expect(t.render().text).toContain("⚠️ TeleCoder 2 isn't back yet");
    expect(t.render().text).not.toContain('🔁 TeleCoder 2');

    t.up('TeleCoder 2');
    expect(t.render().text).toBe('✅ All 2 bots are on the new build.');
  });

  it('ends without one that the launcher gave up on, and says which', () => {
    const t = tally();
    comesBack(t, 'TeleCoder 1', 'TeleCoder 3');
    t.down('TeleCoder 2');
    expect(t.givenUp('TeleCoder 2')).toBe(true);
    expect(t.givenUp('TeleCoder 1')).toBe(false);

    const { text, final } = t.render();
    expect(final).toBe(true);
    expect(text).toBe("⚠️ 2 of 3 bots are on the new build.\n\n❌ TeleCoder 2 doesn't start any more. The log says why.");
  });

  it("doesn't wait for one that was taken out meanwhile", () => {
    const t = tally(['TeleCoder 1', 'TeleCoder 2']);
    comesBack(t, 'TeleCoder 1');
    t.down('TeleCoder 2');
    expect(t.forget('TeleCoder 2')).toBe(true);
    expect(t.render().text).toBe('✅ The bot is on the new build.');
  });

  it('names the instances that were restarted without waiting', () => {
    const t = tally(['TeleCoder 1', 'TeleCoder 2']);
    comesBack(t, 'TeleCoder 1');
    t.restarting('TeleCoder 2', { forced: true });
    t.down('TeleCoder 2');
    t.up('TeleCoder 2');

    expect(t.render().text).toContain('(TeleCoder 2 without waiting)');
  });

  it('says nothing of a build when all are restarted at once', () => {
    const t = new IdleRestart({ ...ORIGIN, now: true }, ['TeleCoder 1', 'TeleCoder 2']);
    for (const name of t.waitingOn()) t.restarting(name, { forced: true });
    expect(t.render()).toMatchObject({ text: '🔁 Restarting all bots.\n\n🔁 TeleCoder 1, TeleCoder 2', buttons: false });
    for (const name of ['TeleCoder 1', 'TeleCoder 2']) { t.down(name); t.up(name); }
    expect(t.render().text).toBe('✅ All 2 bots are back.');
  });

  it('says which instances a cancel leaves on the old build, once the others are back', () => {
    const t = tally();
    comesBack(t, 'TeleCoder 1');
    t.restarting('TeleCoder 2');

    expect(t.cancel()).toEqual(['TeleCoder 3']);
    expect(t.isFinished()).toBe(false);
    expect(t.render().buttons).toBe(false);
    t.down('TeleCoder 2');
    t.up('TeleCoder 2');
    expect(t.isFinished()).toBe(true);
    expect(t.render()).toEqual({
      text: '✖️ Restart cancelled.\n\n✅ Restarted: TeleCoder 1, TeleCoder 2\n⏸ Still on the old build: TeleCoder 3',
      buttons: false, final: true, version: false,
    });
  });

  it('closes its message when a newer restart takes over', () => {
    const t = tally();
    comesBack(t, 'TeleCoder 1');
    t.supersede();

    expect(t.isFinished()).toBe(true);
    expect(t.render()).toMatchObject({ text: '🔄 Superseded by a newer restart.\n\n✅ Restarted: TeleCoder 1', buttons: false, final: true });
  });

  it('hands the note along the whole way through', () => {
    const t = new IdleRestart({ ...ORIGIN, note: '⚠️ The launcher is stale.' }, ['TeleCoder 1']);
    expect(t.render().note).toBe('⚠️ The launcher is stale.');
    comesBack(t, 'TeleCoder 1');
    expect(t.render().note).toBe('⚠️ The launcher is stale.');
  });
});
