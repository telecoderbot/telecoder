/**
 * Suggestion-tap callback handler.
 *
 * When a user taps a "💡 …" inline button — under an assistant response, or on
 * a suggestion card of its own — we look up the stored suggestion text
 * (callback_data only carries a short id) and dispatch it through the same
 * path as a user-typed message:
 *   - show what was effectively sent, so the conversation log reads like a
 *     real exchange: an echo line under a button, or the card rewritten in
 *     place when it is already spelling the prompt out
 *   - remove the buttons so the same suggestion can't be replayed accidentally
 *   - push the prompt through the normal request queue and streaming path
 *
 * The tap is in the inbox until its turn is over, as a typed message is. One that
 * a restart cuts off in here is handled again, from where it was.
 */

import type { Context, MiddlewareFn } from 'grammy';
import { claimSuggestion, dropSuggestion, getSuggestion, type Suggestion } from '../../claude/pending-suggestions.js';
import { getSessionKeyFromCtx } from '../../utils/session-key.js';
import { sessionManager } from '../../claude/session-manager.js';
import { EntityText } from '../../telegram/entities.js';
import { editCallbackMessage, replyFormatted } from '../../telegram/send.js';
import { buildSuggestionCardText } from '../../telegram/prompt-suggestion.js';
import { journalOfUpdate } from '../inbox.js';
import { isSecondPass } from '../middleware/second-pass.js';
import { startTurn } from '../turns.js';
import { fireAutoTopic } from './message/shared.js';

const idIn = (ctx: Context): string => ctx.callbackQuery?.data?.slice('sgt:'.length) ?? '';

/**
 * Registered ahead of the line, so that a tap in time counts however long it has to
 * wait there, and one that is too late is told so at once instead of waiting.
 */
export const admitSuggestionTap: MiddlewareFn<Context> = async (ctx, next) => {
  // One that waited out a restart was let in before that.
  if (isSecondPass(ctx.update) || claimSuggestion(idIn(ctx))) return next();
  await turnDown(ctx);
};

async function turnDown(ctx: Context): Promise<void> {
  await ctx.answerCallbackQuery({ text: 'Suggestion expired or already used' });
  try { await ctx.editMessageReplyMarkup({ reply_markup: undefined }); } catch { /* ignore */ }
}

export async function handleSuggestionTapCallback(ctx: Context): Promise<void> {
  const id = idIn(ctx);
  const keyInfo = getSessionKeyFromCtx(ctx);
  if (!keyInfo) {
    await ctx.answerCallbackQuery({ text: 'Session not found' });
    return;
  }
  const { sessionKey } = keyInfo;

  const journal = journalOfUpdate(ctx.update);
  const entry = await journal.step('suggestion', () => getSuggestion(id));
  dropSuggestion(id);
  // Another tap on it got here first.
  if (!entry) return turnDown(ctx);

  // A button tap can sometimes outlive the session it came from (bot
  // restarted between the response posting and the tap). Bail with a clear
  // message rather than dispatching a prompt against no session.
  const session = sessionManager.getSession(sessionKey);
  if (!session) {
    await ctx.answerCallbackQuery({ text: 'No active session' });
    return;
  }

  await ctx.answerCallbackQuery({ text: 'Sending…' });
  await journal.step('shown', () => showSent(ctx, entry));

  fireAutoTopic(ctx, sessionKey, entry.text);
  await startTurn(ctx, sessionKey, { prompt: entry.text, label: 'Suggestion' });
}

/** Say in the chat what was sent, and take the button away. */
async function showSent(ctx: Context, entry: Suggestion): Promise<void> {
  if (entry.presentation === 'card') {
    // The card is the only place this prompt is written out, so it stays —
    // rewritten to say it was sent, which drops the keyboard in the same
    // edit. Echoing underneath would just repeat the line above it.
    try {
      await editCallbackMessage(ctx, buildSuggestionCardText(entry.text, { sent: true }));
    } catch (err) {
      console.debug('[Suggestion] card edit failed:', err instanceof Error ? err.message : err);
      // Fall back to at least taking the button away, so the card can't be
      // tapped again into an "expired" answer.
      try { await ctx.editMessageReplyMarkup({ reply_markup: undefined }); } catch { /* ignore */ }
    }
  } else {
    try { await ctx.editMessageReplyMarkup({ reply_markup: undefined }); } catch { /* ignore */ }

    // Echo what we're sending so the chat scroll reads like a real conversation.
    try {
      await replyFormatted(ctx, new EntityText().add('💡 ').italic(entry.text).build());
    } catch (err) {
      console.debug('[Suggestion] echo failed:', err instanceof Error ? err.message : err);
    }
  }
}
