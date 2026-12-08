/**
 * A turn that stopped at one of Claude Code's dialogs with the dialog still
 * open (see `openDialogError` in modal-relay.ts for the wording).
 *
 * One of these is not a failure: nobody answered within the question timeout.
 * Claude Code has no such timeout, the bot adds it so that a chat isn't held
 * for ever, and the dialog stays open for the next message. That used to be
 * announced twice, once on the dialog's own message and once as a
 * `❌ Error: …` reply, which read as if something had broken.
 */
export class DialogLeftOpen extends Error {
  constructor(
    message: string,
    /** Nobody answered in time, as opposed to a dialog the bot couldn't drive. */
    readonly unanswered: boolean,
    /** The dialog's message in the chat already says what happened and what to do. */
    readonly told: boolean,
    /** It was up before the prompt went in, so the prompt never reached Claude (undelivered.ts). */
    readonly undelivered = false,
  ) {
    super(message);
    this.name = 'DialogLeftOpen';
  }
}

/**
 * What the chat still has to be told when a turn ended on `error`, for the
 * one ending that is a pause and not a failure: `reply` is null when the
 * dialog's own message says it all. Null for every other error, which is
 * reported as an error.
 */
export function unansweredDialogNotice(error: unknown): { reply: string | null } | null {
  if (!(error instanceof DialogLeftOpen) || !error.unanswered) return null;
  return { reply: error.told ? null : `⏸️ ${error.message}` };
}
