/**
 * What you typed and didn't send, by thread. The browser keeps it.
 *
 * Every tab has them all, so each writes down only what was changed in it, on top
 * of what the others did.
 */

export const DRAFTS = 'telecoder:drafts';
const SAVE_MS = 400;

export class Drafts {
  private texts: Record<string, string> = {};
  /** Changed here and not written down yet. */
  private readonly unsaved = new Set<string>();
  private saving: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage) {
    this.refresh();
  }

  get(key: string): string {
    return this.texts[key] ?? '';
  }

  /** Whether there is anything to send. */
  has(key: string): boolean {
    return this.get(key).trim() !== '';
  }

  /** The threads that have something to send. */
  keys(): string[] {
    return Object.keys(this.texts).filter((key) => this.has(key));
  }

  set(key: string, text: string): void {
    if (text === this.get(key)) return;
    if (text) this.texts[key] = text;
    else delete this.texts[key];
    this.unsaved.add(key);
    clearTimeout(this.saving);
    this.saving = setTimeout(() => this.save(), SAVE_MS);
  }

  /** Take over what the other tabs wrote down. */
  refresh(): void {
    const mine = [...this.unsaved].map((key) => [key, this.get(key)] as const);
    try {
      this.texts = JSON.parse(this.storage.getItem(DRAFTS) ?? '{}') as Record<string, string>;
    } catch {
      this.texts = {};
    }
    for (const [key, text] of mine) {
      if (text) this.texts[key] = text;
      else delete this.texts[key];
    }
  }

  save(): void {
    clearTimeout(this.saving);
    if (this.unsaved.size === 0) return;
    this.refresh();
    this.storage.setItem(DRAFTS, JSON.stringify(this.texts));
    this.unsaved.clear();
  }

  forget(): void {
    clearTimeout(this.saving);
    this.texts = {};
    this.unsaved.clear();
    this.storage.setItem(DRAFTS, '{}');
  }
}
