/**
 * The box you type in.
 *
 * It has the focus whenever nothing else needs it, and nothing that happens in
 * the page takes that away: it stands apart from what is redrawn. What you typed
 * stays with its thread until you send it, over a reload too. While it is empty
 * it shows the next prompt Claude Code suggests, for you to take.
 */

import type { Drafts } from './drafts.js';

export class Composer {
  private key: string | undefined;
  /** The next prompt Claude Code suggests. */
  private suggestion: string | undefined;
  /** The one that was there when you sent something, until the server knows it is gone. */
  private spent: string | undefined;

  constructor(
    private readonly box: HTMLTextAreaElement,
    private readonly button: HTMLButtonElement,
    private readonly useButton: HTMLButtonElement,
    private readonly drafts: Drafts,
    private readonly send: (key: string, text: string) => void,
    /** There is other text in the box. */
    private readonly changedText: () => void,
  ) {
    box.addEventListener('input', () => this.changed());
    window.addEventListener('pagehide', () => drafts.save());
    button.addEventListener('click', () => this.submit());
  }

  get isEmpty(): boolean {
    return this.box.value === '';
  }

  /** Whether there is a suggested prompt to take. Not once you type something yourself. */
  get offers(): boolean {
    return this.suggestion !== undefined && this.isEmpty && !this.box.disabled;
  }

  /** Switch to a thread and what you were typing there. `closed` says why nothing can be sent to it. */
  show(key: string, { closed, suggestion }: { closed?: string; suggestion?: string } = {}): void {
    this.box.disabled = closed !== undefined;
    if (key !== this.key || suggestion !== this.spent) this.spent = undefined;
    this.suggestion = this.spent === undefined ? suggestion : undefined;
    const placeholder = closed ?? this.suggestion ?? 'Message Claude';
    if (this.box.placeholder !== placeholder) {
      this.box.placeholder = placeholder;
      this.grow();
    }
    if (key !== this.key) {
      // Just spaces aren't worth keeping.
      if (this.key && !this.drafts.has(this.key)) this.drafts.set(this.key, '');
      this.key = key;
      this.put(this.drafts.get(key));
    }
    this.button.disabled = this.box.disabled || this.box.value.trim() === '';
    this.useButton.hidden = !this.offers;
  }

  /** The text for this thread was changed from outside the box, as in another tab. */
  refresh(): void {
    if (this.key && this.drafts.get(this.key) !== this.box.value) this.put(this.drafts.get(this.key));
    this.button.disabled = this.box.disabled || this.box.value.trim() === '';
  }

  /** What was being typed for one thread is for another: the new one it was for is there now. */
  move(from: string, to: string): void {
    this.drafts.set(to, this.drafts.get(from));
    this.drafts.set(from, '');
    if (this.key === from) this.key = to;
    this.drafts.save();
  }

  /** Take the focus. Not from a field that has it. */
  focus(): void {
    if (this.box.disabled || document.activeElement === this.box || document.activeElement instanceof HTMLInputElement) return;
    this.box.focus({ preventScroll: true });
  }

  /** Forget all that was being typed. */
  forget(): void {
    this.drafts.forget();
    this.put('');
  }

  submit(): void {
    const text = this.box.value.trim();
    if (!text || !this.key || this.box.disabled) return;
    this.spent = this.suggestion;
    this.suggestion = undefined;
    this.box.placeholder = 'Message Claude';
    this.put('');
    this.changed();
    this.drafts.save();
    this.send(this.key, text);
    this.focus();
  }

  /** Put the suggested prompt in the box, to send or change. */
  useSuggestion(): void {
    if (!this.offers) return;
    this.box.focus({ preventScroll: true });
    document.execCommand('insertText', false, this.suggestion);
  }

  newLine(): void {
    // Unlike setting the value, this can be undone with Ctrl+Z.
    document.execCommand('insertText', false, '\n');
  }

  /** Put text back that wasn't sent, ahead of what is there. */
  giveBack(text: string): void {
    this.put([text, this.box.value].filter(Boolean).join('\n\n'));
    this.changed();
    this.focus();
  }

  private put(text: string): void {
    this.box.value = text;
    this.box.setSelectionRange(text.length, text.length);
    this.useButton.hidden = !this.offers;
    this.grow();
    this.changedText();
  }

  private changed(): void {
    if (!this.key) return;
    this.drafts.set(this.key, this.box.value);
    this.button.disabled = this.box.value.trim() === '';
    this.useButton.hidden = !this.offers;
    this.grow();
    this.changedText();
  }

  /** Where the stylesheet's `field-sizing` isn't known. */
  private grow(): void {
    if (CSS.supports('field-sizing', 'content')) return;
    this.box.style.height = 'auto';
    this.box.style.height = `${this.box.scrollHeight}px`;
  }
}
