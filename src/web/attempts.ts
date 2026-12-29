/** Keeps count of who guesses wrong, and says when it's enough for now. */

/** Addresses that are kept in mind. Beyond it the one that failed longest ago goes. */
const MAX_KEPT = 10_000;

export class Attempts {
  private readonly wrong = new Map<string, { count: number; until: number }>();

  /** `max` wrong ones, and it's over until `forMs` after the last. */
  constructor(private readonly max: number, private readonly forMs: number, private readonly now: () => number = Date.now) {}

  allows(who: string): boolean {
    const found = this.wrong.get(who);
    if (found && found.until <= this.now()) this.wrong.delete(who);
    return (this.wrong.get(who)?.count ?? 0) < this.max;
  }

  failed(who: string): void {
    const count = this.allows(who) ? (this.wrong.get(who)?.count ?? 0) + 1 : this.max;
    // At the end, so that the first one is the oldest.
    this.wrong.delete(who);
    this.wrong.set(who, { count, until: this.now() + this.forMs });
    if (this.wrong.size > MAX_KEPT) this.wrong.delete(this.wrong.keys().next().value!);
  }

  forget(who: string): void {
    this.wrong.delete(who);
  }
}

/**
 * Where a request came from, by what the web server in front adds at the end of
 * X-Forwarded-For. What stands before that is what the other side claims.
 */
export function whereFrom(forwardedFor: string | string[] | undefined): string {
  const address = [forwardedFor ?? []].flat().join(',').split(',').at(-1)!.trim().toLowerCase();
  if (!address.includes(':') || address.includes('.')) return address || 'unknown';
  // Whoever has one IPv6 address has the 2^64 around it as well.
  const [head = '', tail] = address.split('::');
  const groups = head.split(':').filter(Boolean);
  const after = tail === undefined ? [] : tail.split(':').filter(Boolean);
  const all = tail === undefined ? groups : [...groups, ...Array<string>(Math.max(0, 8 - groups.length - after.length)).fill('0'), ...after];
  return all.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':');
}
