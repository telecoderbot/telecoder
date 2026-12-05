import { describe, expect, it } from 'vitest';
import { DialogLeftOpen, unansweredDialogNotice } from '../../src/claude/dialog-left-open.js';

describe('unansweredDialogNotice', () => {
  it('has nothing more to say once the dialog itself says nobody answered', () => {
    // The dialog's message ends on the ⏱️ line. A reply beside it said the
    // same thing a second time, as an error.
    const error = new DialogLeftOpen('Nobody answered', true, true);
    expect(unansweredDialogNotice(error)).toEqual({ reply: null });
  });

  it('says it as a pause when the line could not be put on the dialog', () => {
    const error = new DialogLeftOpen("Nobody answered Claude Code's dialog, so I left it alone.", true, false);
    expect(unansweredDialogNotice(error)).toEqual({
      reply: "⏸️ Nobody answered Claude Code's dialog, so I left it alone.",
    });
  });

  it('leaves a dialog the bot could not drive to be reported as an error', () => {
    expect(unansweredDialogNotice(new DialogLeftOpen('I pressed "1. Yes", but…', false, false))).toBeNull();
  });

  it('leaves every other failure alone', () => {
    expect(unansweredDialogNotice(new Error('Nobody answered'))).toBeNull();
    expect(unansweredDialogNotice('Nobody answered')).toBeNull();
  });

  it('is still an Error with its message, for whatever logs or rethrows it', () => {
    const error = new DialogLeftOpen('left open', true, true);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('left open');
    expect(error.name).toBe('DialogLeftOpen');
  });
});
