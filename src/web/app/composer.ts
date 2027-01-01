/**
 * The box you type in.
 *
 * It has the focus whenever nothing else needs it, and nothing that happens in
 * the page takes that away: it stands apart from what is redrawn. What you typed
 * stays with its thread until you send it, over a reload too.
 */

const DRAFTS = 'telecoder:drafts';
const SAVE_MS = 400;

export class Composer {
  private readonly drafts: Record<string, string>;
  private key: string | undefined;
  private saving: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly box: HTMLTextAreaElement,
    private readonly button: HTMLButtonElement,
    private readonly send: (key: string, text: string) => void,
    /** There is other text in the box. */
    private readonly changedText: () => void,
  ) {
    let kept: Record<string, string> = {};
    try {
      kept = JSON.parse(localStorage.getItem(DRAFTS) ?? '{}') as Record<string, string>;
    } catch { /* none */ }
    this.drafts = kept;
    box.addEventListener('input', () => this.changed());
    window.addEventListener('pagehide', () => this.save());
    button.addEventListener('click', () => this.submit());
  }

  get isEmpty(): boolean {
    return this.box.value === '';
  }

  /** Switch to a thread and what you were typing there. `closed` says why nothing can be sent to it. */
  show(key: string, closed?: string): void {
    this.box.disabled = closed !== undefined;
    this.box.placeholder = closed ?? 'Message Claude';
    if (key !== this.key) {
      this.key = key;
      this.put(this.drafts[key] ?? '');
    }
    this.button.disabled = this.box.disabled || this.box.value.trim() === '';
  }

  /** What was being typed for one thread is for another: the new one it was for is there now. */
  move(from: string, to: string): void {
    if (this.drafts[from] !== undefined) this.drafts[to] = this.drafts[from]!;
    delete this.drafts[from];
    if (this.key === from) this.key = to;
    this.save();
  }

  /** Take the focus. Not from a field that has it. */
  focus(): void {
    if (this.box.disabled || document.activeElement === this.box || document.activeElement instanceof HTMLInputElement) return;
    this.box.focus({ preventScroll: true });
  }

  /** Forget all that was being typed. */
  forget(): void {
    for (const key of Object.keys(this.drafts)) delete this.drafts[key];
    this.put('');
    this.save();
  }

  submit(): void {
    const text = this.box.value.trim();
    if (!text || !this.key || this.box.disabled) return;
    this.put('');
    this.changed();
    this.save();
    this.send(this.key, text);
    this.focus();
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
    this.grow();
    this.changedText();
  }

  private changed(): void {
    if (!this.key) return;
    if (this.box.value) this.drafts[this.key] = this.box.value;
    else delete this.drafts[this.key];
    this.button.disabled = this.box.value.trim() === '';
    this.grow();
    this.changedText();
    clearTimeout(this.saving);
    this.saving = setTimeout(() => this.save(), SAVE_MS);
  }

  private save(): void {
    clearTimeout(this.saving);
    localStorage.setItem(DRAFTS, JSON.stringify(this.drafts));
  }

  /** Where the stylesheet's `field-sizing` isn't known. */
  private grow(): void {
    if (CSS.supports('field-sizing', 'content')) return;
    this.box.style.height = 'auto';
    this.box.style.height = `${this.box.scrollHeight}px`;
  }
}
