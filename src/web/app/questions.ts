/**
 * What Claude asks in the open thread, with buttons to answer.
 *
 * It stands between the conversation and the message box, so it is in view
 * wherever you are reading, and typing an answer in the box is as near. What a
 * button does is up to the bot: a question goes away, or changes, when the bot
 * says so.
 */

import type { Question, QuestionButton, ThreadInfo } from '../protocol.js';
import { el } from './dom.js';

/** The bot tells of a question that closed right after it took the answer. */
const CLOSES_WITHIN_MS = 5000;
/** Buttons that a shortcut reaches. */
const NUMBERED = 9;

/** Telegram stacks buttons on a phone's width. Here the ones that had a row to themselves share one. */
function layOut(rows: QuestionButton[][]): QuestionButton[][] {
  const laid: QuestionButton[][] = [];
  let shared: QuestionButton[] | undefined;
  for (const row of rows) {
    if (row.length > 1) shared = undefined;
    else if (shared) {
      shared.push(...row);
      continue;
    } else shared = [...row];
    laid.push(shared ?? row);
  }
  return laid;
}

export class Questions {
  private key: string | undefined;
  private shown = '';
  private buttons: { question: Question; button: QuestionButton }[] = [];
  /** The button that was pressed and what the bot said to it, or why it didn't get there. */
  private pressed: { question: number; data: string } | undefined;
  private said = '';
  private clears: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly host: HTMLElement,
    private readonly tap: (key: string, question: number, data: string) => Promise<string | undefined>,
    /** The keys of the n-th button, to show on it. */
    private readonly keysOf: (n: number) => string | undefined,
  ) {}

  show(thread: ThreadInfo | undefined): void {
    if (thread?.key !== this.key) this.settle('');
    this.key = thread?.key;
    const questions = thread?.questions ?? [];
    // What Telegram has to be opened for: a poll, a group, a message that was set aside.
    const elsewhere = thread?.state === 'waiting' && questions.length === 0 ? thread : undefined;
    const now = JSON.stringify([questions, elsewhere?.detail, elsewhere?.link]);
    if (now !== this.shown) {
      this.shown = now;
      // It moved on: whatever was said is about what was there before.
      this.settle('');
      this.draw(questions, elsewhere);
    }
    this.host.hidden = questions.length === 0 && !elsewhere;
  }

  /** Press the n-th button, counted from 1. */
  press(n: number): void {
    const found = this.buttons[n - 1];
    if (found) void this.send(found.question, found.button.data);
  }

  /** The shortcuts changed. */
  redraw(): void {
    this.shown = '';
  }

  private draw(questions: Question[], elsewhere: ThreadInfo | undefined): void {
    this.buttons = questions.flatMap((question) => question.rows.flat().map((button) => ({ question, button })));
    let n = 0;
    this.host.replaceChildren(...questions.map((question) => {
      const text = el('div', 'text');
      // Escaped by the server (markdown-html.ts), as a conversation is.
      text.innerHTML = question.html;
      return el('section', 'question', text, ...layOut(question.rows).map((row) => el('div', 'answers', ...row.map((button) => {
        const made = el('button', '', el('span', '', button.text)) as HTMLButtonElement;
        made.type = 'button';
        made.dataset.data = button.data;
        const keys = ++n <= NUMBERED ? this.keysOf(n) : undefined;
        if (keys) made.append(el('kbd', '', keys));
        made.addEventListener('click', () => void this.send(question, button.data));
        return made;
      }))));
    }));
    if (elsewhere) {
      const link = el('a', '', 'Open it') as HTMLAnchorElement;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      if (elsewhere.link) link.href = elsewhere.link;
      this.host.append(el('p', 'elsewhere', `Waits for you in Telegram: ${elsewhere.detail ?? 'a question'}. `, ...(elsewhere.link ? [link] : [])));
    }
    this.host.append(el('p', 'said'));
    this.mark();
  }

  private async send(question: Question, data: string): Promise<void> {
    if (!this.key || this.pressed) return;
    const { key } = this;
    const pressed = { question: question.id, data };
    this.pressed = pressed;
    this.said = '';
    this.mark();
    let said: string | undefined;
    try {
      said = await this.tap(key, question.id, data);
    } catch (err) {
      said = err instanceof Error && err.message ? err.message : 'That didn\'t get there. Try again.';
      if (this.pressed === pressed) this.settle(said);
      return;
    }
    if (this.pressed !== pressed) return;
    this.said = said ?? '';
    this.mark();
    // It is still there: this button does something else, or did nothing.
    clearTimeout(this.clears);
    this.clears = setTimeout(() => this.settle(this.said), CLOSES_WITHIN_MS);
  }

  /** Take buttons again. */
  private settle(said: string): void {
    clearTimeout(this.clears);
    this.pressed = undefined;
    this.said = said;
    this.mark();
  }

  private mark(): void {
    for (const button of this.host.querySelectorAll<HTMLButtonElement>('.answers button')) {
      button.disabled = this.pressed !== undefined;
      button.classList.toggle('pressed', this.pressed?.data === button.dataset.data);
    }
    const said = this.host.querySelector<HTMLElement>('.said');
    if (said) {
      said.textContent = this.said;
      said.hidden = !this.said;
    }
  }
}
