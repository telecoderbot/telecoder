/**
 * A dialog of Claude Code's that is in the chat when the bot restarts.
 *
 * Claude goes on showing it, so the next bot goes on with the question that is in
 * the chat: asked once, pressed once, and never pressed in another dialog than
 * the one it was the answer to. A bot here is the relay with modules of its own.
 * What it leaves is its journal as it was on disk, the chat, and claude's screen.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Context } from 'grammy';
import type { JournalEntries } from '../../src/claude/journal.js';
import type { Asker, ModalPty } from '../../src/claude/modal-relay.js';
import { fakeExport, fakePermission, fakeQuestion, type FakeDialog } from '../helpers/fake-dialogs.js';

// Every bot in here loads its modules afresh, which on a busy machine takes a while.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const SEP = '─'.repeat(120);
/** Claude back at work, or at its input box. */
const INPUT_BOX = [SEP, '❯ ', SEP, '  ⏵⏵ manual mode on (shift+tab to cycle)'].join('\n');
const WITHIN = { timeout: 5000 };
/** One sent after whatever was asked. */
const NEXT_MESSAGE = { message_id: 1_000_000 };

interface Message { id: number; text: string; buttons: { text: string; data: string }[] }

let disk: string;
let chat: Message[];
let bot: Awaited<ReturnType<typeof startBot>>;
let cwd: string;

beforeEach(async () => {
  disk = '{}';
  chat = [];
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dialog-restart-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  bot = await startBot();
});

afterEach(() => {
  bot.dies();
  vi.restoreAllMocks();
  fs.rmSync(cwd, { recursive: true, force: true });
});

/** A bot of its own. One that died does nothing any more, whatever it was in the middle of. */
async function startBot() {
  vi.resetModules();
  const { relayDialog, relayUnderWay, dropRelay } = await import('../../src/claude/modal-relay.js');
  const { journalIn } = await import('../../src/claude/journal.js');
  const { resolvePendingQuestion } = await import('../../src/claude/ask-user.js');
  const { pickTaker } = await import('../../src/claude/typed-answer.js');
  const { beginClosing } = await import('../../src/utils/closing.js');
  let alive = true;
  const never = new Promise<never>(() => {});
  const living = <A extends unknown[], T>(run: (...args: A) => T) => async (...args: A): Promise<T> => (alive ? run(...args) : never);
  const message = (id: number) => chat.find((m) => m.id === id)!;
  const buttonsOf = (extra?: Extra) => (extra?.reply_markup?.inline_keyboard ?? []).flat().map((b) => ({ text: b.text, data: b.callback_data }));
  interface Extra { reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }
  const api = {
    sendMessage: living((_chat: number, text: string, extra?: Extra) => {
      chat.push({ id: chat.length + 1, text, buttons: buttonsOf(extra) });
      return { message_id: chat.length };
    }),
    editMessageText: living((_chat: number, id: number, text: string, extra?: Extra) => {
      Object.assign(message(id), { text, buttons: buttonsOf(extra) });
    }),
    editMessageReplyMarkup: living((_chat: number, id: number) => { message(id).buttons = []; }),
  } as unknown as Context['api'];
  const entries = JSON.parse(disk) as JournalEntries;
  const journal = journalIn(entries, () => { if (alive) disk = JSON.stringify(entries); });
  const stop = new AbortController();
  return {
    journal,
    underWay: () => relayUnderWay(journal),
    drop: () => dropRelay(api, journal),
    /** Stop the turn the dialog is in. */
    stop: () => stop.abort(),
    relay(pty: ModalPty) {
      const asker: Asker = { sessionKey: '42', ctx: { api } as Context, cwd, stage: 'mid-turn', journal, claude: 7, signal: stop.signal };
      return relayDialog({
        screen: () => pty.screen(),
        write: (data) => { if (alive) pty.write(data); },
      }, asker, { clearMs: 600, settleMs: 10 });
    },
    /** Tap the button that says `label` on the message `n`th from the top, once it is there. */
    async tap(n: number, label: string) {
      const button = await vi.waitFor(() => {
        const found = chat[n - 1]?.buttons.find((b) => b.text === label);
        expect(found, `"${label}" on message ${n}: ${JSON.stringify(chat[n - 1])}`).toBeDefined();
        return found!;
      }, WITHIN);
      const [, id, index] = button.data.split(':');
      return resolvePendingQuestion(id, Number(index));
    },
    /** Send a message while something in the chat takes one. */
    async say(text: string) {
      await vi.waitFor(() => expect(pickTaker('42', NEXT_MESSAGE)).toBeDefined(), WITHIN);
      await pickTaker('42', NEXT_MESSAGE)!.take({ from: { id: 1 }, react: async () => true } as unknown as Context, text);
    },
    /** It is told to stop, and starts nothing new. */
    closes: () => beginClosing(),
    dies: () => { alive = false; },
  };
}

type FakeClaude = ModalPty & { answers: string[] };

/**
 * Claude asking whether it may run one command after another. Arrows move the
 * cursor, Enter answers, and then it asks about the next. All that tells one of
 * these from another is the command.
 */
function askingFor(...commands: string[]): FakeClaude & { withdraw(): void } {
  const rows = ['Yes', 'Yes, and switch to auto mode', 'No'];
  const left = [...commands];
  const answers: string[] = [];
  let cursor = 0;
  return {
    answers,
    withdraw: () => { left.shift(); },
    write(data) {
      if (left.length === 0) return;
      if (data === '\x1b[B') cursor = Math.min(rows.length - 1, cursor + 1);
      else if (data === '\x1b[A') cursor = Math.max(0, cursor - 1);
      else if (data === '\r') {
        answers.push(`${left.shift()}: ${rows[cursor]}`);
        cursor = 0;
      }
    },
    screen: () => (left.length === 0 ? INPUT_BOX : [
      SEP,
      ' Bash command',
      `   ${left[0]}`,
      ' Do you want to proceed?',
      ...rows.map((row, i) => ` ${i === cursor ? '❯' : ' '} ${i + 1}. ${row}`),
      ' Esc to cancel',
    ].join('\n')),
  };
}

/** `/rewind`: a list of prompts to go back to, then what to restore. */
function rewinding(): FakeClaude {
  const screens = [['first prompt', 'second prompt'], ['1. Restore conversation', '2. Restore code']];
  const answers: string[] = [];
  let cursor = 0;
  return {
    answers,
    write(data) {
      const rows = screens[answers.length];
      if (!rows) return;
      if (data === '\x1b[B') cursor = Math.min(rows.length - 1, cursor + 1);
      else if (data === '\x1b[A') cursor = Math.max(0, cursor - 1);
      else if (data === '\r') {
        answers.push(rows[cursor]);
        cursor = 0;
      }
    },
    screen: () => {
      const rows = screens[answers.length];
      return rows
        ? [SEP, '  Rewind', '', ...rows.map((row, i) => ` ${i === cursor ? '❯' : ' '} ${row}`), '', '  Enter to select · Esc to cancel'].join('\n')
        : INPUT_BOX;
    },
  };
}

/** The dialog under a plan. Its last row is a line to type on. */
function approving(): FakeClaude {
  const rows = ['Yes, and use auto mode', 'Yes, manually approve edits', 'Tell Claude what to change'];
  const answers: string[] = [];
  let cursor = 0;
  let note = '';
  return {
    answers,
    write(data) {
      if (data === '\x1b[B') cursor = Math.min(rows.length - 1, cursor + 1);
      else if (data === '\x1b[A') cursor = Math.max(0, cursor - 1);
      else if (data === '\x15') note = '';
      else if (data === '\r') answers.push(cursor === 2 ? `change: ${note}` : rows[cursor]);
      else if (cursor === 2) note += data;
    },
    screen: () => (answers.length > 0 ? INPUT_BOX : [
      SEP,
      ' Claude has written up a plan and is ready to execute. Would you like to proceed?',
      '',
      ...rows.map((row, i) => ` ${i === cursor ? '❯' : ' '} ${i + 1}. ${i === 2 && note ? note : row}`),
      '',
      ' ctrl+g to edit in Vim · plans/p.md',
    ].join('\n')),
  };
}

const asked = () => chat.filter((m) => m.text.startsWith('⌨️'));

describe('a dialog that is open when the bot restarts', () => {
  it('stays the question it was, with the same buttons', async () => {
    const claude = askingFor('touch a');
    void bot.relay(claude);
    await vi.waitFor(() => expect(asked()).toHaveLength(1), WITHIN);
    bot.dies();

    bot = await startBot();
    expect(bot.underWay()).toEqual({ claude: 7 });
    const relayed = bot.relay(claude);
    expect(await bot.tap(1, '1. Yes')).toBe('resolved');

    expect(await relayed).toMatchObject({ kind: 'closed', label: '1. Yes' });
    expect(claude.answers).toEqual(['touch a: Yes']);
    expect(chat).toHaveLength(1);
  });

  it('gets the answer that came just before the restart', async () => {
    const claude = askingFor('touch a');
    void bot.relay(claude);
    await vi.waitFor(() => expect(asked()).toHaveLength(1), WITHIN);
    bot.closes();
    await bot.tap(1, '3. No');
    await vi.waitFor(() => expect(disk).toContain('screen/answer'), WITHIN);
    expect(claude.answers).toEqual([]);
    bot.dies();

    bot = await startBot();
    expect(await bot.relay(claude)).toMatchObject({ kind: 'closed', label: '3. No' });
    expect(claude.answers).toEqual(['touch a: No']);
    // The bot that got the tap may not have lived to say so.
    expect(chat).toEqual([{ id: 1, text: expect.stringContaining('✅ Answered: 3. No'), buttons: [] }]);
  });

  it('is answered once when the bot dies as it presses the answer', async () => {
    const claude = askingFor('touch a');
    diesOnEnter(claude);
    void bot.relay(claude);
    await bot.tap(1, '1. Yes');
    await vi.waitFor(() => expect(claude.answers).toHaveLength(1), WITHIN);
    expect(disk).not.toContain('screen/pressed');

    bot = await startBot();
    expect(await bot.relay(claude)).toMatchObject({
      kind: 'closed', label: '1. Yes', steps: [{ label: '1. Yes', option: { text: 'Yes' } }],
    });
    expect(claude.answers).toEqual(['touch a: Yes']);
  });

  it('never has its answer pressed in the next dialog, which only looks like it', async () => {
    const claude = askingFor('touch a', 'rm -rf b');
    diesOnEnter(claude);
    void bot.relay(claude);
    await bot.tap(1, '1. Yes');
    await vi.waitFor(() => expect(claude.answers).toHaveLength(1), WITHIN);

    bot = await startBot();
    const relayed = bot.relay(claude);
    await bot.tap(2, '3. No');
    await relayed;
    expect(chat[1].text).toContain('rm -rf b');
    expect(claude.answers).toEqual(['touch a: Yes', 'rm -rf b: No']);
  });

  it('is closed in the chat when claude went on without an answer', async () => {
    const claude = askingFor('touch a');
    void bot.relay(claude);
    await vi.waitFor(() => expect(asked()).toHaveLength(1), WITHIN);
    bot.dies();
    claude.withdraw();

    bot = await startBot();
    expect(await bot.relay(claude)).toEqual({ kind: 'withdrawn' });
    expect(chat).toEqual([{ id: 1, text: expect.stringContaining('🚫'), buttons: [] }]);
  });

  it('makes way for the dialog claude shows now', async () => {
    const claude = askingFor('touch a', 'touch b');
    void bot.relay(claude);
    await vi.waitFor(() => expect(asked()).toHaveLength(1), WITHIN);
    bot.dies();
    claude.withdraw();

    bot = await startBot();
    const relayed = bot.relay(claude);
    await bot.tap(2, '1. Yes');
    expect(await relayed).toMatchObject({ kind: 'closed' });
    expect(chat[0]).toMatchObject({ text: expect.stringContaining('🚫'), buttons: [] });
    expect(claude.answers).toEqual(['touch b: Yes']);
  });

  it('goes on at the screen it had come to, and still knows what was picked before', async () => {
    const claude = rewinding();
    void bot.relay(claude);
    await bot.tap(1, 'first prompt');
    await vi.waitFor(() => expect(asked()).toHaveLength(2), WITHIN);
    bot.dies();

    bot = await startBot();
    const relayed = bot.relay(claude);
    await bot.tap(2, '1. Restore conversation');
    expect(await relayed).toMatchObject({
      kind: 'closed', steps: [{ option: { text: 'first prompt' } }, { option: { text: 'Restore conversation' } }],
    });
    expect(claude.answers).toEqual(['first prompt', '1. Restore conversation']);
    expect(chat).toHaveLength(2);
  });

  it('has its plan posted once, and the note for it still taken', async () => {
    fs.mkdirSync(path.join(cwd, 'plans'));
    fs.writeFileSync(path.join(cwd, 'plans', 'p.md'), 'Write hello.txt.');
    const claude = approving();
    void bot.relay(claude);
    await vi.waitFor(() => expect(asked()).toHaveLength(1), WITHIN);
    bot.dies();

    bot = await startBot();
    void bot.relay(claude);
    await bot.tap(2, '3. Tell Claude what to change');
    await vi.waitFor(() => expect(chat.at(-1)!.text).toContain('What should change?'), WITHIN);
    bot.dies();

    bot = await startBot();
    const relayed = bot.relay(claude);
    await bot.say('make it bye.txt');
    expect(await relayed).toMatchObject({ kind: 'closed' });
    expect(claude.answers).toEqual(['change: make it bye.txt']);
    expect(chat.map((m) => m.text.split('\n')[0])).toEqual([
      expect.stringContaining("Claude's plan"), '⌨️ Claude Code needs an answer', '✏️ What should change?',
    ]);
  });

  it('can be let go of, when its claude is gone', async () => {
    void bot.relay(askingFor('touch a'));
    await vi.waitFor(() => expect(asked()).toHaveLength(1), WITHIN);
    bot.dies();

    bot = await startBot();
    await bot.drop();
    expect(bot.underWay()).toBeUndefined();
    expect(chat).toEqual([{ id: 1, text: expect.stringContaining('🚫'), buttons: [] }]);
  });
});

describe('an answer being given when the bot goes down', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  /** What came of it: claude's screen, what it was told, and the chat. */
  const outcome = (claude: FakeDialog) => ({
    screen: claude.screen(),
    answer: claude.answer(),
    chat: chat.map(({ text, buttons }) => [text, buttons.map((b) => b.text)]),
  });

  /** Have the answer given by a bot that goes down once it has pressed so many keys, and by the next one after that. */
  async function given(answer: () => Promise<unknown>, claude: FakeDialog, keys = Infinity) {
    disk = '{}';
    chat = [];
    bot.dies();
    bot = await startBot();
    const dying = bot;
    const write = claude.write.bind(claude);
    claude.write = (data) => {
      write(data);
      if (claude.written.length === keys) dying.dies();
    };
    void bot.relay(claude);
    await answer();
    await vi.advanceTimersByTimeAsync(20_000);
    if (keys !== Infinity) {
      expect(claude.written).toHaveLength(keys);
      expect(disk).not.toContain('screen/pressed');
      bot = await startBot();
      void bot.relay(claude);
      await vi.advanceTimersByTimeAsync(20_000);
    }
    return outcome(claude);
  }

  it.each<[string, () => FakeDialog, string]>([
    ['the note to a No', () => fakePermission(), 'No, use the staging one'],
    ['an answer to a question', () => fakeQuestion(), 'use the staging one'],
    ['one more answer to a question that takes several', () => fakeQuestion({ boxes: true }), '3. [✔] use the staging one'],
    ['a name in a field', () => fakeExport(), 'use the staging one'],
  ])('ends up as it would have, whichever key was the last: %s', async (_what, dialog, typed) => {
    const say = () => bot.say('use the staging one');
    const undisturbed = dialog();
    const expected = await given(say, undisturbed);
    expect(expected.answer ?? expected.screen).toContain(typed);

    for (let keys = 1; keys <= undisturbed.written.length; keys++) {
      expect(await given(say, dialog(), keys), `down after ${JSON.stringify(undisturbed.written.slice(0, keys))}`).toEqual(expected);
    }
  });

  it('goes on to the row that was tapped, also from one with another footer', async () => {
    const tap = () => bot.tap(1, '4. Chat about this');
    for (const keys of [1, 2, 3, 4]) {
      expect(await given(tap, fakeQuestion(), keys), `down after ${keys} keys`)
        .toMatchObject({ answer: 'Chat about this', chat: [[expect.stringContaining('✅ Answered: 4. Chat about this'), []]] });
    }
  });
});

describe('a dialog in a turn that is stopped', () => {
  it('is closed in the chat, with nothing pressed', async () => {
    const claude = askingFor('touch a');
    const relayed = bot.relay(claude);
    await vi.waitFor(() => expect(asked()).toHaveLength(1), WITHIN);
    bot.stop();

    expect(await relayed).toEqual({ kind: 'withdrawn' });
    expect(claude.answers).toEqual([]);
    expect(chat).toEqual([{ id: 1, text: expect.stringContaining('🚫'), buttons: [] }]);
  });
});

/** The bot of the moment dies as its Enter goes in, before it can note that. */
function diesOnEnter(claude: FakeClaude): void {
  const write = claude.write.bind(claude);
  const dying = bot;
  claude.write = (data) => {
    write(data);
    if (data === '\r') dying.dies();
  };
}
