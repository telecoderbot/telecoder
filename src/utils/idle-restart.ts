/**
 * The launcher's tally of a restart of every bot, after /botrebuild or for
 * /botrestart all: which are back, which are on their way, which are still
 * finishing something and what, and the status message that says so. It is the
 * only message about it, so it also names a bot that doesn't come back.
 *
 * Bookkeeping only — the launcher does the restarting and the messaging, and
 * src/restart-when-idle.ts is the workers' end. Kept apart from the launcher,
 * like prefs-relay.ts, because the launcher runs its code at import.
 */

export interface IdleRestartOrigin {
  /** The instance whose chat holds the status message. */
  instance: string;
  chatId: number;
  messageId: number;
  /** Said under the tally the whole way through — the stale-launcher warning. */
  note?: string;
  /** Every bot at once, on the code there is: /botrestart all. */
  now?: boolean;
}

export interface IdleRestartRender {
  text: string;
  note?: string;
  /** Whether the message still offers "restart the rest now" and "cancel". */
  buttons: boolean;
  /** Nothing more is coming, so this is what the message has to end up saying. */
  final: boolean;
  /** Everything that is up runs what's on disk, so the version says which code that is. */
  version: boolean;
}

/** 'asked' until its worker is gone, 'down' until the next one listens. */
type Going = { state: 'asked' | 'down'; late?: boolean };

export class IdleRestart {
  /** Instances still to restart, with what each last said it was doing. */
  private readonly waiting = new Map<string, string>();
  /** Instances on their way: asked to restart, and not back yet. */
  private readonly going = new Map<string, Going>();
  private readonly back: string[] = [];
  /** Instances the launcher doesn't start again: they crash, or stop on their settings. */
  private readonly lost: string[] = [];
  private readonly forced: string[] = [];
  /** Set by cancel(): the instances it left on the old build. */
  private leftOnCancel: string[] | null = null;
  private superseded = false;

  constructor(readonly origin: IdleRestartOrigin, instances: string[]) {
    for (const name of instances) this.waiting.set(name, '');
  }

  isWaitingOn(name: string): boolean {
    return this.waiting.has(name);
  }

  waitingOn(): string[] {
    return [...this.waiting.keys()];
  }

  /** Record what an instance says it is still doing. False if not waiting on it. */
  busy(name: string, detail: string): boolean {
    if (!this.waiting.has(name)) return false;
    this.waiting.set(name, detail);
    return true;
  }

  /** An instance is asked to go. False if it had been already. */
  restarting(name: string, opts: { forced?: boolean } = {}): boolean {
    if (!this.waiting.delete(name)) return false;
    this.going.set(name, { state: 'asked' });
    if (opts.forced) this.forced.push(name);
    return true;
  }

  /** An instance's worker is gone, whether it was asked to go or went by itself. */
  down(name: string): boolean {
    const known = this.waiting.delete(name) || this.going.has(name);
    if (known) this.going.set(name, { ...this.going.get(name), state: 'down' });
    return known;
  }

  /** An instance is up and listening. False when that's not the one it was waiting for. */
  up(name: string): boolean {
    if (this.going.get(name)?.state !== 'down') return false;
    this.going.delete(name);
    this.back.push(name);
    return true;
  }

  /** An instance has been on its way for long enough to say so. False if it's back. */
  late(name: string): boolean {
    const going = this.going.get(name);
    if (!going) return false;
    going.late = true;
    return true;
  }

  /** The launcher has given up on an instance. */
  givenUp(name: string): boolean {
    if (!this.forget(name)) return false;
    this.lost.push(name);
    return true;
  }

  /** An instance is no longer one of the launcher's, or not under this name. */
  forget(name: string): boolean {
    const waited = this.waiting.delete(name);
    return this.going.delete(name) || waited;
  }

  /** Stop waiting. Returns the instances left on the old build. */
  cancel(): string[] {
    const left = this.waitingOn();
    this.waiting.clear();
    this.leftOnCancel = left;
    return left;
  }

  /** A newer restart took over; this message only needs closing. */
  supersede(): void {
    this.superseded = true;
  }

  isFinished(): boolean {
    return this.superseded || (this.waiting.size === 0 && this.going.size === 0);
  }

  render(): IdleRestartRender {
    const { note, now } = this.origin;
    const final = this.isFinished();
    const say = (lines: string[], version = false): IdleRestartRender => ({
      text: lines.join('\n'), ...(note ? { note } : {}), buttons: !final && this.waiting.size > 0, final, version,
    });

    if (this.superseded) {
      const gone = [...this.back, ...this.going.keys()].join(', ');
      return say(['🔄 Superseded by a newer restart.', ...(gone ? ['', `✅ Restarted: ${gone}`] : [])]);
    }

    const onTheirWay = [...this.going].filter(([, { late }]) => !late).map(([name]) => name).join(', ');
    const states = [
      ...(onTheirWay ? [`🔁 ${onTheirWay}`] : []),
      ...[...this.waiting].map(([name, detail]) => `⏳ ${name} — ${detail || 'checking'}`),
      ...[...this.going].filter(([, { late }]) => late).map(([name]) => `⚠️ ${name} isn't back yet`),
      ...this.lost.map((name) => `❌ ${name} doesn't start any more. The log says why.`),
    ];
    const done = this.back.join(', ');

    if (this.leftOnCancel) {
      const left = this.leftOnCancel.join(', ');
      return say([
        '✖️ Restart cancelled.', '',
        ...(done ? [`✅ Restarted: ${done}`] : []),
        ...states,
        ...(left ? [`⏸ Still on the old build: ${left}`] : []),
      ]);
    }

    if (!final) {
      const title = now ? '🔁 Restarting all bots.'
        : this.waiting.size > 0 ? '🔄 Restarting each bot on the new build once it has nothing left to finish.'
          : '🔄 Restarting the bots on the new build.';
      return say([title, '', ...(done ? [`✅ ${done}`] : []), ...states]);
    }

    const count = this.back.length;
    const where = now ? 'back' : 'on the new build';
    const forced = this.forced.length && !now ? ` (${this.forced.join(', ')} without waiting)` : '';
    if (this.lost.length) {
      return say([`⚠️ ${count} of ${count + this.lost.length} bots are ${where}${forced}.`, '', ...states], count > 0);
    }
    return say([`✅ ${count === 1 ? 'The bot is' : `All ${count} bots are`} ${where}${forced}.`], true);
  }
}
