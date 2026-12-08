/**
 * A prompt that never reached Claude: the input box didn't take it, never
 * appeared, or Claude was still busy with an earlier turn. Unlike most turn
 * failures, sending the same message again is the whole fix, so the chat's
 * error reply offers ↩️ Send it again (bot/handlers/resend.ts).
 *
 * Told apart by the `undelivered` flag rather than the class alone, so that
 * an error with a class of its own (DialogLeftOpen, before the prompt) can
 * carry it too.
 */
export class UndeliveredError extends Error {
  readonly undelivered = true;

  constructor(message: string) {
    super(message);
    this.name = 'UndeliveredError';
  }
}

/** Whether `error` says the prompt never reached Claude. */
export function isUndelivered(error: unknown): boolean {
  return error instanceof Error && (error as { undelivered?: unknown }).undelivered === true;
}
