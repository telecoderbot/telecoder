/**
 * What was asked before a restart: gone on with, or closed.
 *
 * A tool call of claude's that waits on the user comes in again after a restart,
 * and goes on waiting (claude/open-requests.ts). That has to be so before any
 * update comes in, or the answer the user gave meanwhile would find nobody.
 *
 * A call that doesn't come in again leaves a question in the chat that looks as
 * open as ever, with nobody behind its buttons. Those are closed here.
 */

import type { Api } from 'grammy';
import { messageOf, openQuestionSchema } from '../claude/ask.js';
import { closeWithdrawnQuestion } from '../claude/ask-user.js';
import type { JournalEntries } from '../claude/journal.js';
import { takeAbandoned, whenCaughtUp } from '../claude/open-requests.js';
import { claudesOutliveRestart } from '../claude/pty-backend.js';
import { closeLeftOpenSecret } from '../claude/secret-request.js';
import { sanitizeError } from '../utils/sanitize.js';

/** Once the claudes that kept running are taken over, and before the first update. */
export async function settleOpenQuestions(api: Api): Promise<void> {
  // Without the Claude host every claude ended with the bot, and its calls with it.
  if (claudesOutliveRestart()) await whenCaughtUp();
  for (const entries of takeAbandoned()) {
    close(api, entries).catch((err) => console.warn('[Questions] Could not close one from before the restart:', sanitizeError(err)));
  }
}

async function close(api: Api, entries: JournalEntries): Promise<void> {
  const parsed = openQuestionSchema.safeParse(entries.question?.v);
  const settled = entries.answer !== undefined && entries.answer.v !== 'hung-up';
  if (!parsed.success || settled) return;
  const question = parsed.data;
  console.log(`[Questions] ${question.sessionKey}: closing a question (${question.kind}) from before the restart, nobody waits for the answer`);
  if (question.kind === 'poll') await api.stopPoll(question.chatId, question.messageId);
  else if (question.kind === 'secret') await closeLeftOpenSecret(api, question);
  else await closeWithdrawnQuestion(api, messageOf(question), question.text, question.entities);
}
