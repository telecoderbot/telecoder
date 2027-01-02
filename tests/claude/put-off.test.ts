/** What counts as put off for a bot: what the thread waited on then, and nothing it asked since. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// config.ts looks in it while it loads.
let dir = os.tmpdir();
vi.mock('../../src/utils/json-store.js', async (original) => ({ ...await original<object>(), getStateDir: () => dir }));

const { BOT_ID } = await import('../../src/config.js');
const { isPutOff } = await import('../../src/claude/put-off.js');
const { PutOff } = await import('../../src/web/put-off.js');
const { resetWaitingForTest, startWaiting, waitingOn } = await import('../../src/claude/waiting-on-user.js');
import type { StoredThread } from '../../src/web/threads.js';

const KEY = '42:7';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-put-off-'));
  resetWaitingForTest();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** As the web app's server does it. */
function press(putOff: boolean, info: object): void {
  const thread = { info: { key: `${BOT_ID}/${KEY}`, ...info }, lastTurn: 'turn 1' } as StoredThread;
  new PutOff(dir).set(thread, putOff, new Map([[thread.info.key, thread]]));
}

describe('isPutOff', () => {
  it('holds for the question that was put off, after a restart and a timeout too', () => {
    const asked = Date.now() - 1000;
    startWaiting(KEY, 'question', asked);
    expect(isPutOff(KEY)).toBe(false);
    press(true, { state: 'waiting', since: asked });
    expect(isPutOff(KEY)).toBe(true);
    expect(isPutOff('42:8')).toBe(false);

    resetWaitingForTest();
    startWaiting(KEY, 'question', asked)(true);
    expect(waitingOn(KEY)?.unanswered).toBe(true);
    expect(isPutOff(KEY)).toBe(true);
    press(false, { state: 'waiting', since: asked });
    expect(isPutOff(KEY)).toBe(false);
  });

  it('is over when the thread asks something else, next to it or after it', () => {
    const asked = Date.now() - 1000;
    const end = startWaiting(KEY, 'question', asked);
    press(true, { state: 'waiting', since: asked });
    startWaiting(KEY, 'permission', Date.now() + 1000);
    expect(isPutOff(KEY)).toBe(false);
    end();
    expect(isPutOff(KEY)).toBe(false);
  });

  it('goes by the last turn for a message set aside, and leaves a question at the end of a reply alone', () => {
    press(true, { state: 'waiting' });
    expect([isPutOff(KEY, 'turn 1'), isPutOff(KEY, 'turn 2')]).toEqual([true, false]);
    press(true, { state: 'asks' });
    expect(isPutOff(KEY, 'turn 1')).toBe(false);
  });
});
