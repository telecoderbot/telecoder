/**
 * Putting a Claude Code dialog in the chat, and its answer back in the pty.
 *
 * The pty has no keyboard, so a dialog claude opens blocks forever unless
 * someone answers it. Guessing the answer is not an option — the readiness
 * check used to guess by accident, and pressing Enter at a dialog it had
 * mistaken for the input box is enough to change a setting. So the dialog goes
 * to the person the session belongs to, as buttons, and their tap becomes the
 * keystrokes.
 *
 * Three rules the flow is built around:
 *
 *   - Only offer what the dialog offers. Buttons come from its numbered rows
 *     and from the keys its own footer names; nothing is inferred. A dialog we
 *     cannot parse gets relayed as text with no buttons at all.
 *   - Confirm the cursor before committing. Arrow keys are written first and
 *     the screen re-read; Enter follows only once the glyph is on the intended
 *     row. A dialog that redrew under us, or moved in a way we did not model,
 *     stops here instead of committing the wrong row.
 *   - Silence presses nothing. On timeout the dialog is left exactly as it
 *     was. An unanswered dialog is a prompt that fails; a guessed one is a
 *     setting that changed, and only the second is unrecoverable.
 *
 * A dialog can also take more than one answer. `/mcp` is a menu several
 * screens deep — its servers, then one server's actions, then that server's
 * tools — and a tap that opens the next screen hasn't finished with the
 * dialog, it has moved it on. So the relay follows it ({@link relayDialog})
 * until claude is back at its input box, offering each screen as it offered
 * the first.
 *
 * And some of it is answered in words. A dialog with a text field (`/add-dir`,
 * `/export`'s file name, `/config`'s search) takes a message typed into it,
 * a permission prompt takes one as the note that goes with No, and a question
 * of Claude's takes one as an answer in the user's own words. All are ordinary
 * messages sent while the dialog is open, as a typed answer to
 * telecoder_ask_user is (typed-answer.ts). See {@link typedInput}.
 *
 * A dialog with tabs is several dialogs behind one heading. `/permissions`
 * keeps its allow, ask and deny rules on a tab each, and `/status` is the
 * first tab of the dialog `/config` and `/usage` open further along. Each tab
 * gets a button, and the relay does the walking there ({@link switchTab}).
 *
 * A dialog can stay open for hours, and the bot can restart meanwhile. So the
 * relay keeps a journal (journal.ts), under `dialog` in that of whoever ran into
 * the dialog: what it asked about, the answer, and that it was pressed. The next
 * bot goes on with the question that is in the chat ({@link relayUnderWay}).
 */

import * as path from 'path';
import type { Api, Context } from 'grammy';
import type { MessageEntity } from 'grammy/types';
import { askAndClose, closeLeftOpen, type Closed, type PostedQuestion } from './ask.js';
import { questionTimeoutMinutes } from './ask-user.js';
import { DialogLeftOpen } from './dialog-left-open.js';
import { scoped, uninterrupted, type Journal } from './journal.js';
import {
  arrowsTo, keystrokeFor, parseModal, tabsOn, type ModalOption, type ModalTabs, type TuiModal,
} from './tui-modal.js';
import { hasInputBox, screenSignature } from './tui-state.js';
import { asksToApprovePlan, showPlan } from './plan-text.js';
import { clip, EntityText, type EntityMessage } from '../telegram/entities.js';
import { parseSessionKey } from '../utils/session-key.js';
import { sanitizeError } from '../utils/sanitize.js';

/** Settle time after writing a key, before re-reading the screen. */
const KEY_SETTLE_MS = 400;
/**
 * Gap between the arrow keys of one walk, so each arrives as a keystroke of
 * its own. Short, because a walk can be long: a list that scrolls is a page of
 * eighteen rows, and a page scroll is that many arrows twice. Measured against
 * a live 2.1.310 pty, eighteen arrows sent back to back, and ten in a single
 * write, all landed. The screen is re-read for where the cursor ended up
 * either way.
 */
const ARROW_GAP_MS = 20;
/** How often to look at the screen while waiting to see what a press did. */
const PRESS_POLL_MS = 100;
/** How long one arrow of a scroll gets to show up on screen before the scroll gives up. */
const REDRAW_MS = 500;
/** How long a tab gets to open after the arrow that asks for it. */
const TAB_SWITCH_MS = 1_500;
/** Most rows of the screen a line is cleared of before typing on it. The longest message fills about forty. */
const MAX_CLEARS = 50;
/**
 * Most presses of ↓ spent getting a resting list to take the cursor. `/config`
 * needs two from its tabs: one to the search box, one more to the list.
 */
const MAX_WAKE_STEPS = 3;
/** Tab buttons to a row. Their names are short, and a dialog can have six. */
const TABS_PER_ROW = 2;
/**
 * Most rows offered as buttons: a whole screenful, which at 40 rows is about
 * twenty. A list longer than that scrolls, and its scroll buttons reach the
 * rest.
 */
const MAX_ROW_BUTTONS = 20;

export type ModalOutcome =
  /**
   * A key was written. `dialog` is the dialog it went into, read just before —
   * what the screen has to move on from for the press to have done anything.
   */
  | { kind: 'answered'; label: string; dialog: TuiModal; option?: ModalOption }
  /**
   * Nobody tapped in time. The dialog is untouched and still on screen. `told`
   * when its message in the chat now ends on {@link unansweredNote}, so there
   * is nothing left to say about it.
   */
  | { kind: 'timeout'; told: boolean }
  /** The turn it is in was stopped, which closes it, or claude has moved on from it. */
  | { kind: 'withdrawn' }
  /** The user chose to leave it alone, or we could offer nothing to press. */
  | { kind: 'declined'; why: string }
  /** We could not drive it: the cursor would not land where it was asked to. */
  | { kind: 'failed'; why: string };

/** What the relay needs from the pty, kept narrow so it can be tested. */
export interface ModalPty {
  write(data: string): void;
  screen(): string;
  /** The screen's marks (screen-marks.ts), when the pty can read how it is drawn. */
  marks?(): string;
}

/** The dialog on screen, read with everything the pty can say about it. */
function read(pty: ModalPty, screen = pty.screen()): TuiModal | null {
  return parseModal(screen, pty.marks?.());
}

/** What a button presses. */
export type ModalChoice =
  /** Walk the cursor to one of the dialog's rows, and commit it once it lands. */
  | { kind: 'row'; label: string; index: number }
  /** Press a key the dialog's footer names. */
  | { kind: 'key'; label: string; key: string }
  /** Scroll a list too long for the screen on to the rows it isn't drawing. */
  | { kind: 'page'; label: string; direction: 'up' | 'down' }
  /** Open another of the dialog's tabs. */
  | { kind: 'tab'; label: string; index: number };

/**
 * The buttons a dialog earns. Numbered rows first, in the dialog's own order,
 * then the footer keys that are answers rather than navigation — `Esc to
 * cancel` is worth a button, `↑/↓ to select` is not, because the relay does
 * the navigating. Enter is dropped when there are rows to pick, since picking
 * a row already presses it.
 *
 * Doing the navigating includes scrolling. A list that runs past the screen
 * gets a scroll button at each end it continues beyond, placed at that end,
 * and each row it draws gets a button of its own. The cap of seven this used
 * to have left `/mcp`'s 111-tool list reachable as far as its seventh tool.
 *
 * Tabs come first, one button for each the dialog isn't on. A lone `↓` in
 * the footer is the way from the tabs into the list, and gets a button only
 * while the list has no cursor to offer rows by. Once it has, a row's own
 * button makes that step.
 */
export function buildChoices(modal: TuiModal): ModalChoice[] {
  const tabs: ModalChoice[] = (modal.tabs?.names ?? []).flatMap((name, index) => (
    index === modal.tabs!.active ? [] : [{ kind: 'tab' as const, label: `Tab: ${name}`, index }]
  ));

  const rows: ModalChoice[] = [];
  if (modal.highlighted >= 0) {
    const typed = answerRow(modal);
    for (const option of modal.options.slice(0, MAX_ROW_BUTTONS)) {
      // Enter on this row sends what was typed into it, and with nothing
      // typed it declines the question. A message is how it is answered.
      if (option === typed) continue;
      const prefix = option.number === undefined ? '' : `${option.number}. `;
      rows.push({ kind: 'row', label: `${prefix}${option.label}`, index: option.index });
    }
    // A list that only marks its edge doesn't say how much lies past it.
    const count = (n: number): string => (modal.more.uncounted ? '' : ` (${n} more)`);
    if (modal.more.above > 0) {
      rows.unshift({ kind: 'page', label: `↑ Scroll up${count(modal.more.above)}`, direction: 'up' });
    }
    if (modal.more.below > 0) {
      rows.push({ kind: 'page', label: `↓ Scroll down${count(modal.more.below)}`, direction: 'down' });
    }
  }

  const keys: ModalChoice[] = [];
  for (const hint of modal.hints) {
    if (rows.length > 0 && /^Enter/.test(hint.key)) continue;
    if (hint.key === '↓' && rows.length > 0) continue;
    const key = keystrokeFor(hint.key);
    if (key === null) continue;
    keys.push({ kind: 'key', label: `${hint.key} — ${hint.action}`, key });
  }

  return [...tabs, ...rows, ...keys];
}

/**
 * The buttons as Telegram lays them out: one to a row, except tabs, which sit
 * side by side as they do in the dialog. `data` gives each button's callback
 * by its index in `labels`.
 */
export function layOut(
  choices: ModalChoice[], labels: string[], data: (index: number) => string,
): { text: string; callback_data: string }[][] {
  const rows: { text: string; callback_data: string }[][] = [];
  let tabRow: { text: string; callback_data: string }[] | null = null;
  labels.forEach((text, index) => {
    const button = { text, callback_data: data(index) };
    if (choices[index]?.kind !== 'tab') {
      tabRow = null;
      rows.push([button]);
    } else if (tabRow && tabRow.length < TABS_PER_ROW) {
      tabRow.push(button);
    } else {
      tabRow = [button];
      rows.push(tabRow);
    }
  });
  return rows;
}

/**
 * What is waiting on the dialog: the message the user just sent, which can't
 * be typed in while it's open, or a turn that ran into it partway through.
 */
export type RelayStage = 'before-prompt' | 'mid-turn';

/** Whoever ran into a dialog: where to ask about it, and where to note that. */
export interface Asker {
  sessionKey: string;
  ctx: Context;
  cwd: string;
  stage: RelayStage;
  /** The relay's notes go in here, under `dialog`. */
  journal: Journal;
  /** The claude the dialog is of, by its pid. */
  claude?: number;
  /** Aborts when the turn the dialog is in is stopped, or its claude is gone. */
  signal?: AbortSignal;
  hooks?: RelayHooks;
}

/** What the relay's part of the journal is called. */
const NOTES = 'dialog';

/** The screen of a dialog that was put in the chat, and what its buttons press, in their order. */
interface Asked {
  dialog: TuiModal;
  choices: ModalChoice[];
}

/** The relay that was under way in `journal` when the bot restarted, and the claude it was of. Undefined when there was none. */
export function relayUnderWay(journal: Journal): { claude?: number } | undefined {
  const notes = scoped(journal, NOTES);
  return notes.get('screen/asked') === undefined ? undefined : { claude: notes.get('claude') };
}

/** Forget a relay, once what came of it has been dealt with, so that the next one starts afresh. */
export function forgetRelay(journal: Journal): void {
  journal.forget(NOTES);
}

/** Give up on a relay from before a restart: its claude is gone. */
export async function dropRelay(api: Api, journal: Journal): Promise<void> {
  await closeScreen(api, scoped(journal, `${NOTES}/screen`));
  forgetRelay(journal);
}

async function closeScreen(api: Api, screen: Journal): Promise<void> {
  await closeLeftOpen(api, screen);
  await closeLeftOpen(api, scoped(screen, 'note'));
}

/**
 * What the chat side does around a dialog's message, when the dialog belongs
 * to a turn that has a live message of its own (pty-provider's dialogHooks).
 *
 * The dialog is posted under that live message. Without these the turn's
 * reasoning for the question stays in the live message above it, and the
 * turn's final answer is edited in up there too, where nobody looks: the
 * dialog stays the last thing in the chat.
 */
export interface RelayHooks {
  /** Nothing of the dialog is in the chat yet. */
  beforePost?(): Promise<void>;
  /** The dialog's message is in the chat. */
  posted?(): Promise<void>;
  /** It was answered, or timed out. */
  settled?(): Promise<void>;
}

/** Run a hook. The dialog is the only way to answer claude from the chat, so a hook never costs it. */
async function tell(hook: (() => Promise<void>) | undefined): Promise<void> {
  if (!hook) return;
  try {
    await hook();
  } catch (err) {
    console.warn('[ModalRelay] a relay hook failed:', sanitizeError(err));
  }
}

/**
 * The message above the buttons: claude's dialog, laid out for a phone.
 *
 * The screen does not travel well as it is. Claude hard-wraps it at 120
 * columns, which a phone then wraps again; the indentation and the gutter that
 * set a command apart mean nothing in a proportional font; and the rows repeat
 * the buttons with a cursor glyph nobody can move. So the body goes out as the
 * parts {@link parseModal} read it into — title and question in bold, drawn
 * content in a monospace block, each row once in full, since its button is
 * clipped.
 *
 * Entities rather than a parse mode: the body is claude's own render, and the
 * underscores and asterisks of whatever command it is asking about would be
 * read as Markdown and 400 the send. For the same reason only one piece of
 * Markdown in it is rendered, see {@link LABELLED_ENTRY}.
 */
export function buildModalMessage(modal: TuiModal, cwd: string, stage: RelayStage): EntityMessage {
  const b = new EntityText();
  b.add('⌨️ ').bold('Claude Code needs an answer').newline();
  b.add('Project: ').bold(path.basename(cwd) || cwd).newline(2);
  appendDialog(b, modal);
  return b.newline(2).italic(closingLine(modal, stage)).build();
}

/**
 * An entry of a list whose label is in bold, in Markdown that claude draws as
 * it is: `· **Trusted repo**: telecoder`. The review `/auto-mode-setup` ends on
 * is a page of these. Anything less specific could be part of a command, where
 * `**` is a glob, and a command is shown to the letter.
 */
const LABELLED_ENTRY = /^(· )\*\*([^*]+)\*\*(:.*)$/u;

function appendLine(b: EntityText, line: string): void {
  const entry = LABELLED_ENTRY.exec(line);
  if (entry) b.add(entry[1]).bold(entry[2]).add(entry[3]);
  else b.add(line);
}

function appendDialog(b: EntityText, modal: TuiModal): void {
  const { parts, cutOff } = modal;
  if (cutOff) {
    b.italic(`↑ ${cutOff} more line${cutOff === 1 ? '' : 's'} above this didn't fit on Claude Code's screen, so I can't show them`)
      .newline(2);
  }
  // The line the rows answer — "Do you want to proceed?" — sits right above them.
  const question = parts.findIndex((p) => p.kind === 'options') - 1;

  parts.forEach((part, i) => {
    if (i > 0) b.newline(part.gapBefore ? 2 : 1);
    if (part.kind === 'verbatim') {
      b.pre(part.lines.join('\n'));
    } else if (part.kind === 'options') {
      const { above, below, uncounted } = modal.more;
      const count = (n: number): string => (uncounted ? 'more' : `${n} more`);
      [
        ...(above > 0 ? [`↑ ${count(above)}`] : []),
        ...modal.options.map((o) => {
          const key = o.number === undefined ? '•' : `${o.number}.`;
          return `${key} ${o.text}${o.detail ? ` — ${o.detail}` : ''}`;
        }),
        ...(below > 0 ? [`↓ ${count(below)}`] : []),
      ].forEach((row, n) => b.newline(n > 0 ? 1 : 0).add(row));
    } else {
      part.lines.forEach((line, n) => {
        const heading = (i === 0 && n === 0 && !cutOff)
          || part.bold?.includes(n)
          || (i === question && n === part.lines.length - 1 && line.endsWith('?'));
        b.newline(n > 0 ? 1 : 0);
        if (heading) b.bold(line);
        else appendLine(b, line);
        if (i === 0 && n === 0 && modal.tabs) appendTabs(b.newline(), modal.tabs);
      });
    }
  });
}

/** The dialog's tabs on one line, the open one in bold and brackets. */
function appendTabs(b: EntityText, tabs: ModalTabs): void {
  tabs.names.forEach((name, i) => {
    if (i > 0) b.add(' · ');
    if (i === tabs.active) b.bold(`[${name}]`);
    else b.add(name);
  });
}

/**
 * A relay that ended with the dialog still up: nobody answered, the user left
 * it, the bot couldn't drive it — or a key was pressed and the dialog stayed
 * exactly as it was.
 */
export type OpenDialog =
  | Exclude<ModalOutcome, { kind: 'answered' | 'withdrawn' }>
  | { kind: 'still-open'; label: string };

/**
 * Why the turn stops at a dialog that is still open, for the chat.
 *
 * Where the turn stands decides what's true. Before a prompt, the user's
 * message is what didn't happen: it was never typed in, and sending it again
 * is the fix. Mid-turn it was delivered long before, and saying otherwise sent
 * people off to resend a message claude already had. What stops there is the
 * bot waiting on the turn, while claude stays paused on the dialog — and the
 * next message meets it before anything else, with its buttons.
 *
 * For a dialog nobody answered this is the fallback: the dialog's own message
 * normally says it ({@link unansweredNote}), and this goes out only when that
 * line could not be written there.
 */
export function openDialogError(dialog: OpenDialog, stage: RelayStage): string {
  if (stage === 'before-prompt') {
    switch (dialog.kind) {
      case 'still-open':
        return `I pressed "${dialog.label}", but Claude Code hasn't returned to its input box, `
          + "so your message wasn't delivered. Send it again in a moment.";
      case 'timeout':
        return "Nobody answered Claude Code's dialog, so I left it alone and your message wasn't "
          + "delivered. Send it again to get the dialog's buttons back.";
      default:
        return `Your message wasn't delivered — ${dialog.why}. Claude Code is still waiting on that dialog.`;
    }
  }
  switch (dialog.kind) {
    case 'still-open':
      return `I pressed "${dialog.label}", but Claude Code's dialog is still open, so I stopped `
        + 'waiting on this turn. Your next message brings its buttons back.';
    case 'timeout':
      return "Nobody answered Claude Code's dialog, so I left it alone and stopped waiting on "
        + 'this turn. Claude Code is paused on it until your next message, which brings its buttons back.';
    default:
      return `I stopped waiting on this turn — ${dialog.why}. Claude Code is still paused on that dialog.`;
  }
}

/**
 * The error a turn stops on at `dialog`. Nobody answering is the one ending
 * that is a pause and not a failure, and `told` rides along so that the chat
 * isn't told twice (dialog-left-open.ts).
 */
export function dialogLeftOpen(dialog: OpenDialog, stage: RelayStage): DialogLeftOpen {
  const unanswered = dialog.kind === 'timeout';
  return new DialogLeftOpen(openDialogError(dialog, stage), unanswered, unanswered && dialog.told, stage === 'before-prompt');
}

/**
 * The line a dialog's message ends on when nobody answered it in time. It is
 * the whole notice: what happened, and how to get the buttons back. The turn
 * stops without an error message beside it (dialog-left-open.ts).
 */
export function unansweredNote(stage: RelayStage): string {
  const left = `No answer within ${questionTimeoutMinutes()} min, so I left the dialog alone`;
  return stage === 'before-prompt'
    ? `${left} and your message wasn't delivered. Send it again to get the dialog's buttons back.`
    : `${left}. Claude Code is paused on it until your next message, which brings its buttons back.`;
}

/**
 * What a message typed while `modal` is open does there, or null when the
 * dialog has no place for words.
 *
 * Keys typed at a dialog with no such place are keystrokes: at a permission
 * prompt a digit picks a row. So a message is only ever typed where the
 * dialog shows it takes text, and there are two such places.
 *
 * `field`: the dialog draws a text field. The message replaces what the field
 * holds, and the dialog is relayed again as it then stands, with the path's
 * completions or the settings the search left, for a tap to commit. Nothing is
 * committed by typing.
 *
 * `note`: a permission prompt whose footer says `Tab to amend`. Tab turns the
 * row under the cursor into `…, and tell Claude what to do next`, on Yes as
 * much as on No. A message goes to No, never to the row the cursor starts on,
 * which is Yes: someone who writes "don't, use the staging database" at a
 * prompt has not approved the command it asks about. Yes with a note stays a
 * tap on Yes and a message after it.
 *
 * `row`: one of the rows is itself a line to type on. A question Claude asks
 * (AskUserQuestion) ends its choices with `Type something else`, and a plan ends
 * its with `Tell Claude what to change`. The message is typed there and sent
 * with Enter, which answers the question or sends the plan back. Under a
 * question that takes several answers the row has a checkbox, and typing
 * ticks it: the dialog is then shown again with the other boxes still to tap.
 * The question's row has no button, since a tap has nothing to type. The
 * plan's has one, and a tap on it asks for the note ({@link askWhatToChange}).
 */
export function typedInput(modal: TuiModal): 'field' | 'note' | 'row' | null {
  if (modal.field) return 'field';
  const amends = modal.hints.some((hint) => hint.key === 'Tab' && /^amend\b/.test(hint.action));
  if (amends && refusalRow(modal)) return 'note';
  return answerRow(modal) || feedbackRow(modal) ? 'row' : null;
}

/**
 * A question's row for an answer of the user's own, with or without a checkbox
 * in front: `Type something.` until Claude Code 2.1.345, `Type something else`
 * since.
 */
const ANSWER_ROW = /^(?:\[.\] )?Type something(?: else)?\.?$/;
/** The row a list of checkboxes ends on. The row above it is the one typed into, whatever it now holds. */
const ADVANCE_ROW = /^(?:Next|Submit)$/;
/** A plan's row for saying what to change. Enter on it with nothing typed turns the plan down. */
const FEEDBACK_ROW = /^Tell Claude what to change$/;

/** The row of a question that takes a typed answer. */
function answerRow(modal: TuiModal): ModalOption | undefined {
  const named = modal.options.find((option) => ANSWER_ROW.test(option.text));
  if (named) return named;
  // Typed into, the row reads `[✔] kiwi`, and is known by the row under it.
  const advance = modal.options.findIndex((option) => option.number === undefined && ADVANCE_ROW.test(option.text));
  const above = advance > 0 ? modal.options[advance - 1] : undefined;
  return above && /^\[.\] /.test(above.text) ? above : undefined;
}

function feedbackRow(modal: TuiModal): ModalOption | undefined {
  return modal.options.find((option) => FEEDBACK_ROW.test(option.text));
}

/** The row that says No and nothing else. */
function refusalRow(modal: TuiModal): ModalOption | undefined {
  return modal.options.find((option) => option.text === 'No');
}

/** The row a message is typed on, in a dialog that takes one on a row. */
function typedRow(modal: TuiModal): ModalOption | undefined {
  return typedInput(modal) === 'note' ? refusalRow(modal) : answerRow(modal) ?? feedbackRow(modal);
}

/** What a tap does, what a message does, and what happens once either has. */
function closingLine(modal: TuiModal, stage: RelayStage): string {
  const typing = typedInput(modal);
  const typed = typing === 'field'
    ? "✏️ Send a message and I'll type it into the field, then show you the dialog again."
    : typing === 'note'
      ? '✏️ Or send a message saying what Claude should do instead. That answers No, with your note.'
      : typing === 'row'
        ? feedbackRow(modal)
          ? '✏️ Or send a message saying what to change. That sends the plan back with your note.'
          : answerRow(modal)?.text.startsWith('[')
            ? "✏️ Or send a message to add an answer of your own. I'll tick it and show you the dialog again."
            : '✏️ Or send a message to answer in your own words.'
        : null;
  if (buildChoices(modal).length === 0) {
    return typed ?? 'It offers no key I can press from here, so it needs someone at the terminal.';
  }
  const tap = stage === 'before-prompt'
    ? "Tap your answer and I'll press it in Claude Code, then send your message."
    : "Tap your answer and I'll press it in Claude Code so it can carry on.";
  return typed ? `${tap}\n${typed}` : tap;
}

/**
 * Relay the dialog on screen to the chat and press whatever comes back — one
 * screen of it; {@link relayDialog} follows it through the rest.
 *
 * Returns without pressing anything when the dialog cannot be parsed, when it
 * offers nothing pressable, or when nobody answers — the caller turns each of
 * those into a message saying the prompt was not delivered, which is the
 * honest outcome and leaves the dialog for a person to deal with.
 *
 * A plan's approval dialog is the question without the plan, so the plan goes
 * out first (plan-text.ts), once for as long as the dialog is relayed.
 *
 * One row is not pressed when tapped: a plan's `Tell Claude what to change`,
 * which asks for the note first ({@link askWhatToChange}).
 */
export async function relayModal(pty: ModalPty, asker: Asker): Promise<ModalOutcome> {
  const notes = scoped(asker.journal, NOTES);
  for (;;) {
    const outcome = await relayScreen(pty, asker, notes);
    if (outcome !== 'back') return outcome;
    notes.forget('screen');
  }
}

/** `back` when the choices are to be shown again. */
async function relayScreen(pty: ModalPty, asker: Asker, notes: Journal): Promise<ModalOutcome | 'back'> {
  const { sessionKey, ctx, cwd, stage, hooks } = asker;
  const screen = scoped(notes, 'screen');

  // Asked before the bot restarted, and claude went on without the answer.
  const before = screen.get<Asked>('asked');
  if (before && screen.get('answer') === undefined && !stillOpen(pty, before.dialog, saysTheSame)) {
    await closeScreen(ctx.api, screen);
    notes.forget('screen');
    if (!blockingModal(pty.screen(), pty.marks?.())) return { kind: 'withdrawn' };
  }

  const asked = screen.get<Asked>('asked') ?? await putAbove(pty, asker, notes);
  if (!asked) return { kind: 'declined', why: 'the screen could not be read as a dialog' };
  const { dialog, choices } = asked;
  const typing = typedInput(dialog);
  const message = buildModalMessage(dialog, cwd, stage);
  if (choices.length === 0 && !typing) {
    await screen.step('told', async () => { await send(ctx, sessionKey, message, undefined); });
    await tell(hooks?.posted);
    return { kind: 'declined', why: 'the dialog offers no keys this bot can press' };
  }

  const labels = [...choices.map((c) => c.label), '✋ Leave it alone'];
  let reply = await ask(asker, screen, { message, choices, labels, typing: typing !== null });
  if (!isAnswer(reply)) return unanswered(reply);
  let choice = reply.answer.typed ? undefined : choices[reply.answer.index];
  if (!reply.answer.typed && !choice) return { kind: 'declined', why: 'you chose to leave it alone' };

  // The plan's row for a note is a line to type on, and a tap can't type.
  if (choice?.kind === 'row' && feedbackRow(dialog)?.index === choice.index) {
    reply = await askWhatToChange(asker, scoped(screen, 'note'));
    if (!isAnswer(reply)) return unanswered(reply);
    if (reply.answer.typed) choice = undefined;
    else if (reply.answer.index !== 0) return 'back';
  }

  const { answer, earlier } = reply;
  return screen.step('pressed', () => press(pty, dialog, choice ?? { kind: 'text', text: answer.label }, earlier));
}

/** Read the dialog on screen, and put what goes above its message in the chat. */
async function putAbove(pty: ModalPty, { sessionKey, ctx, cwd, hooks }: Asker, notes: Journal): Promise<Asked | undefined> {
  const screenText = pty.screen();
  const dialog = read(pty, screenText);
  if (!dialog) return undefined;
  await tell(hooks?.beforePost);
  if (asksToApprovePlan(dialog)) {
    await uninterrupted(async () => notes.set('plan', await showPlan(ctx, sessionKey, cwd, screenText, notes.get('plan'))));
  }
  const asked: Asked = { dialog, choices: buildChoices(dialog) };
  notes.set('screen/asked', asked);
  return asked;
}

type Reply = Closed & { answer: NonNullable<Exclude<Closed['answer'], 'hung-up'>> };

function isAnswer(reply: Closed): reply is Reply {
  return reply.answer !== null && reply.answer !== 'hung-up';
}

function unanswered({ answer, told }: Closed): ModalOutcome {
  return answer === null ? { kind: 'timeout', told } : { kind: 'withdrawn' };
}

/**
 * Put a question to the chat and wait for what comes back: a tap, a message
 * when `typing` says the question takes one, or no answer when nobody gives
 * one in QUESTION_TIMEOUT_MINUTES, as for any other question a turn asks.
 */
function ask(
  { sessionKey, ctx, stage, signal, hooks }: Asker,
  journal: Journal,
  { message, choices, labels, typing }: { message: EntityMessage; choices: ModalChoice[]; labels: string[]; typing: boolean },
): Promise<Closed> {
  return askAndClose(ctx.api, journal, {
    sessionKey,
    labels,
    waitKind: 'dialog',
    // A message sent now is for the dialog, when it has a place for one.
    takesText: typing,
    expiredNote: unansweredNote(stage),
    signal,
    post: (id) => send(ctx, sessionKey, message, layOut(choices, labels, (idx) => `q:${id}:${idx}`)),
    posted: () => tell(hooks?.posted),
    settled: () => tell(hooks?.settled),
  });
}

/** What to do in the dialog: what one of its buttons does, or type a message where the dialog takes one. */
type Press = ModalChoice | { kind: 'text'; text: string };

/**
 * Do what was answered, in the dialog that was asked about as it now stands on
 * screen. `earlier` when the answer is from before the bot restarted. That bot
 * may have begun on it, and then it is done again from the start. A dialog that
 * has gone since is one that bot finished answering, just before it went down.
 * Claude may be asking the next thing by now, in a dialog that differs only in
 * what it says.
 */
async function press(pty: ModalPty, asked: TuiModal, what: Press, earlier: boolean): Promise<ModalOutcome> {
  const current = stillOpen(pty, asked, earlier ? (now) => maybeBegun(now, asked, what) : sameDialog);
  if (!current) return earlier ? pressedBefore(asked, what) : CHANGED;

  switch (what.kind) {
    case 'text': {
      const typing = typedInput(asked);
      if (typing === 'field') return typeIntoField(pty, current, asked, what.text);
      if (typing === 'row') return typeIntoRow(pty, current, asked, what.text);
      return refuseWithNote(pty, current, asked, what.text);
    }
    case 'key':
      pty.write(what.key);
      return { kind: 'answered', label: what.label, dialog: current };
    case 'tab':
      return switchTab(pty, current, what.index, what.label);
    case 'page': {
      const awake = await wake(pty, current);
      if ('kind' in awake) return awake;
      return awake.more.uncounted
        ? reveal(pty, awake, what.direction, what.label)
        : scroll(pty, awake, what.direction, what.label);
    }
    case 'row':
      return pressOption(pty, current, what.index, what.label);
  }
}

function pressedBefore(dialog: TuiModal, what: Press): ModalOutcome {
  if (what.kind === 'text') return { kind: 'answered', label: typedLabel(what.text), dialog };
  const option = what.kind === 'row' ? dialog.options[what.index] : undefined;
  return { kind: 'answered', label: what.label, dialog, ...(option ? { option } : {}) };
}

const CHANGED: ModalOutcome = { kind: 'failed', why: 'the dialog changed before your answer reached it' };

/**
 * `modal` as it now stands on screen, or null when it has gone or become
 * another dialog.
 *
 * The tap can come minutes after the message went out. A key meant for this
 * dialog means something else anywhere else — at the input box, `s` is a
 * letter typed into the next message — so look again before pressing it.
 */
function stillOpen(pty: ModalPty, modal: TuiModal, same = sameDialog): TuiModal | null {
  const screen = pty.screen();
  const current = hasInputBox(screen) ? null : read(pty, screen);
  return current && same(current, modal) ? current : null;
}

/** What a tap on a plan's `Tell Claude what to change` is answered with. */
const WITHOUT_NOTE = '↩️ Send it back with no note';
const BACK_TO_CHOICES = '◀️ Back to the choices';

/**
 * Ask what should change in a plan, after a tap on the row that says so.
 *
 * In a terminal the row is a line to type on: the cursor lands there, the
 * note is typed, and Enter sends the plan back with it. A tap is the cursor
 * landing and nothing more. It used to be pressed like any other row, which
 * is Enter on the empty line, so the plan went back with no note and the
 * turn ended there. The note the tap had announced arrived after it as a new
 * prompt.
 *
 * So the tap asks, and the next message is the note ({@link typeIntoRow}).
 * Enter on the empty line still has its button, and so does the way back to
 * the plan's other rows, which in a terminal is an arrow key.
 */
function askWhatToChange(asker: Asker, journal: Journal): Promise<Closed> {
  const message = new EntityText()
    .add('✏️ ').bold('What should change?').newline()
    .italic("Send it as a message and I'll give it to Claude with the plan.")
    .build();
  return ask(asker, journal, { message, choices: [], labels: [WITHOUT_NOTE, BACK_TO_CHOICES], typing: true });
}

/**
 * True when two reads are of the same dialog, whatever has changed inside it.
 * A row can be redrawn while the dialog waits for its answer without changing
 * what that answer presses. A different heading, a different number of rows,
 * different keys in the footer or another tab would.
 */
function sameDialog(a: TuiModal, b: TuiModal): boolean {
  return a.title === b.title && a.options.length === b.options.length && sameHints(a, b)
    && a.tabs?.active === b.tabs?.active;
}

/**
 * True when two reads are of the same dialog and it says the same, wherever its
 * cursor is. For a dialog from before a restart, since nobody watched it since:
 * a Yes to one command must never go to another that is asked about the same way.
 */
function saysTheSame(a: TuiModal, b: TuiModal): boolean {
  return said(a) === said(b) && sameHints(a, b);
}

/**
 * True when `now` is the dialog that was asked about, and the bot before may have
 * begun to answer it with `what`. That moves the cursor, which can change what the
 * footer says, and types some or all of a message on its row or in its field. The
 * rest has to say the same.
 *
 * What stands in a field changes what is listed under it, so of a dialog with one
 * only the heading is left to go by. Typing in it commits nothing.
 */
function maybeBegun(now: TuiModal, asked: TuiModal, what: Press): boolean {
  if (what.kind === 'key') return saysTheSame(now, asked);
  if (what.kind !== 'text') return said(now) === said(asked);
  if (asked.field) return now.field !== undefined && now.title === asked.title && now.tabs?.active === asked.tabs?.active;
  const row = typedRow(asked)?.index;
  return said(now, row) === said(asked, row);
}

/** All a dialog says above its footer, but for what is on the row at `except`. */
function said({ title, tabs, parts, options }: TuiModal, except?: number): string {
  return JSON.stringify([
    title, tabs?.active, parts,
    options.map(({ index, number, text, detail }) => (index === except ? number : [number, text, detail])),
  ]);
}

/** True when two reads show the dialog exactly as it was: same rows, same cursor, same keys. */
function drawnAlike(a: TuiModal, b: TuiModal): boolean {
  return screenSignature(a.body) === screenSignature(b.body) && sameHints(a, b);
}

function sameHints(a: TuiModal, b: TuiModal): boolean {
  return a.hints.length === b.hints.length
    && a.hints.every((hint, i) => hint.key === b.hints[i].key && hint.action === b.hints[i].action);
}

/**
 * Walk the cursor to `index` and commit — but only after seeing it arrive.
 *
 * The re-read is the whole point. Arrow keys are a bet that the dialog moves
 * its cursor the way every dialog we measured moves it, and a bet that is
 * wrong must not end in Enter: a dialog whose cursor did not land where we
 * asked is one where Enter commits an option nobody chose.
 */
async function pressOption(
  pty: ModalPty, modal: TuiModal, index: number, label: string,
): Promise<ModalOutcome> {
  const landed = await walkTo(pty, modal, index);
  if ('kind' in landed) return landed;
  pty.write('\r');
  return { kind: 'answered', label, dialog: landed, option: modal.options[index] };
}

/** Walk the cursor to `index` and read the dialog back with it there, or say why it isn't. */
async function walkTo(
  pty: ModalPty, modal: TuiModal, index: number,
): Promise<TuiModal | Extract<ModalOutcome, { kind: 'failed' }>> {
  // A list that isn't taking keys has to be given them before a walk along it
  // can be counted.
  const from = await wake(pty, modal);
  if ('kind' in from) return from;
  const arrows = arrowsTo(from, index);
  if (arrows === null) return { kind: 'failed', why: 'the dialog\'s cursor position could not be read' };

  for (const arrow of arrows) {
    pty.write(arrow);
    await delay(ARROW_GAP_MS);
  }
  await delay(KEY_SETTLE_MS);

  const landed = read(pty);
  if (!landed) return { kind: 'failed', why: 'the dialog changed shape while being answered' };

  // Which row the cursor is on is read off what the row says. A list that
  // scrolls moves its rows under the cursor: past its first screen, `/mcp`'s
  // tool list keeps the cursor on its bottom row and shifts the rest, so the
  // row asked for is on screen but never at the index it was asked for at. A
  // list that didn't scroll has to match on the index too, which is what
  // tells apart two rows that read the same.
  const wanted = modal.options[index];
  const reached = landed.options[landed.highlighted];
  const scrolled = landed.more.above !== modal.more.above || landed.more.below !== modal.more.below;
  if (!reached || landed.resting || !sameRow(reached, wanted) || (!scrolled && landed.highlighted !== index)) {
    return {
      kind: 'failed',
      why: `the cursor stopped on "${reached?.label ?? 'no row'}", not "${wanted.label}"`,
    };
  }
  return landed;
}

/**
 * Give a resting list the keys: ↓ until its cursor is drawn live.
 *
 * `/config` opens with its keys going to the search box and its list's cursor
 * drawn grey on the first row. The first ↓ there moves to the list and leaves
 * the cursor where it is, so a walk of three arrows to the fourth row ended
 * on the third, and the row tapped was refused. From the dialog's tabs it is
 * two presses, the search box being on the way. How many is read off the
 * screen, not counted: the glyph turns from grey to its colour when the list
 * has the keys.
 *
 * Returns the dialog as it then stands, which is `modal` itself for a list
 * that was listening all along.
 */
async function wake(
  pty: ModalPty, modal: TuiModal,
): Promise<TuiModal | Extract<ModalOutcome, { kind: 'failed' }>> {
  let now = modal;
  for (let presses = 0; now.resting && presses < MAX_WAKE_STEPS; presses++) {
    pty.write('\x1b[B');
    await delay(KEY_SETTLE_MS);
    const next = read(pty);
    if (!next || next.highlighted < 0) {
      return { kind: 'failed', why: 'the dialog changed shape while being answered' };
    }
    now = next;
  }
  return now.resting ? { kind: 'failed', why: 'the dialog\'s list didn\'t take the cursor' } : now;
}

/** True when ←/→ will move along the dialog's tabs as it stands. */
function tabsListening(modal: TuiModal): boolean {
  if (modal.hints.some((hint) => hint.key.startsWith('←/→') && /^switch\b/.test(hint.action))) return true;
  // The question dialog draws the arrows on the row of tabs itself.
  if (modal.tabs?.arrows) return true;
  // A tab with nothing to pick (`/status`) names no arrows at all, and its
  // tabs take them: there is nowhere else for them to go.
  return modal.highlighted < 0 && !modal.hints.some((hint) => /[↑↓←→]/u.test(hint.key));
}

/**
 * Open the tab at `index`: get the keys to the row of tabs, then step along
 * it, watching each step land.
 *
 * Where ←/→ go depends on which part of the dialog has the keys. With them on
 * a list or in a search box they do something else, or nothing, and the tabs
 * are reached by going up: `/config` says `↑ to tabs` from its search box,
 * which is itself one ↑ above the top of its list. So ↑ is pressed until the
 * footer says the arrows switch tabs, for at most the rows above the cursor
 * and the two steps past them. A list that wraps at its top never gets
 * there, and the switch is given up with the cursor moved and nothing else.
 *
 * Then one arrow for each tab between here and there, never round the end,
 * and each has to open the tab next to the last. A tab opens before its
 * content has loaded, so the steps are checked on the row of tabs alone.
 */
async function switchTab(pty: ModalPty, modal: TuiModal, index: number, label: string): Promise<ModalOutcome> {
  const failed = (why: string): ModalOutcome => ({ kind: 'failed', why });
  if (!modal.tabs || index < 0 || index >= modal.tabs.names.length) {
    return failed('the dialog has no such tab');
  }

  let now = modal;
  const climb = (now.highlighted >= 0 ? now.highlighted + now.more.above : 0) + 2;
  for (let presses = 0; !tabsListening(now) && presses < climb; presses++) {
    pty.write('\x1b[A');
    const next = await redrawn(pty, now);
    if (!next?.tabs) return failed('the dialog\'s tabs couldn\'t be reached');
    now = next;
  }
  if (!tabsListening(now) || !now.tabs) return failed('the dialog\'s tabs couldn\'t be reached');

  let at = now.tabs.active;
  const arrow = index > at ? '\x1b[C' : '\x1b[D';
  while (at !== index) {
    const want = at + (index > at ? 1 : -1);
    pty.write(arrow);
    const opened = await tabOpened(pty, at);
    if (opened !== want) {
      return failed(`the dialog didn't open "${modal.tabs.names[want]}" when asked`);
    }
    at = want;
  }
  return { kind: 'answered', label, dialog: modal };
}

/** The tab that opened in place of `was`, or null if none did in time. */
async function tabOpened(pty: ModalPty, was: number): Promise<number | null> {
  const deadline = Date.now() + TAB_SWITCH_MS;
  while (Date.now() < deadline) {
    await delay(ARROW_GAP_MS);
    const tabs = tabsOn(pty.screen(), pty.marks?.());
    if (tabs && tabs.active !== was) return tabs.active;
  }
  return null;
}

/**
 * True when two reads are of the same row. A numbered row can say more with
 * the cursor on it than without: `/rewind` draws `4. Summarize from here`, and
 * `4. Summarize from here: add context (optional)` once the cursor arrives. It
 * is still row 4, so a row with a number matches when one text opens the other.
 */
function sameRow(a: ModalOption, b: ModalOption): boolean {
  if (a.number !== b.number) return false;
  if (a.text === b.text) return true;
  return a.number !== undefined && (a.text.startsWith(b.text) || b.text.startsWith(a.text));
}

/** What a message comes to as keys: one line, with nothing in it a terminal would act on. */
function keyable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function typedLabel(text: string): string {
  return `typed “${clip(keyable(text), 40)}”`;
}

/** The footer's `/ to search`: the list has the keys, and `/` hands them to the search box. */
function searchKey(hint: { key: string; action: string }): boolean {
  return hint.key === '/' && /^search\b/.test(hint.action);
}

/** How much of a typed message has to show up on screen to count as typed. */
const TYPED_NEEDLE = 16;

/**
 * Empty the line that is about to be typed on: of a file name `/export` put in
 * its field, an answer typed earlier, or what a bot that went down had typed of
 * this one. Ctrl+U clears one row of the screen, and a long text has more of
 * them, so it is pressed until nothing changes. On an empty line it does nothing.
 */
async function clearLine(pty: ModalPty): Promise<void> {
  let shown = read(pty);
  for (let presses = 0; shown && presses < MAX_CLEARS; presses++) {
    pty.write('\x15');
    shown = await redrawn(pty, shown);
  }
}

/**
 * Type a message into the dialog's text field, in place of what it holds.
 *
 * The field is read back, because text that didn't arrive is a dialog about to
 * be confirmed with something else in it. A field narrower than the text shows
 * the end of it, so either end counts.
 *
 * Before any of it, the keys have to be going to the field. `/config` keeps
 * them on its list once a row has been picked, and says `/ to search`.
 */
async function typeIntoField(pty: ModalPty, modal: TuiModal, asked: TuiModal, text: string): Promise<ModalOutcome> {
  const line = keyable(text);
  if (!line) return { kind: 'failed', why: 'the message had no text to type' };

  // With the keys on a list, text is keys pressed at it, and `/config` reads
  // Space as "change this setting". Where the footer names the key that moves
  // to the search box, that comes first, and has to have worked.
  if (modal.hints.some(searchKey)) {
    pty.write('/');
    await delay(KEY_SETTLE_MS);
    const focused = read(pty);
    if (!focused?.field || focused.hints.some(searchKey)) {
      return { kind: 'failed', why: 'the dialog\'s search box didn\'t take the keys' };
    }
  }

  await clearLine(pty);
  pty.write(line);
  await delay(KEY_SETTLE_MS);

  const shown = read(pty)?.field?.value.replace(/\s+/g, ' ');
  if (!shown || !(shown.includes(line.slice(0, TYPED_NEEDLE)) || shown.includes(line.slice(-TYPED_NEEDLE)))) {
    return { kind: 'failed', why: 'the dialog\'s field didn\'t take the text' };
  }
  return { kind: 'answered', label: typedLabel(text), dialog: asked };
}

/**
 * Answer a permission prompt No, with a note: walk to No, Tab, type, Enter.
 *
 * Each step is read back before the next. Tab has to have turned the row into
 * `No, and tell Claude what to do differently`, or the note would be typed at
 * a list, where its letters and digits are keys. And the note has to be in the
 * row before Enter, or Enter sends a bare No and the note is lost.
 *
 * A note that is open already, as a bot that went down can leave it, gets no
 * Tab: that would close it.
 */
async function refuseWithNote(pty: ModalPty, modal: TuiModal, asked: TuiModal, text: string): Promise<ModalOutcome> {
  const line = keyable(text);
  const no = refusalRow(asked);
  if (!line || !no) return { kind: 'failed', why: 'this dialog has no place for a note' };

  const landed = await walkTo(pty, modal, no.index);
  if ('kind' in landed) return landed;

  if (!noteOpen(landed, no)) {
    pty.write('\t');
    await delay(KEY_SETTLE_MS);
    if (!noteOpen(read(pty), no)) {
      return { kind: 'failed', why: 'the dialog didn\'t open a note on its No row' };
    }
  }

  await clearLine(pty);
  pty.write(line);
  await delay(KEY_SETTLE_MS);
  const typed = read(pty);
  const row = typed?.options[typed.highlighted];
  if (!typed || !row || row.number !== no.number || !row.text.includes(line.slice(0, TYPED_NEEDLE))) {
    return { kind: 'failed', why: 'the dialog didn\'t take the note' };
  }

  pty.write('\r');
  return { kind: 'answered', label: `No — ${clip(line, 40)}`, dialog: typed, option: no };
}

/** True when the cursor is on the No row and that is a note to type in: it then reads `No, …`. */
function noteOpen(modal: TuiModal | null, no: ModalOption): boolean {
  const row = modal?.options[modal.highlighted];
  return row !== undefined && row.number === no.number && row.text !== no.text && /^No\b/.test(row.text);
}

/**
 * Answer a question, or a plan, in words: walk to the row that takes them,
 * type, and send. See {@link typedInput}.
 *
 * The text is read back in the row before anything is sent, since Enter on an
 * empty row declines the question outright.
 *
 * A row with a checkbox is not sent. Typing ticks it, and Enter there moves
 * the dialog on past the other boxes. The cursor goes back up a row instead:
 * on the typed row the arrow keys move along the text, not the dialog's tabs.
 */
async function typeIntoRow(pty: ModalPty, modal: TuiModal, asked: TuiModal, text: string): Promise<ModalOutcome> {
  const line = keyable(text);
  const row = typedRow(asked);
  if (!line || !row) return { kind: 'failed', why: 'this dialog has no place for a typed answer' };

  const landed = await walkTo(pty, modal, row.index);
  if ('kind' in landed) return landed;

  await clearLine(pty);
  pty.write(line);
  await delay(KEY_SETTLE_MS);
  const typed = read(pty);
  const shown = typed?.options[typed.highlighted];
  if (!typed || !shown || shown.number !== row.number || !shown.text.includes(line.slice(0, TYPED_NEEDLE))) {
    return { kind: 'failed', why: 'the dialog didn\'t take the text' };
  }

  const label = typedLabel(text);
  if (row.text.startsWith('[')) {
    pty.write('\x1b[A');
    return { kind: 'answered', label, dialog: asked };
  }
  pty.write('\r');
  return { kind: 'answered', label, dialog: typed, option: row };
}

/**
 * Bring one more row of a windowed list into view.
 *
 * A list that marks its edge with a bare arrow says only that it goes on, so
 * there is no count to scroll by ({@link scroll}). Its window moves when the
 * cursor steps past the edge row, one row a step. So: walk to the edge row,
 * step once more, which the marker says is there to step to, and check the
 * cursor is still on the edge with a new row under it. Then one step back.
 * The cursor hides the marker of the row it is on, so with it left on the edge
 * the next screen could not say whether the list goes on further.
 */
async function reveal(
  pty: ModalPty, modal: TuiModal, direction: 'up' | 'down', label: string,
): Promise<ModalOutcome> {
  const [on, back] = direction === 'down' ? ['\x1b[B', '\x1b[A'] : ['\x1b[A', '\x1b[B'];
  const edgeOf = (m: TuiModal): number => (direction === 'down' ? m.options.length - 1 : 0);

  const atEdge = await walkTo(pty, modal, edgeOf(modal));
  if ('kind' in atEdge) return atEdge;

  pty.write(on);
  const shifted = await redrawn(pty, atEdge);
  const was = atEdge.options[atEdge.highlighted];
  const now = shifted?.options[shifted.highlighted];
  if (!shifted || !now || !was || shifted.highlighted !== edgeOf(shifted) || sameRow(now, was)) {
    return { kind: 'failed', why: 'the list didn\'t move on the way it said it would' };
  }

  pty.write(back);
  await redrawn(pty, shifted);
  return { kind: 'answered', label, dialog: modal };
}

/**
 * Scroll a long list on by a screenful less one row. The one row is what
 * keeps the screens joined: a list that has scrolled draws a marker at the
 * end it came from, in a row's place, and a whole screenful would carry the
 * row beside the old screen past without ever drawing it.
 *
 * One arrow at a time, with the list read after each, until its `↓ 92 more`
 * has come down by that much. Counting the presses ahead of time would mean
 * knowing how the list scrolls, and lists don't agree: some move the cursor
 * to their edge before the rows move at all, while `/mcp`'s tool list, once
 * past its first screen, moves every row on every press. Nothing is committed
 * either way, so nothing needs confirming. Wherever the list ends up is the
 * next screen, and it is relayed like any other.
 */
async function scroll(
  pty: ModalPty, modal: TuiModal, direction: 'up' | 'down', label: string,
): Promise<ModalOutcome> {
  const hidden = (m: TuiModal): number => (direction === 'down' ? m.more.below : m.more.above);
  if (modal.highlighted < 0 || hidden(modal) === 0) {
    return { kind: 'failed', why: 'the list had nothing further to scroll to' };
  }
  const arrow = direction === 'down' ? '\x1b[B' : '\x1b[A';
  const goal = Math.max(0, hidden(modal) - Math.max(1, modal.options.length - 1));
  // A walk to the edge and a page past it is the most this takes. A list
  // still short of the goal after that isn't scrolling the way it says.
  const most = 2 * modal.options.length + hidden(modal);

  let now = modal;
  for (let presses = 0; hidden(now) > goal && presses < most; presses++) {
    pty.write(arrow);
    const next = await redrawn(pty, now);
    if (!next) return { kind: 'failed', why: 'the list stopped moving while being scrolled' };
    now = next;
  }
  return { kind: 'answered', label, dialog: modal };
}

/** The dialog once the screen has redrawn after a key, or null if it doesn't redraw in time. */
async function redrawn(pty: ModalPty, before: TuiModal): Promise<TuiModal | null> {
  const deadline = Date.now() + REDRAW_MS;
  while (Date.now() < deadline) {
    await delay(ARROW_GAP_MS);
    const screen = pty.screen();
    const next = hasInputBox(screen) ? null : read(pty, screen);
    if (next && !drawnAlike(next, before)) return next;
  }
  return null;
}

/**
 * The dialog standing between claude and the end of a turn, or null.
 *
 * Both halves matter. Claude draws its input box for the whole of a working
 * turn, so the box being *gone* is what separates a dialog from ordinary
 * progress; and an ordinary footer (`⏵⏵ bypass permissions on · ← for agents`)
 * parses as no dialog, so a half-drawn frame can't be mistaken for one.
 *
 * Split out from the caller because this is the judgement that decides whether
 * a turn gets interrupted, and it is worth being able to point real screens at.
 */
export function blockingModal(screenText: string, marks?: string): TuiModal | null {
  if (hasInputBox(screenText)) return null;
  return parseModal(screenText, marks);
}

/** One answer given to a dialog on the way through it: the screen it went into, and what was pressed there. */
export interface DialogStep {
  dialog: TuiModal;
  label: string;
  /** The row picked, when the answer was a row. */
  option?: ModalOption;
}

/**
 * How a dialog the relay followed ended: closed, left open for one of the
 * reasons in {@link OpenDialog}, or withdrawn. A closed one carries the answers
 * that closed it, in order, for a caller that needs to know what was just done
 * (rewind.ts).
 */
export type DialogOutcome = { kind: 'closed'; label: string; steps: DialogStep[] } | { kind: 'withdrawn' } | OpenDialog;

export interface DialogTiming {
  /** How long a press gets to close the dialog or move it on before it counts as still open. */
  clearMs: number;
  /** How long a screen the dialog moved on to must stand still before it is relayed. */
  settleMs: number;
}

/**
 * Relay a dialog, and keep relaying it for as long as answering it leads on
 * to more of it.
 *
 * Every press used to be expected to close the dialog. In `/mcp` that holds
 * only for the last one: picking a server opens that server's screen, `View
 * tools` opens its tool list, and Esc there steps back up a level rather than
 * out. The first tap left the menu on whatever screen it opened and ended the
 * turn calling the dialog still open — so a menu could be opened from the
 * chat, and never used. What a press leads to is looked at instead: claude
 * back at its input box ends the relay, a screen that differs from the one
 * answered is relayed in its turn, and only a press that changes nothing
 * leaves the dialog counted as still open.
 *
 * No count caps the screens. Each one waits on a tap, and each offers "Leave
 * it alone", so the person answering decides when it ends.
 *
 * What it notes stays in the journal when it is over, for the caller to
 * {@link forgetRelay} once it has dealt with what came of it.
 */
export async function relayDialog(pty: ModalPty, asker: Asker, timing: DialogTiming): Promise<DialogOutcome> {
  const notes = scoped(asker.journal, NOTES);
  notes.set('claude', asker.claude);
  for (;;) {
    const outcome = await relayModal(pty, asker);
    if (outcome.kind !== 'answered') return outcome;
    const { dialog, label, option } = outcome;
    const next = await afterPress(pty, dialog, timing);
    if (next === 'unchanged') return { kind: 'still-open', label };
    const steps = [...notes.get<DialogStep[]>('steps') ?? [], { dialog, label, ...(option ? { option } : {}) }];
    if (next === 'closed') return { kind: 'closed', label, steps };
    notes.set('steps', steps);
    notes.forget('screen');
  }
}

/**
 * Where a press left the dialog: closed, moved on to a screen of its own, or
 * still showing exactly what was answered when the deadline came.
 *
 * Closed counts the moment the input box is back, as it always has. A new
 * screen has to stand still first, as a screen must before the readiness wait
 * will read it: a read taken while claude is still drawing can catch a frame
 * halfway, and buttons built from it would be for a dialog that was never on
 * screen. Only a press that changed nothing at all waits out the deadline.
 */
export async function afterPress(
  pty: ModalPty,
  pressed: TuiModal,
  timing: DialogTiming,
): Promise<'closed' | 'moved' | 'unchanged'> {
  const deadline = Date.now() + timing.clearMs;
  let seen: string | null = null;
  let stillSince = Date.now();
  while (Date.now() < deadline) {
    const screen = pty.screen();
    if (hasInputBox(screen)) return 'closed';
    const signature = screenSignature(screen);
    if (signature !== seen) {
      seen = signature;
      stillSince = Date.now();
    } else if (Date.now() - stillSince >= timing.settleMs) {
      const modal = read(pty, screen);
      if (modal && !drawnAlike(modal, pressed)) return 'moved';
    }
    await delay(PRESS_POLL_MS);
  }
  return 'unchanged';
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Send the dialog, and say which entities it went out with — closing it later
 * has to repeat them, or the edit strips the formatting.
 */
async function send(
  ctx: Context,
  sessionKey: string,
  { text, entities }: EntityMessage,
  keyboard: { text: string; callback_data: string }[][] | undefined,
): Promise<PostedQuestion> {
  const { chatId, threadId } = parseSessionKey(sessionKey);
  const extra = {
    ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
  };
  try {
    const { message_id: messageId } = await ctx.api.sendMessage(chatId, text, { ...extra, entities });
    return { chatId, messageId, text, entities };
  } catch (err) {
    // Nothing in the text is parsed, so if Telegram refused it, an entity is
    // what it refused — and that shouldn't cost the dialog its buttons, the
    // only way to answer it from the chat. Anything else, like a network
    // failure, fails the plain send too and surfaces as it always did.
    console.warn('[ModalRelay] formatted dialog refused, sending it plain:', sanitizeError(err));
    const { message_id: messageId } = await ctx.api.sendMessage(chatId, text, extra);
    return { chatId, messageId, text };
  }
}
