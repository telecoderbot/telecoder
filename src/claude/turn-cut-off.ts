/**
 * A turn whose claude ended before the turn did, while the bot wasn't there to
 * see it: the machine went down, or the launcher was restarted, which ends every
 * claude. Nobody can go on with such a turn. What claude did in it stays done, and
 * the conversation has it as far as it got.
 */
export class TurnCutOffError extends Error {
  constructor() {
    super('Claude ended before the turn did.');
    this.name = 'TurnCutOffError';
  }
}
