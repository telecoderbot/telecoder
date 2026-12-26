import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Context } from 'grammy';
import type { MessageEntity } from 'grammy/types';
import {
  blockingModal, buildChoices, buildModalMessage, dialogLeftOpen, layOut, openDialogError, relayDialog, relayModal,
  typedInput,
  unansweredNote,
  type Asker, type ModalPty, type OpenDialog, type RelayHooks,
} from '../../src/claude/modal-relay.js';
import { memoryJournal } from '../../src/claude/journal.js';
import { parseModal } from '../../src/claude/tui-modal.js';
import { resolvePendingQuestion } from '../../src/claude/ask-user.js';
import { _resetTypedAnswersForTests, pickTaker } from '../../src/claude/typed-answer.js';

const SEP = '─'.repeat(120);

/** Copied off a live pty. Unnumbered rows, cursor on the destructive one. */
const trustDialog = [
  SEP,
  ' Accessing workspace:',
  ' /home/rik/dev/plainpost',
  " Claude Code'll be able to read, edit, and execute files here.",
  ' ❯ No, exit',
  '   Yes, I trust this folder',
  ' Enter to confirm · Esc to cancel',
].join('\n');

/** The same dialog after one ArrowDown. */
const trustDialogOnSecond = trustDialog
  .replace(' ❯ No, exit', '   No, exit')
  .replace('   Yes, I trust this folder', ' ❯ Yes, I trust this folder');

const inputBox = [SEP, '❯ ', SEP, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n');

/**
 * WebFetch's permission prompt off a live 2.1.284 pty, with the cursor on
 * `row`. It has no footer; its last row is where it ends.
 */
function fetchDialogAt(row: number): string {
  const rows = [
    '1. Yes',
    "2. Yes, and don't ask again for example.com",
    '3. No, and tell Claude what to do differently (esc)',
  ].map((text, i) => `${i === row ? ' ❯ ' : '   '}${text}`);
  return [
    SEP,
    ' Fetch',
    '',
    '   url: https://example.com/',
    '   prompt: What is the title of this page?',
    '   Claude wants to fetch content from example.com',
    '',
    ' Do you want to allow Claude to fetch this content?',
    ...rows,
  ].join('\n');
}

/**
 * A pty that moves its own cursor in response to arrow keys, the way claude's
 * dialogs do — so a test can tell a relay that verified the cursor from one
 * that merely hoped.
 */
function fakePty(screens: string[]): ModalPty & { written: string[] } {
  const written: string[] = [];
  let index = 0;
  return {
    written,
    write(data: string) {
      written.push(data);
      if (data === '\x1b[B' && index < screens.length - 1) index++;
      if (data === '\x1b[A' && index > 0) index--;
    },
    screen: () => screens[index],
  };
}

/** A message the fake Telegram was sent: its callback data, and the label on each button. */
interface Sent {
  text: string;
  keyboard?: string[][];
  /** Every button's text, in reading order. */
  buttons?: string[];
  /** The same texts as Telegram lays them out, row by row. */
  layout?: string[][];
  entities?: MessageEntity[];
}

/**
 * Captures what would be sent and edited. Messages are numbered from 1 in the
 * order they go out, which is what `edits` refers back to. `refuseEntities`
 * makes the fake Telegram 400 any send that carries formatting.
 */
function fakeCtx({ refuseEntities = false } = {}): {
  ctx: Context;
  sent: Sent[];
  edits: { messageId: number; text: string; entities?: MessageEntity[] }[];
} {
  const sent: Sent[] = [];
  const edits: { messageId: number; text: string; entities?: MessageEntity[] }[] = [];
  const ctx = {
    chat: { id: 42 },
    api: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sendMessage: vi.fn(async (chat: number, text: string, opts?: any) => {
        if (refuseEntities && opts?.entities) throw new Error("Bad Request: can't parse entities");
        const rows: { text: string; callback_data: string }[][] | undefined = opts?.reply_markup?.inline_keyboard;
        sent.push({
          text,
          keyboard: rows?.map((row) => row.map((b) => b.callback_data)),
          buttons: rows?.flat().map((b) => b.text),
          layout: rows?.map((row) => row.map((b) => b.text)),
          entities: opts?.entities,
        });
        return { message_id: sent.length, chat: { id: chat } };
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      editMessageText: vi.fn(async (_chat: number, messageId: number, text: string, opts?: any) => {
        edits.push({ messageId, text, entities: opts?.entities });
        return true;
      }),
      editMessageReplyMarkup: vi.fn(async () => true),
    },
  } as unknown as Context;
  return { ctx, sent, edits };
}

/** Whoever ran into the dialog, in chat 42. */
function asker(ctx: Context, stage: Asker['stage'], more: Partial<Asker> = {}): Asker {
  return { sessionKey: '42', ctx, cwd: '/tmp/x', stage, journal: memoryJournal(), ...more };
}

/** The pending-question id inside the first button's callback_data. */
function questionId(sent: { keyboard?: string[][] }[]): string {
  return sent[0].keyboard![0][0].split(':')[1];
}

/** Tap the button reading `label` on message `n` (from 1), once that message has gone out. */
async function tap(sent: Sent[], n: number, label: string): Promise<void> {
  await vi.waitFor(() => expect(sent).toHaveLength(n), { timeout: 3000 });
  const message = sent[n - 1];
  const index = message.buttons!.indexOf(label);
  expect(index, `"${label}" on message ${n}: ${message.buttons!.join(' | ')}`).toBeGreaterThanOrEqual(0);
  const [, id, choice] = message.keyboard!.flat()[index].split(':');
  resolvePendingQuestion(id, Number(choice));
}

/** Following a dialog with timings short enough for a test. */
const QUICK = { clearMs: 400, settleMs: 10 };

/**
 * `/mcp` as a live 2.1.310 pty runs it. Arrows move the cursor round the
 * list, wrapping at the ends; Enter opens the server under it, or runs the
 * action on a server's screen — Reconnect closes the menu; Esc steps back up
 * a level, to the top of the server list, and out of the menu from there.
 */
function fakeMcp(): ModalPty & { written: string[] } {
  const servers = ['✘ broken', '✔ telecoder-tools   9 tools', '✔ sjs-dev            111 tools'];
  const names = ['Broken', 'Claudegram-tools', 'Sjs-dev'];
  const actions = ['View tools', 'Reconnect', 'Disable'];
  let level: 'servers' | 'server' | 'closed' = 'servers';
  let cursor = 0;
  let server = 0;
  const written: string[] = [];
  const marked = (rows: string[]) => rows.map((row, i) => `${i === cursor ? '  ❯ ' : '    '}${row}`);
  return {
    written,
    write(data: string) {
      written.push(data);
      const rows = level === 'servers' ? servers.length : actions.length;
      if (data === '\x1b[B') cursor = (cursor + 1) % rows;
      else if (data === '\x1b[A') cursor = (cursor + rows - 1) % rows;
      else if (data === '\r' && level === 'servers') [level, server, cursor] = ['server', cursor, 0];
      else if (data === '\r' && level === 'server' && cursor === 1) level = 'closed';
      else if (data === '\x1b') [level, cursor] = [level === 'server' ? 'servers' : 'closed', 0];
    },
    screen() {
      if (level === 'closed') return inputBox;
      if (level === 'servers') {
        return [
          '❯ /mcp', '', SEP, '  Manage MCP servers', '  3 servers', '', '    Built-in MCPs (always available)',
          ...marked(servers),
          '', '  https://code.claude.com/docs/en/mcp for help', ' ↑/↓ to navigate · Enter to confirm · Esc to cancel',
        ].join('\n');
      }
      return [
        '❯ /mcp', '', SEP, `  ${names[server]} MCP Server`, '', '  Status:           ✔ connected', '',
        ...marked(actions.map((a, i) => `${i + 1}. ${a}`)),
        '', '  ↑/↓ to navigate · Enter to select · Esc to back',
      ].join('\n');
    },
  };
}

/**
 * `/mcp`'s tool list for a server with 111 tools, as a live 2.1.310 pty draws
 * it with the cursor on tool `cursor` (0-based): the first nineteen while the
 * cursor is among them, and past that the eighteen ending on the cursor, so
 * every press beyond the first screen moves every row.
 */
function mcpTools(cursor: number): string {
  const first = cursor < 19 ? 0 : cursor - 17;
  const last = cursor < 19 ? 18 : cursor;
  const tool = (i: number) => `tool_${String(i + 1).padStart(3, '0')}`;
  return [
    SEP, '  Tools for sjs-dev', '  111 tools', '',
    ...(first > 0 ? [`    ↑ ${first} more`] : []),
    ...Array.from({ length: last - first + 1 }, (_, k) => first + k)
      .map((i) => `${i === cursor ? '  ❯ ' : '    '}${tool(i)}`),
    ...(last < 110 ? [`    ↓ ${110 - last} more`] : []),
    '', '  ↑/↓ to navigate · Enter to select · Esc to back',
  ].join('\n');
}

/** That tool list in a pty: arrows move its cursor and stop at its ends. */
function fakeTools(start: number): ModalPty & { written: string[]; cursor: () => number } {
  let cursor = start;
  const written: string[] = [];
  return {
    written,
    cursor: () => cursor,
    write(data: string) {
      written.push(data);
      if (data === '\x1b[B') cursor = Math.min(110, cursor + 1);
      if (data === '\x1b[A') cursor = Math.max(0, cursor - 1);
    },
    screen: () => mcpTools(cursor),
  };
}

/**
 * Claude's own permission prompt, copied verbatim off a live pty running in
 * manual mode. This is the dialog that made the mid-turn relay necessary: it
 * opens two tool calls into a turn, with nobody holding the arguments that
 * would say where to ask about it, and until the end-of-turn check learned to
 * look for it the turn simply sat here until the hard ceiling — two hours, by
 * default.
 *
 * Note where the rows stop. `Do you want to proceed?` is indented one column
 * and the rows three, so the walk out from the cursor fences on it; the tip
 * and the command preview above are never reached.
 */
const permissionPrompt = [
  '❯ Use the Bash tool to run: touch probe.txt',
  "● I'll run that command.",
  '● Bash(touch probe.txt)',
  '  ⎿  Waiting…',
  SEP,
  ' Bash command',
  ' Tip: auto mode handles these prompts for you — choose "switch to auto mode" below',
  '   touch probe.txt',
  '   Create an empty probe.txt file',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. Yes, and always allow access to /tmp/tc-perm-tIf6Th from this project',
  '   3. Yes, and switch to auto mode · auto mode handles these prompts for you',
  '   4. No',
  ' Esc to cancel · Tab to amend',
].join('\n');

/**
 * An ordinary turn in progress. Claude draws its input box for the whole of
 * one — measured at 300 samples across a live multi-tool turn, it was present
 * on every single one — which is what makes the box's absence a safe signal
 * that something is blocking. A false positive here interrupts healthy work.
 */
const working = [
  '● Bash(touch probe.txt)',
  '  ⎿  Done',
  '✶ Percolating… (29s)',
  SEP,
  '❯ ',
  SEP,
  '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← for agents     ● high · /effort',
].join('\n');

describe('blockingModal', () => {
  it('sees claude\'s permission prompt, which opens mid-turn', () => {
    const modal = blockingModal(permissionPrompt);
    expect(modal?.title).toBe('Bash command');
    expect(modal?.options.map((o) => o.label)).toEqual([
      'Yes',
      'Yes, and always allow access to /tmp/tc-perm-tI…',
      'Yes, and switch to auto mode · auto mode handle…',
      'No',
    ]);
    expect(modal?.highlighted).toBe(0);
  });

  it('offers every row plus the footer keys that answer it', () => {
    // Not `Tab to amend`: that opens a text field on the highlighted row, so
    // pressing it left the dialog up and failed the turn.
    expect(buildChoices(blockingModal(permissionPrompt)!).map((c) => c.label)).toEqual([
      '1. Yes',
      '2. Yes, and always allow access to /tmp/tc-perm-tI…',
      '3. Yes, and switch to auto mode · auto mode handle…',
      '4. No',
      'Esc — cancel',
    ]);
  });

  it('is null while a turn is merely working, where the box is still drawn', () => {
    // The expensive mistake in the other direction: relaying this would
    // interrupt a turn that was going perfectly well.
    expect(blockingModal(working)).toBeNull();
  });

  it('is null on an idle input box', () => {
    expect(blockingModal(inputBox)).toBeNull();
  });

  it('is null on a half-drawn screen it cannot read as a dialog', () => {
    expect(blockingModal('● Loading conversation…')).toBeNull();
  });

  it('sees WebFetch\'s prompt, which has no footer to find it by', () => {
    // Missed, it sat mid-turn until the hard ceiling with nobody asked.
    expect(blockingModal(fetchDialogAt(0))?.options).toHaveLength(3);
  });
});

describe('buildChoices', () => {
  it('offers the numbered rows plus the footer keys that answer', () => {
    const modal = parseModal([
      SEP,
      '  Select model',
      '  ❯ 1. Default (recommended)',
      '    2. Opus (1M context)',
      '  Enter to set as default · s to use this session only · Esc to cancel',
    ].join('\n'))!;
    expect(buildChoices(modal).map((c) => c.label)).toEqual([
      '1. Default (recommended)',
      '2. Opus (1M context)',
      's — use this session only',
      'Esc — cancel',
    ]);
  });

  it('drops Enter when rows exist, since picking a row already presses it', () => {
    // The regression this guards: with no rows parsed, the only button was
    // "Enter — confirm", and confirming the trust dialog exits claude.
    const modal = parseModal(trustDialog)!;
    expect(buildChoices(modal).map((c) => c.label)).toEqual([
      'No, exit',
      'Yes, I trust this folder',
      'Esc — cancel',
    ]);
  });

  it('keeps Enter when the dialog has no rows to pick', () => {
    const modal = parseModal([
      SEP, '  Background', '  No tasks currently running',
      '  ↑/↓ to select · Enter to view · Esc to close',
    ].join('\n'))!;
    expect(buildChoices(modal).map((c) => c.label)).toEqual(['Enter — view', 'Esc — close']);
  });

  it('never offers navigation keys, which answer nothing', () => {
    const modal = parseModal([
      SEP, '  Settings', '  Type to filter · Enter/↓ to select · ↑ to tabs · Esc to clear',
    ].join('\n'))!;
    expect(buildChoices(modal).every((c) => !c.label.startsWith('↑'))).toBe(true);
  });

  it('offers every row a long list draws, and a way on past each end of it', () => {
    // Seven buttons was the cap, which reached as far as /mcp's seventh tool.
    expect(buildChoices(parseModal(mcpTools(19))!).map((c) => c.label)).toEqual([
      '↑ Scroll up (2 more)',
      ...Array.from({ length: 18 }, (_, k) => `tool_${String(k + 3).padStart(3, '0')}`),
      '↓ Scroll down (91 more)',
      'Esc — back',
    ]);
  });
});

describe('relayModal', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('answers a footerless dialog the same way, walking to the row first', async () => {
    const pty = fakePty([fetchDialogAt(0), fetchDialogAt(1), fetchDialogAt(2)]);
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    // Its rows and nothing else: with no footer, no key is named to offer.
    expect(sent[0].keyboard).toHaveLength(4);
    resolvePendingQuestion(questionId(sent), 1); // "Yes, and don't ask again"

    expect(await pending).toMatchObject({ kind: 'answered', label: "2. Yes, and don't ask again for example.com" });
    expect(pty.written).toEqual(['\x1b[B', '\r']);
  });

  it('walks to the chosen row and commits once the cursor lands', async () => {
    const pty = fakePty([trustDialog, trustDialogOnSecond]);
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'before-prompt', { cwd: '/home/rik/dev/plainpost' }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    resolvePendingQuestion(questionId(sent), 1); // "Yes, I trust this folder"

    expect(await pending).toMatchObject({ kind: 'answered', label: 'Yes, I trust this folder' });
    expect(pty.written).toEqual(['\x1b[B', '\r']);
  });

  it('presses a footer key directly, with no arrows', async () => {
    const pty = fakePty([trustDialog]);
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'before-prompt'));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    resolvePendingQuestion(questionId(sent), 2); // "Esc — cancel"

    expect(await pending).toMatchObject({ kind: 'answered', label: 'Esc — cancel' });
    expect(pty.written).toEqual(['\x1b']);
  });

  it('presses nothing when the dialog has gone by the time the answer comes', async () => {
    // A key means something else once its dialog has gone: at the input box a
    // letter is typed into the next message, and Enter sends whatever is there.
    let screen = trustDialog;
    const written: string[] = [];
    const pty: ModalPty = { write: (data) => { written.push(data); }, screen: () => screen };
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'before-prompt'));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    screen = inputBox;
    resolvePendingQuestion(questionId(sent), 2); // "Esc — cancel"

    expect(await pending).toEqual({ kind: 'failed', why: 'the dialog changed before your answer reached it' });
    expect(written).toEqual([]);
  });

  it('picks a row of a list that has scrolled, though its rows move under the cursor', async () => {
    // Past its first screen /mcp's tool list keeps the cursor on its bottom
    // row, so the row asked for is never at the index it was asked at. Checked
    // by index, the walk reached tool_030 and then refused to press it.
    const pty = fakeTools(36);
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await tap(sent, 1, 'tool_030');

    expect(await pending).toMatchObject({ kind: 'answered', label: 'tool_030' });
    expect(pty.cursor()).toBe(29);
    expect(pty.written).toEqual([...Array<string>(7).fill('\x1b[A'), '\r']);
  });

  it('still refuses a scrolled list\'s row when the cursor reached another', async () => {
    // A list that moves two rows a press: the walk ends on tool_023.
    const pty = fakeTools(36);
    const write = pty.write.bind(pty);
    pty.write = (data) => { write(data); if (data === '\x1b[A') write(data); };
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await tap(sent, 1, 'tool_030');

    expect(await pending).toEqual({ kind: 'failed', why: 'the cursor stopped on "tool_023", not "tool_030"' });
    expect(pty.written).not.toContain('\r');
  });

  it('scrolls a long list on by a screenful, skipping none of it and committing nothing', async () => {
    const pty = fakeTools(0);
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await tap(sent, 1, '↓ Scroll down (92 more)');

    expect(await pending).toMatchObject({ kind: 'answered', label: '↓ Scroll down (92 more)' });
    // tool_019 ended the first screen, and tool_020 starts this one.
    const now = parseModal(pty.screen())!;
    expect(now.options[0].text).toBe('tool_020');
    expect(now.more).toEqual({ above: 19, below: 74 });
    expect(pty.written.every((key) => key === '\x1b[B')).toBe(true);
  });

  it('scrolls back up a screenful the same way', async () => {
    const pty = fakeTools(36);
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await tap(sent, 1, '↑ Scroll up (19 more)');

    expect(await pending).toMatchObject({ kind: 'answered' });
    // tool_020 started the screen it left, and ends this one.
    const now = parseModal(pty.screen())!;
    expect(now.options.at(-1)!.text).toBe('tool_020');
    expect(now.more.above).toBe(2);
  });

  it('refuses to commit when the cursor does not land where it was sent', async () => {
    // A dialog that ignores arrow keys: every read shows the cursor on row 1.
    const pty = fakePty([trustDialog]);
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'before-prompt'));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    resolvePendingQuestion(questionId(sent), 1); // ask for row 2

    const outcome = await pending;
    expect(outcome.kind).toBe('failed');
    // The point of the whole exercise: no Enter followed the failed walk.
    expect(pty.written).not.toContain('\r');
  });

  it('presses nothing when the question times out', async () => {
    const pty = fakePty([trustDialog]);
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'before-prompt'));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    resolvePendingQuestion(questionId(sent), 99); // out of range → resolves null

    expect(await pending).toEqual({ kind: 'timeout', told: true });
    expect(pty.written).toEqual([]);
  });

  it('closes the question when nobody answers in time', async () => {
    // Left up, its buttons would look live while nothing was waiting on them
    // any more: a tap on one would only get the "expired" toast.
    vi.useFakeTimers();
    const pty = fakePty([trustDialog]);
    const { ctx, sent, edits } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'before-prompt'));
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

    expect(await pending).toEqual({ kind: 'timeout', told: true });
    expect(pty.written).toEqual([]);
    // With the entities it went out with — an edit without them would strip
    // the dialog back to plain text just as it closes.
    expect(sent[0].entities?.length).toBeGreaterThan(0);
    expect(edits).toEqual([{
      messageId: 1,
      text: `${sent[0].text}\n\n⏱️ ${unansweredNote('before-prompt')}`,
      entities: sent[0].entities,
    }]);
  });

  it('says on the dialog itself what an unanswered dialog means for the turn', async () => {
    // The whole notice is this one line. A second message beside it, headed
    // "❌ Error", made a pause look like a breakage.
    expect(unansweredNote('mid-turn')).toBe(
      'No answer within 10 min, so I left the dialog alone. Claude Code is paused on it '
      + 'until your next message, which brings its buttons back.',
    );
    expect(unansweredNote('before-prompt')).toBe(
      "No answer within 10 min, so I left the dialog alone and your message wasn't delivered. "
      + "Send it again to get the dialog's buttons back.",
    );

    vi.useFakeTimers();
    const pty = fakePty([trustDialog]);
    const { ctx, sent, edits } = fakeCtx();
    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

    expect(await pending).toEqual({ kind: 'timeout', told: true });
    expect(edits[0].text).toBe(`${sent[0].text}\n\n⏱️ ${unansweredNote('mid-turn')}`);
  });

  it('reports a note that never reached the dialog, so it can be said elsewhere', async () => {
    vi.useFakeTimers();
    const pty = fakePty([trustDialog]);
    const { ctx } = fakeCtx();
    vi.mocked(ctx.api.editMessageText).mockRejectedValue(new Error('Bad Request: message is too long'));

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

    expect(await pending).toEqual({ kind: 'timeout', told: false });
    // The keyboard still comes down on its own.
    expect(ctx.api.editMessageReplyMarkup).toHaveBeenCalledTimes(1);
  });

  it('presses nothing when the user leaves it alone', async () => {
    const pty = fakePty([trustDialog]);
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'before-prompt'));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    resolvePendingQuestion(questionId(sent), 3); // the trailing "Leave it alone"

    expect((await pending).kind).toBe('declined');
    expect(pty.written).toEqual([]);
  });

  it('relays an unparseable screen as text, with no buttons and no keys', async () => {
    const pty = fakePty([inputBox]);
    const { ctx, sent } = fakeCtx();

    expect((await relayModal(pty, asker(ctx, 'before-prompt'))).kind).toBe('declined');
    expect(pty.written).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it('shows claude\'s own dialog text in the message', async () => {
    const pty = fakePty([trustDialog]);
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'before-prompt', { cwd: '/home/rik/dev/plainpost' }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].text).toContain('Yes, I trust this folder');
    expect(sent[0].text).toContain('/home/rik/dev/plainpost');

    resolvePendingQuestion(questionId(sent), 3);
    await pending;
  });

  it('sends the dialog plain when Telegram refuses its formatting, buttons and all', async () => {
    // Without the buttons there is no answering the dialog from the chat, so
    // formatting is the thing to give up.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pty = fakePty([trustDialog]);
    const { ctx, sent } = fakeCtx({ refuseEntities: true });

    const pending = relayModal(pty, asker(ctx, 'before-prompt'));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].entities).toBeUndefined();
    expect(sent[0].keyboard).toHaveLength(4);

    resolvePendingQuestion(questionId(sent), 3);
    await pending;
  });
});

describe('relayDialog', () => {
  it('follows /mcp from its server list into a server\'s screen and back out', async () => {
    // The first tap used to open the server's screen and end the turn there,
    // calling the menu still open: it could be opened from the chat, never used.
    const pty = fakeMcp();
    const { ctx, sent } = fakeCtx();

    const pending = relayDialog(pty, asker(ctx, 'mid-turn'), QUICK);
    await tap(sent, 1, '✔ sjs-dev 111 tools');
    await tap(sent, 2, 'Esc — back');
    await tap(sent, 3, 'Esc — cancel');

    expect(await pending).toMatchObject({ kind: 'closed', label: 'Esc — cancel' });
    expect(sent[1].text).toContain('Sjs-dev MCP Server');
    expect(sent[2].text).toContain('Manage MCP servers');
    expect(pty.written).toEqual(['\x1b[B', '\x1b[B', '\r', '\x1b', '\x1b']);
  });

  it('ends on whichever press closes the menu, however deep in it that is', async () => {
    const pty = fakeMcp();
    const { ctx, sent } = fakeCtx();

    const pending = relayDialog(pty, asker(ctx, 'mid-turn'), QUICK);
    await tap(sent, 1, '✔ sjs-dev 111 tools');
    await tap(sent, 2, '2. Reconnect');

    expect(await pending).toMatchObject({ kind: 'closed', label: '2. Reconnect' });
    expect(sent).toHaveLength(2);
  });

  it('stops where the user leaves it alone, pressing nothing there', async () => {
    const pty = fakeMcp();
    const { ctx, sent } = fakeCtx();

    const pending = relayDialog(pty, asker(ctx, 'mid-turn'), QUICK);
    await tap(sent, 1, '✔ sjs-dev 111 tools');
    await tap(sent, 2, '✋ Leave it alone');

    expect(await pending).toEqual({ kind: 'declined', why: 'you chose to leave it alone' });
    expect(pty.written).toEqual(['\x1b[B', '\x1b[B', '\r']);
  });

  it('counts the dialog still open only when a press changed nothing', async () => {
    // The cursor moves, but Enter does nothing: the screen stays exactly as it
    // was when Enter went in, and there is no next screen to offer.
    const pty = fakePty([trustDialog, trustDialogOnSecond]);
    const { ctx, sent } = fakeCtx();

    const pending = relayDialog(pty, asker(ctx, 'before-prompt'), QUICK);
    await tap(sent, 1, 'Yes, I trust this folder');

    expect(await pending).toEqual({ kind: 'still-open', label: 'Yes, I trust this folder' });
    expect(sent).toHaveLength(1);
  });
});

/**
 * A Bash prompt off a live pty running claude 2.1.284, blank rows and all.
 * The shape that used to reach the chat as a wall of gutters and cursor glyphs.
 */
const bashPrompt = [
  SEP,
  ' Bash command',
  '',
  "   │ cd /tmp/tc-probe && python3 - <<'EOF'",
  '   │ import json',
  "   │ r = json.load(open('record.json'))",
  "   │ print({k: v for k, v in r.items() if k != 'skip'})",
  '   │ EOF',
  "   │ git log -1 --format='%h %s' -- record.json",
  '   Count the entries in the probe record',
  '',
  ' Contains brace with quote character (expansion obfuscation)',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. No',
  '',
  ' Esc to cancel · Tab to amend',
].join('\n');

/** Each entity as the text it covers, so an assertion reads like the message. */
function styled(message: { text: string; entities: MessageEntity[] }): [string, string][] {
  return message.entities.map((e) => [e.type, message.text.slice(e.offset, e.offset + e.length)]);
}

describe('openDialogError', () => {
  const open: OpenDialog[] = [
    { kind: 'timeout', told: false },
    { kind: 'declined', why: 'you chose to leave it alone' },
    { kind: 'failed', why: 'the cursor stopped on option 1, not 2' },
    { kind: 'still-open', label: '1. Yes' },
  ];

  it('says the message wasn\'t delivered only before it was', () => {
    // Mid-turn it went in long before the dialog opened; saying otherwise
    // sent people off to resend a message claude already had.
    for (const dialog of open) {
      expect(openDialogError(dialog, 'before-prompt'), dialog.kind).toMatch(/your message wasn't delivered/i);
      expect(openDialogError(dialog, 'mid-turn'), dialog.kind).not.toContain('delivered');
      expect(openDialogError(dialog, 'mid-turn'), dialog.kind).toContain('stopped waiting on this turn');
    }
  });

  it('keeps the reason a relay gave up', () => {
    expect(openDialogError(open[1], 'mid-turn'))
      .toBe('I stopped waiting on this turn — you chose to leave it alone. Claude Code is still paused on that dialog.');
  });

  it('marks only an unanswered dialog as a pause, and carries whether the chat was told', () => {
    expect(dialogLeftOpen({ kind: 'timeout', told: true }, 'mid-turn')).toMatchObject({ unanswered: true, told: true });
    expect(dialogLeftOpen({ kind: 'timeout', told: false }, 'mid-turn')).toMatchObject({
      unanswered: true,
      told: false,
      message: openDialogError({ kind: 'timeout', told: false }, 'mid-turn'),
    });
    for (const dialog of open.slice(1)) {
      expect(dialogLeftOpen(dialog, 'mid-turn'), dialog.kind).toMatchObject({ unanswered: false, told: false });
    }
  });

  it('points a dialog left open mid-turn at the next message, which offers it again', () => {
    expect(openDialogError({ kind: 'timeout', told: false }, 'mid-turn')).toMatch(/next message, which brings its buttons back\.$/);
    expect(openDialogError({ kind: 'still-open', label: '1. Yes' }, 'mid-turn'))
      .toBe('I pressed "1. Yes", but Claude Code\'s dialog is still open, so I stopped waiting on this turn. '
        + 'Your next message brings its buttons back.');
  });
});

describe('buildModalMessage', () => {
  it('lays a Bash prompt out for a phone', () => {
    const message = buildModalMessage(parseModal(bashPrompt)!, '/tmp/tc-probe', 'mid-turn');
    const command = [
      "cd /tmp/tc-probe && python3 - <<'EOF'",
      'import json',
      "r = json.load(open('record.json'))",
      "print({k: v for k, v in r.items() if k != 'skip'})",
      'EOF',
      "git log -1 --format='%h %s' -- record.json",
    ].join('\n');

    expect(message.text).toBe([
      '⌨️ Claude Code needs an answer',
      'Project: tc-probe',
      '',
      'Bash command',
      '',
      command,
      'Count the entries in the probe record',
      '',
      'Contains brace with quote character (expansion obfuscation)',
      '',
      'Do you want to proceed?',
      '1. Yes',
      '2. No',
      '',
      "Tap your answer and I'll press it in Claude Code so it can carry on.",
      '✏️ Or send a message saying what Claude should do instead. That answers No, with your note.',
    ].join('\n'));
    expect(styled(message)).toEqual([
      ['bold', 'Claude Code needs an answer'],
      ['bold', 'tc-probe'],
      ['bold', 'Bash command'],
      ['pre', command],
      ['bold', 'Do you want to proceed?'],
      ['italic', "Tap your answer and I'll press it in Claude Code so it can carry on.\n"
        + '✏️ Or send a message saying what Claude should do instead. That answers No, with your note.'],
    ]);
  });

  it('leaves no cursor glyph, gutter or diff fence in the chat', () => {
    const edit = parseModal([
      SEP, ' Edit file', ' notes.txt', '╌'.repeat(120), ' 1  hello', ' 2 -world', ' 2 +there', '╌'.repeat(120),
      ' Do you want to make this edit to notes.txt?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel · Tab to amend',
    ].join('\n'))!;
    for (const modal of [parseModal(bashPrompt)!, edit, parseModal(trustDialog)!, parseModal(permissionPrompt)!]) {
      expect(buildModalMessage(modal, '/tmp/x', 'mid-turn').text).not.toMatch(/[❯│╌─]/);
    }
    expect(styled(buildModalMessage(edit, '/tmp/x', 'mid-turn'))).toContainEqual(['pre', '1  hello\n2 -world\n2 +there']);
  });

  it('writes out in full each row its button clips, keyed by the same number', () => {
    const { text } = buildModalMessage(parseModal(permissionPrompt)!, '/tmp/x', 'mid-turn');
    expect(text).toContain('2. Yes, and always allow access to /tmp/tc-perm-tIf6Th from this project');
    // Unnumbered rows get a bullet instead, so they still read as choices.
    expect(buildModalMessage(parseModal(trustDialog)!, '/tmp/x', 'mid-turn').text)
      .toContain('• No, exit\n• Yes, I trust this folder');
  });

  it('says how much of a long list is out of sight, at the end it is out past', () => {
    const { text } = buildModalMessage(parseModal(mcpTools(19))!, '/tmp/x', 'mid-turn');
    expect(text).toContain('↑ 2 more\n• tool_003');
    expect(text).toContain('• tool_020\n↓ 91 more');
  });

  it('says what the tap leads to: the message it is holding, or the turn carrying on', () => {
    const modal = parseModal(trustDialog)!;
    expect(buildModalMessage(modal, '/tmp/x', 'before-prompt').text).toMatch(/then send your message\.$/);
    expect(buildModalMessage(modal, '/tmp/x', 'mid-turn').text).toMatch(/so it can carry on\.$/);
  });

  it('asks for no tap when the dialog offers nothing to press', () => {
    const modal = parseModal([SEP, '  Background', '  No tasks currently running', '  ↑/↓ to select'].join('\n'))!;
    const { text } = buildModalMessage(modal, '/tmp/x', 'before-prompt');
    expect(text).toMatch(/needs someone at the terminal\.$/);
    expect(text).not.toContain('Tap');
  });
});

/**
 * `/rewind`'s second screen in a pty, as measured on claude 2.1.326: six
 * choices in a window of five that moves when the cursor steps past its edge,
 * a bare arrow on the edge row the list goes on past, and a cursor that wraps.
 * A Summarize row reads longer with the cursor on it.
 */
function fakeRewindChoices(): ModalPty & { written: string[]; cursor: () => number; closedOn: () => number | null } {
  const rows = [
    'Restore code and conversation', 'Restore conversation', 'Restore code',
    'Summarize from here', 'Summarize up to here', 'Never mind',
  ];
  let cursor = 0;
  let first = 0;
  let closedOn: number | null = null;
  const written: string[] = [];
  return {
    written,
    cursor: () => cursor,
    closedOn: () => closedOn,
    write(data: string) {
      written.push(data);
      if (data === '\x1b[B') cursor = (cursor + 1) % rows.length;
      if (data === '\x1b[A') cursor = (cursor + rows.length - 1) % rows.length;
      if (data === '\r') closedOn = cursor;
      if (cursor < first) first = cursor;
      if (cursor > first + 4) first = cursor - 4;
    },
    screen() {
      if (closedOn !== null) return inputBox;
      const shown = rows.slice(first, first + 5).map((text, i) => {
        const n = first + i;
        const mark = n === cursor ? '❯' : i === 0 && first > 0 ? '↑' : i === 4 && n < rows.length - 1 ? '↓' : ' ';
        const suffix = n === cursor && /^Summarize/.test(text) ? ': add context (optional)' : '';
        return `  ${mark} ${n + 1}. ${text}${suffix}`;
      });
      return [
        SEP, '  Rewind', '  Restore to the point before you sent this message:',
        '  │ reply with just the number 5', '  The conversation goes back to before this message.',
        ...shown,
        '  ⚠ Restored files go back whole, losing later changes by anyone.',
      ].join('\n');
    },
  };
}

/** `/export`'s file-name screen in a pty: Ctrl+U empties the field, text goes in at its end. */
function fakeExport(): ModalPty & { written: string[]; value: () => string } {
  const box = '─'.repeat(114);
  let value = '2026-11-28-conversation.txt';
  let saved = false;
  const written: string[] = [];
  return {
    written,
    value: () => value,
    write(data: string) {
      written.push(data);
      if (data === '\x15') value = '';
      else if (data === '\r') saved = true;
      else if (data !== '\x1b') value += data;
    },
    screen: () => (saved ? inputBox : [
      '❯ /export', SEP, '  Export conversation', '  File name',
      `  ╭${box}╮`, `  │ ${value.padEnd(113)}│`, `  ╰${box}╯`,
      '  Enter to save · Esc to go back',
    ].join('\n')),
  };
}

/**
 * The permission prompt in a pty, as measured: Tab turns the row under the
 * cursor into a note, on Yes and on No alike, and what is typed then replaces
 * the row's invitation. `deaf` makes it ignore Tab.
 */
function fakePermission({ deaf = false } = {}): ModalPty & { written: string[]; answer: () => string | null } {
  const rows = ['Yes', 'Yes, and always allow access to /tmp/x from this project', 'Yes, and switch to auto mode', 'No'];
  const invites: Record<number, string> = { 0: 'and tell Claude what to do next', 3: 'and tell Claude what to do differently' };
  let cursor = 0;
  let amending = false;
  let note = '';
  let answer: string | null = null;
  const written: string[] = [];
  return {
    written,
    answer: () => answer,
    write(data: string) {
      written.push(data);
      if (data === '\x1b[B') cursor = Math.min(3, cursor + 1);
      else if (data === '\x1b[A') cursor = Math.max(0, cursor - 1);
      else if (data === '\t') amending = !deaf && cursor in invites;
      else if (data === '\r') answer = amending ? `${rows[cursor]}, ${note}` : rows[cursor];
      else if (amending) note += data;
    },
    screen() {
      if (answer !== null) return working;
      const drawn = rows.map((text, i) => {
        const amended = amending && i === cursor ? `${text}, ${note || invites[i]}` : text;
        return ` ${i === cursor ? '❯' : ' '} ${i + 1}. ${amended}`;
      });
      return [
        SEP, ' Bash command', '   touch probe.txt', '   Create an empty probe.txt file', ' Do you want to proceed?',
        ...drawn,
        amending ? ' Esc to cancel' : ' Esc to cancel · Tab to amend',
      ].join('\n');
    },
  };
}

/** One sent after whatever was asked. */
const NEXT_MESSAGE = { message_id: 1_000_000 };

/** Send `text` to the dialog on message `n`, the way captureTypedAnswers hands a message over. */
async function type(sent: Sent[], n: number, text: string): Promise<void> {
  // The dialog opens to messages a moment after its own message has gone out.
  await vi.waitFor(() => {
    expect(sent).toHaveLength(n);
    expect(pickTaker('42', NEXT_MESSAGE), 'a dialog open to typed text').toBeDefined();
  }, { timeout: 3000 });
  const taker = pickTaker('42', NEXT_MESSAGE);
  const msgCtx = { from: { id: 1 }, react: vi.fn(async () => true) } as unknown as Context;
  expect(await taker!.take(msgCtx, text)).toBe(true);
}

describe('a windowed list', () => {
  afterEach(() => vi.restoreAllMocks());

  it('offers the row on the window\'s edge, and a way past it that names no count', () => {
    const choices = buildChoices(parseModal(fakeRewindChoices().screen())!);
    expect(choices.map((c) => c.label)).toEqual([
      '1. Restore code and conversation', '2. Restore conversation', '3. Restore code',
      '4. Summarize from here', '5. Summarize up to here', '↓ Scroll down',
    ]);
    expect(buildModalMessage(parseModal(fakeRewindChoices().screen())!, '/tmp/x', 'mid-turn').text)
      .toContain('5. Summarize up to here\n↓ more');
  });

  it('picks a row that reads longer once the cursor is on it', async () => {
    const pty = fakeRewindChoices();
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await tap(sent, 1, '4. Summarize from here');

    expect(await pending).toMatchObject({ kind: 'answered', option: { number: 4, text: 'Summarize from here' } });
    expect(pty.closedOn()).toBe(3);
  });

  it('brings the next row into view, and steps back so the edge can show what lies past it', async () => {
    const pty = fakeRewindChoices();
    const { ctx, sent } = fakeCtx();

    const pending = relayDialog(pty, asker(ctx, 'mid-turn'), QUICK);
    await tap(sent, 1, '↓ Scroll down');
    // Four steps to the edge, one past it, one back. Nothing committed.
    await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 3000 });
    expect(pty.written).toEqual([...Array<string>(5).fill('\x1b[B'), '\x1b[A']);
    expect(sent[1].buttons).toEqual([
      '↑ Scroll up', '2. Restore conversation', '3. Restore code', '4. Summarize from here',
      '5. Summarize up to here: add context (optional)', '6. Never mind', '✋ Leave it alone',
    ]);

    await tap(sent, 2, '6. Never mind');
    expect(await pending).toMatchObject({ kind: 'closed', label: '6. Never mind' });
    expect(pty.closedOn()).toBe(5);
  });

  it('hands back the answers that closed a dialog, in order', async () => {
    const pty = fakeMcp();
    const { ctx, sent } = fakeCtx();

    const pending = relayDialog(pty, asker(ctx, 'mid-turn'), QUICK);
    await tap(sent, 1, '✔ sjs-dev 111 tools');
    await tap(sent, 2, '2. Reconnect');

    const outcome = await pending;
    expect(outcome.kind).toBe('closed');
    const steps = outcome.kind === 'closed' ? outcome.steps : [];
    expect(steps.map((step) => [step.dialog.title, step.option?.text])).toEqual([
      ['Manage MCP servers', '✔ sjs-dev'],
      ['Sjs-dev MCP Server', 'Reconnect'],
    ]);
  });
});

describe('typing into a dialog', () => {
  afterEach(() => {
    _resetTypedAnswersForTests();
    vi.restoreAllMocks();
  });

  it('says where a message would go, and only for a dialog that has a place for one', () => {
    expect(typedInput(parseModal(fakeExport().screen())!)).toBe('field');
    expect(typedInput(parseModal(permissionPrompt)!)).toBe('note');
    // No `Tab to amend`, or no row that says No and nothing else.
    expect(typedInput(parseModal(trustDialog)!)).toBeNull();
    expect(typedInput(parseModal(fetchDialogAt(0))!)).toBeNull();
    expect(typedInput(parseModal(permissionPrompt.replace('   4. No', '   4. No, exit'))!)).toBeNull();
  });

  it('takes no message for a dialog with no place for one', async () => {
    const pty = fakePty([trustDialog]);
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(pickTaker('42', NEXT_MESSAGE)).toBeUndefined();
    expect(sent[0].text).not.toContain('✏️');

    resolvePendingQuestion(questionId(sent), 2);
    await pending;
  });

  it('types a message into the field in place of what it held, and commits nothing', async () => {
    const pty = fakeExport();
    const { ctx, sent, edits } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].text).toContain("✏️ Send a message and I'll type it into the field");
    await type(sent, 1, 'notes for\nmonday.txt');

    expect(await pending).toMatchObject({ kind: 'answered', label: 'typed “notes for monday.txt”' });
    expect(pty.value()).toBe('notes for monday.txt');
    expect(pty.written).toEqual(['\x15', 'notes for monday.txt']);
    // The question closes on what was typed, and stops taking messages.
    expect(edits.at(-1)!.text).toContain('✏️ notes for monday.txt');
    expect(pickTaker('42', NEXT_MESSAGE)).toBeUndefined();
  });

  it('shows the dialog again once it holds the text, for a tap to commit', async () => {
    const pty = fakeExport();
    const { ctx, sent } = fakeCtx();

    const pending = relayDialog(pty, asker(ctx, 'mid-turn'), QUICK);
    await type(sent, 1, 'monday.txt');
    await tap(sent, 2, 'Enter — save');

    expect(await pending).toMatchObject({ kind: 'closed', label: 'Enter — save' });
    expect(sent[1].text).toContain('monday.txt');
    expect(pty.written).toEqual(['\x15', 'monday.txt', '\r']);
  });

  it('keeps anything a terminal would act on out of what it types', async () => {
    const pty = fakeExport();
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await type(sent, 1, 'a\x1b[Ab\r\nc\td');

    await pending;
    expect(pty.written).toEqual(['\x15', 'a [Ab c d']);
  });

  it('reports a field that did not take the text', async () => {
    const pty = fakeExport();
    const write = pty.write.bind(pty);
    pty.write = (data) => { if (data === '\x15' || data === '\x1b') write(data); else pty.written.push(data); };
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await type(sent, 1, 'monday.txt');

    expect(await pending).toEqual({ kind: 'failed', why: "the dialog's field didn't take the text" });
  });

  it('answers a permission prompt No with the message as its note', async () => {
    const pty = fakePermission();
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await type(sent, 1, 'use the staging database instead');

    expect(await pending).toMatchObject({ kind: 'answered', label: 'No — use the staging database instead' });
    // To No, never to the Yes the cursor starts on.
    expect(pty.answer()).toBe('No, use the staging database instead');
    expect(pty.written).toEqual(['\x1b[B', '\x1b[B', '\x1b[B', '\t', 'use the staging database instead', '\r']);
  });

  it('presses Enter on no note the row did not open for', async () => {
    const pty = fakePermission({ deaf: true });
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await type(sent, 1, '1');

    expect(await pending).toEqual({ kind: 'failed', why: "the dialog didn't open a note on its No row" });
    // Nothing typed at the list, where a digit picks a row, and nothing committed.
    expect(pty.written).toEqual(['\x1b[B', '\x1b[B', '\x1b[B', '\t']);
    expect(pty.answer()).toBeNull();
  });

  it('still takes a tap on a dialog that also takes a message', async () => {
    const pty = fakePermission();
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await tap(sent, 1, '1. Yes');

    expect(await pending).toMatchObject({ kind: 'answered', label: '1. Yes' });
    expect(pty.answer()).toBe('Yes');
    expect(pickTaker('42', NEXT_MESSAGE)).toBeUndefined();
  });
});

/**
 * The Settings dialog in a pty, as measured on 2.1.326: `/status`, `/config`
 * and `/usage` are tabs of one dialog. The keys go to one of three places on
 * the Config tab, the tabs, the search box or the list, and ↓ and ↑ move
 * between them before they move the cursor. Only colour says which tab is
 * open and whether the list has the keys, so this pty has marks too.
 */
function fakeSettings(
  { tab = 1, focus = 'search' as 'tabs' | 'search' | 'list', stuckTabs = false } = {},
): ModalPty & { written: string[]; marks(): string; values: () => string[]; where: () => string } {
  const names = ['Status', 'Config', 'Usage'];
  const rows = ['Auto-compact', 'Show tips', 'Reduce motion', 'Thinking mode', 'Verbose output'];
  const values = ['on', 'on', 'off', 'on', 'off'];
  let cursor = 0;
  let query = '';
  let closed = false;
  const written: string[] = [];

  const strip = (): string => `  Settings ${names.map((name) => ` ${name} `).join(' ')}`.trimEnd();
  const lines = (): string[] => {
    if (closed) return inputBox.split('\n');
    if (tab !== 1) {
      return ['❯ /status', SEP, strip(), `  ${names[tab]} of things:   fine`, '  Esc to cancel'];
    }
    const footer = {
      tabs: '  ←/→/tab to switch · ↓ to return · Esc to close',
      search: '  Type to filter · Enter/↓ to select · ↑ to tabs · Esc to clear',
      list: '  Enter/Space to change · / to search · Esc to close',
    }[focus];
    return [
      '❯ /config', SEP, strip(),
      `  ╭${'─'.repeat(114)}╮`, `  │ ${`⌕ ${query || 'Search settings…'}`.padEnd(113)}│`, `  ╰${'─'.repeat(114)}╯`,
      ...rows.map((row, i) => `  ${i === cursor ? '❯' : ' '} ${row.padEnd(40)}${values[i]}`),
      footer,
    ];
  };

  return {
    written,
    values: () => values,
    where: () => (closed ? 'closed' : `${names[tab]}/${focus}/${cursor}`),
    write(data: string) {
      written.push(data);
      const onTabs = tab !== 1 || focus === 'tabs';
      if (data === '\x1b') closed = true;
      else if (data === '\x1b[C' || data === '\x1b[D') {
        if (!onTabs || stuckTabs) return;
        tab = (tab + (data === '\x1b[C' ? 1 : names.length - 1)) % names.length;
        focus = 'tabs';
      } else if (tab !== 1) return;
      else if (data === '\x1b[B') {
        if (focus === 'tabs') focus = 'search';
        else if (focus === 'search') focus = 'list';
        else cursor = Math.min(rows.length - 1, cursor + 1);
      } else if (data === '\x1b[A') {
        if (focus === 'search') focus = 'tabs';
        else if (focus === 'list' && cursor === 0) focus = 'search';
        else if (focus === 'list') cursor -= 1;
      } else if (data === '\r') {
        if (focus === 'list') values[cursor] = values[cursor] === 'on' ? 'off' : 'on';
        else focus = 'list';
      } else if (data === '\x15') {
        if (focus === 'search') query = '';
      } else if (focus === 'list') {
        // The list's own keys: `/` hands over to the search box, Space
        // changes the setting under the cursor.
        if (data === '/') focus = 'search';
        for (const key of data) if (key === ' ') values[cursor] = values[cursor] === 'on' ? 'off' : 'on';
      } else if (focus === 'search') {
        query += data;
      }
    },
    screen: () => lines().join('\n'),
    marks: () => lines().map((line) => {
      const marks = Array.from({ length: 120 }, () => ' ');
      // The fill runs a space past the name, which for the last tab is past
      // the end of the row's text.
      const open = line.startsWith('  Settings ') ? line.indexOf(` ${names[tab]}`) : -1;
      if (open >= 0) marks.fill('#', open, open + names[tab].length + 2);
      if (focus !== 'list' && /^\s+❯/u.test(line)) marks[line.indexOf('❯')] = '.';
      return marks.join('');
    }).join('\n'),
  };
}

describe('a dialog with tabs', () => {
  afterEach(() => {
    _resetTypedAnswersForTests();
    vi.restoreAllMocks();
  });

  const readSettings = (pty: ReturnType<typeof fakeSettings>) => parseModal(pty.screen(), pty.marks())!;

  it('offers the tabs it is not on, side by side above the rows', () => {
    const modal = readSettings(fakeSettings());
    const choices = buildChoices(modal);
    expect(choices.map((c) => c.label)).toEqual([
      'Tab: Status', 'Tab: Usage',
      'Auto-compact on', 'Show tips on', 'Reduce motion off', 'Thinking mode on', 'Verbose output off',
      'Esc — clear',
    ]);
    const labels = [...choices.map((c) => c.label), '✋ Leave it alone'];
    const layout = layOut(choices, labels, (i) => `q:1:${i}`);
    expect(layout[0].map((b) => b.text)).toEqual(['Tab: Status', 'Tab: Usage']);
    expect(layout.slice(1).every((row) => row.length === 1)).toBe(true);
    expect(layout.flat().map((b) => b.callback_data)).toEqual(labels.map((_, i) => `q:1:${i}`));
  });

  it('starts a new row of tab buttons after every second one', () => {
    const tabs = ['A', 'B', 'C'].map((name, index) => ({ kind: 'tab' as const, label: name, index }));
    const layout = layOut(tabs, ['A', 'B', 'C', 'Leave'], (i) => String(i));
    expect(layout.map((row) => row.map((b) => b.text))).toEqual([['A', 'B'], ['C'], ['Leave']]);
  });

  it('shows the tabs under the heading, the open one marked', () => {
    const { text, entities } = buildModalMessage(readSettings(fakeSettings()), '/tmp/x', 'mid-turn');
    expect(text).toContain('Settings\nStatus · [Config] · Usage\n');
    const bold = entities.filter((e) => e.type === 'bold').map((e) => text.slice(e.offset, e.offset + e.length));
    expect(bold).toContain('[Config]');
  });

  it('offers no tabs when the screen cannot say which is open', () => {
    const choices = buildChoices(parseModal(fakeSettings().screen())!);
    expect(choices.some((c) => c.kind === 'tab')).toBe(false);
  });

  it('gives a resting list the keys before walking it', async () => {
    // Opened by /config, the keys are in the search box. Three arrows from
    // there would stop on the second row, not the third.
    const pty = fakeSettings();
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await tap(sent, 1, 'Reduce motion off');

    expect(await pending).toMatchObject({ kind: 'answered', option: { text: 'Reduce motion' } });
    expect(pty.written).toEqual(['\x1b[B', '\x1b[B', '\x1b[B', '\r']);
    expect(pty.values()[2]).toBe('on');
  });

  it('wakes the list from the tabs too, which are two steps above it', async () => {
    const pty = fakeSettings({ focus: 'tabs' });
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await tap(sent, 1, 'Show tips on');

    expect(await pending).toMatchObject({ kind: 'answered' });
    expect(pty.values()[1]).toBe('off');
  });

  it('opens a tab from a tab that has nothing to pick', async () => {
    const pty = fakeSettings({ tab: 0 });
    const { ctx, sent } = fakeCtx();

    const pending = relayDialog(pty, asker(ctx, 'mid-turn'), QUICK);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].layout![0]).toEqual(['Tab: Config', 'Tab: Usage']);
    await tap(sent, 1, 'Tab: Usage');
    await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 3000 });

    // Two tabs along, one arrow each, and the dialog is shown as it then stands.
    expect(pty.written).toEqual(['\x1b[C', '\x1b[C']);
    expect(sent[1].text).toContain('Status · Config · [Usage]');
    await tap(sent, 2, 'Esc — cancel');
    expect(await pending).toMatchObject({ kind: 'closed' });
  });

  it('climbs out of the list to the tabs before switching', async () => {
    const pty = fakeSettings({ focus: 'list' });
    pty.write('\x1b[B');
    pty.write('\x1b[B');
    pty.written.length = 0;
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await tap(sent, 1, 'Tab: Status');

    expect(await pending).toMatchObject({ kind: 'answered', label: 'Tab: Status' });
    // Two rows up to the top, one to the search box, one to the tabs, then left.
    expect(pty.written).toEqual(['\x1b[A', '\x1b[A', '\x1b[A', '\x1b[A', '\x1b[D']);
    expect(pty.where()).toBe('Status/tabs/0');
  });

  it('moves to the search box before typing, when the list has the keys', async () => {
    // Typed at the list, the space in "show tips" would change a setting.
    const pty = fakeSettings({ focus: 'list' });
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await type(sent, 1, 'show tips');

    expect(await pending).toMatchObject({ kind: 'answered', label: 'typed “show tips”' });
    expect(pty.written).toEqual(['/', '\x15', 'show tips']);
    expect(pty.values()).toEqual(['on', 'on', 'off', 'on', 'off']);
    expect(pty.where()).toBe('Config/search/0');
  });

  it('gives up on a tab that does not open, and presses nothing else', async () => {
    const pty = fakeSettings({ tab: 0, stuckTabs: true });
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await tap(sent, 1, 'Tab: Config');

    expect(await pending).toEqual({ kind: 'failed', why: 'the dialog didn\'t open "Config" when asked' });
    expect(pty.written).toEqual(['\x1b[C']);
  }, 10_000);

  it('refuses a tap that arrives after the dialog moved to another tab', async () => {
    const pty = fakeSettings({ tab: 0 });
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    pty.write('\x1b[C');
    pty.write('\x1b[C');
    pty.written.length = 0;
    await tap(sent, 1, 'Esc — cancel');

    expect(await pending).toMatchObject({ kind: 'failed' });
    expect(pty.written).toEqual([]);
  });
});

/**
 * A question of Claude's in a pty, as 2.1.332 runs it: the row above the rule
 * is a line to type on, Enter there sends what it holds and declines the
 * question when it holds nothing. With `boxes` the question takes several
 * answers: typing ticks the row, and a `Submit` row follows it.
 */
function fakeQuestion({ boxes = false } = {}): ModalPty & { written: string[]; answer: () => string | null; typed: () => string } {
  const rows = boxes ? ['[ ] Apple', '[ ] Banana', '', 'Submit', 'Chat about this'] : ['Red', 'Blue', '', 'Chat about this'];
  const typeRow = 2;
  let cursor = 0;
  let text = '';
  let answer: string | null = null;
  const written: string[] = [];
  return {
    written,
    answer: () => answer,
    typed: () => text,
    write(data: string) {
      written.push(data);
      if (data === '\x1b[B') cursor = Math.min(rows.length - 1, cursor + 1);
      else if (data === '\x1b[A') cursor = Math.max(0, cursor - 1);
      else if (data === '\x15') { if (cursor === typeRow) text = ''; }
      else if (data === '\r') answer = cursor === typeRow ? text || 'declined' : rows[cursor];
      else if (cursor === typeRow) text += data;
    },
    screen() {
      if (answer !== null) return working;
      let number = 0;
      const drawn = rows.flatMap((label, i) => {
        const glyph = i === cursor ? '❯' : ' ';
        if (label === 'Submit') return [`${glyph}    Submit`];
        number += 1;
        const shown = i !== typeRow ? label
          : boxes ? `[${text ? '✔' : ' '}] ${text || 'Type something'}` : text || 'Type something.';
        return [...(label === 'Chat about this' ? [SEP] : []), `${glyph} ${number}. ${shown}`];
      });
      return [SEP, ' ☐ Color', 'Red or blue?', ...drawn, 'Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n');
    },
  };
}

/** The dialog under a plan, on 2.1.332 in a session started with the bypass flag. */
const planDialog = [
  SEP,
  ' Claude has written up a plan and is ready to execute. Would you like to proceed?',
  ' ❯ 1. Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session',
  '   2. Yes, manually approve edits',
  '   3. Tell Claude what to change',
  '      shift+tab to approve with this feedback',
  ' ctrl+g to edit in Vim · ~/.claude/plans/create-hello-file.md',
].join('\n');

describe("answering Claude's question in words", () => {
  afterEach(() => {
    _resetTypedAnswersForTests();
    vi.restoreAllMocks();
  });

  it('offers every row but the one that is typed into', () => {
    expect(buildChoices(parseModal(fakeQuestion().screen())!).map((c) => c.label))
      .toEqual(['1. Red', '2. Blue', '4. Chat about this', 'Esc — cancel']);
    expect(buildChoices(parseModal(fakeQuestion({ boxes: true }).screen())!).map((c) => c.label))
      .toEqual(['1. [ ] Apple', '2. [ ] Banana', 'Submit', '4. Chat about this', 'Esc — cancel']);
    // A plan's row stays: tapped, it asks for the note (plan-text.test.ts).
    expect(buildChoices(parseModal(planDialog)!).map((c) => c.label)).toContain('3. Tell Claude what to change');
  });

  it('says a message is taken, and what it does', () => {
    expect(typedInput(parseModal(fakeQuestion().screen())!)).toBe('row');
    expect(typedInput(parseModal(planDialog)!)).toBe('row');
    const closing = (screen: string) => buildModalMessage(parseModal(screen)!, '/tmp/x', 'mid-turn').text;
    expect(closing(fakeQuestion().screen())).toContain('✏️ Or send a message to answer in your own words.');
    expect(closing(fakeQuestion({ boxes: true }).screen())).toContain('✏️ Or send a message to add an answer of your own.');
    expect(closing(planDialog)).toContain('✏️ Or send a message saying what to change.');
  });

  it('types the message on the row and sends it', async () => {
    const pty = fakeQuestion();
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await type(sent, 1, 'purple,\nplease');

    expect(await pending).toMatchObject({ kind: 'answered', label: 'typed “purple, please”' });
    expect(pty.answer()).toBe('purple, please');
    expect(pty.written).toEqual(['\x1b[B', '\x1b[B', '\x15', 'purple, please', '\r']);
  });

  it('ticks a row with a checkbox and leaves it, with nothing sent', async () => {
    const pty = fakeQuestion({ boxes: true });
    const { ctx, sent } = fakeCtx();

    const pending = relayDialog(pty, asker(ctx, 'mid-turn'), QUICK);
    await type(sent, 1, 'kiwi');
    // Shown again, with the answer in it and its row still not a button.
    await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 3000 });
    expect(sent[1].text).toContain('3. [✔] kiwi');
    expect(sent[1].buttons).toEqual(['1. [ ] Apple', '2. [ ] Banana', 'Submit', '4. Chat about this', 'Esc — cancel', '✋ Leave it alone']);
    expect(pty.answer()).toBeNull();
    expect(pty.written).toEqual(['\x1b[B', '\x1b[B', '\x15', 'kiwi', '\x1b[A']);

    await tap(sent, 2, 'Submit');
    expect(await pending).toMatchObject({ kind: 'closed', label: 'Submit' });
    expect(pty.answer()).toBe('Submit');
  });

  it('sends nothing when the row did not take the text', async () => {
    const pty = fakeQuestion();
    const write = pty.write.bind(pty);
    pty.write = (data) => { if (data.startsWith('\x1b') || data === '\x15') write(data); else pty.written.push(data); };
    const { ctx, sent } = fakeCtx();

    const pending = relayModal(pty, asker(ctx, 'mid-turn'));
    await type(sent, 1, 'purple');

    expect(await pending).toEqual({ kind: 'failed', why: "the dialog didn't take the text" });
    expect(pty.answer()).toBeNull();
  });
});

describe('relay hooks', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Hooks that note when each ran, and how many messages were out by then. */
  function recordingHooks(sent: Sent[]): { log: string[]; hooks: RelayHooks } {
    const log: string[] = [];
    const note = (name: string) => async () => { log.push(`${name}:${sent.length}`); };
    return { log, hooks: { beforePost: note('beforePost'), posted: note('posted'), settled: note('settled') } };
  }

  it('says when a dialog is about to go out, when it is out, and when it is answered', async () => {
    const pty = fakePty([fetchDialogAt(0)]);
    const { ctx, sent } = fakeCtx();
    const { log, hooks } = recordingHooks(sent);

    const pending = relayModal(pty, asker(ctx, 'mid-turn', { hooks }));
    await vi.waitFor(() => expect(log).toEqual(['beforePost:0', 'posted:1']));
    resolvePendingQuestion(questionId(sent), 0);

    expect(await pending).toMatchObject({ kind: 'answered' });
    expect(log).toEqual(['beforePost:0', 'posted:1', 'settled:1']);
  });

  it('says so for every screen of a dialog that has more than one', async () => {
    const pty = fakeMcp();
    const { ctx, sent } = fakeCtx();
    const { log, hooks } = recordingHooks(sent);

    const pending = relayDialog(pty, asker(ctx, 'mid-turn', { hooks }), QUICK);
    await tap(sent, 1, '✔ sjs-dev 111 tools');
    await tap(sent, 2, '2. Reconnect');

    expect(await pending).toMatchObject({ kind: 'closed' });
    expect(log).toEqual([
      'beforePost:0', 'posted:1', 'settled:1',
      'beforePost:1', 'posted:2', 'settled:2',
    ]);
  });

  it('says nothing about a screen it could not read, which puts nothing in the chat', async () => {
    const pty = fakePty([inputBox]);
    const { ctx, sent } = fakeCtx();
    const { log, hooks } = recordingHooks(sent);

    expect((await relayModal(pty, asker(ctx, 'mid-turn', { hooks }))).kind).toBe('declined');
    expect(log).toEqual([]);
  });

  it('still relays the dialog when a hook fails', async () => {
    const pty = fakePty([fetchDialogAt(0)]);
    const { ctx, sent } = fakeCtx();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fail = async () => { throw new Error('chat side broke'); };

    const pending = relayModal(pty, asker(ctx, 'mid-turn', { hooks: { beforePost: fail, posted: fail, settled: fail } }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    resolvePendingQuestion(questionId(sent), 0);

    expect(await pending).toMatchObject({ kind: 'answered', label: '1. Yes' });
    expect(warn).toHaveBeenCalledTimes(3);
  });
});
