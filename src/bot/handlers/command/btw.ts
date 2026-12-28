/**
 * /btw — Claude Code's own side question, from the chat.
 *
 * Typed into the chat's claude as at a terminal: it answers from the
 * conversation without tools and without interrupting a running turn, and
 * nothing of it goes into the conversation (btw-panel.ts).
 *
 * That makes it safe to ask twice. So one that a restart of the bot cuts off is
 * run again (bot.ts), and asks again when it had no answer yet.
 */

import { inFeed } from '../../../telegram/chat-feed.js';
import { Context } from 'grammy';
import { sessionManager } from '../../../claude/session-manager.js';
import { scoped, type Journal } from '../../../claude/journal.js';
import { guardSpawn } from '../../../claude/memory-guard.js';
import { ptyStartOptions } from '../../../claude/prewarm.js';
import type { BtwResult } from '../../../claude/pty-provider.js';
import { getPtyProvider } from '../../../providers/claude-provider.js';
import type { AgentOptions } from '../../../providers/types.js';
import { messageSender } from '../../../telegram/message-sender.js';
import { sanitizeError } from '../../../utils/sanitize.js';
import { getSessionKeyFromCtx } from '../../../utils/session-key.js';
import { itemOf, journalOfUpdate, noteOn } from '../../inbox.js';

// ── /btw ─────────────────────────────────────────────────────────

export async function handleBtw(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  if (!keyInfo) return;
  const { sessionKey } = keyInfo;

  const text = ctx.message?.text || '';
  const question = text.replace(/^\/btw(?:@\w+)?\s*/i, '').trim();

  if (!question) {
    await ctx.reply('Usage: /btw <your question>\n\nAsk a side question without interrupting the current task.');
    return;
  }

  await askBtw(ctx, sessionKey, question);
}

/** What came of a side question: what the chat gets, and how its notice ends, if one went out. */
type Outcome = { receipt?: string } & ({ answer: string } | { problem: string });

/** Answer `question` alongside the running turn, without it reaching the main conversation. */
async function askBtw(ctx: Context, sessionKey: string, question: string): Promise<void> {
  if (!sessionManager.getSession(sessionKey)?.claudeSessionId) {
    await ctx.reply(
      'No conversation to ask about yet. Send a message first, then /btw can answer alongside it.'
    );
    return;
  }

  const journal = journalOfUpdate(ctx.update);
  const outcome = await journal.wait('outcome', () => ask(ctx, sessionKey, question, journal));
  await journal.step('told', async () => {
    const notice = journal.get<Notice>('notice');
    if (notice && outcome.receipt) {
      try {
        await ctx.api.editMessageText(ctx.chat!.id, notice.id, `${headline(question)} · ${outcome.receipt}`);
      } catch (err) {
        console.debug('[btw] receipt edit failed:', err instanceof Error ? err.message : err);
      }
    }
    if ('answer' in outcome) await inFeed(() => messageSender.sendMessage(ctx, formatSideAnswer(question, outcome.answer)));
    else await ctx.reply(outcome.problem);
  });
}

/** The message that says the question is being asked. */
interface Notice { id: number; at: number }

function headline(question: string): string {
  return `💬 /btw — ${btwLabel(question)}`;
}

async function ask(ctx: Context, sessionKey: string, question: string, journal: Journal): Promise<Outcome> {
  // With no claude running for the chat, /btw starts one on its conversation,
  // under the same memory check and on the same backend as a message would.
  const pty = getPtyProvider();
  let options: AgentOptions = { telegramCtx: ctx };
  if (!pty.hasLiveSession(sessionKey)) {
    const guard = await journal.wait('guard', () => guardSpawn(ctx, sessionKey, scoped(journal, 'guard')));
    if (!guard.proceed) return { problem: guard.message };
    const start = await ptyStartOptions(sessionKey);
    if (!start) {
      return { problem: "CCR isn't running, so there's no Claude Code to ask. /ccr switches this chat back to Claude." };
    }
    options = { ...start, telegramCtx: ctx };
  }

  // Labelled: this sits alongside the main turn's live status message, so it has
  // to be obvious which one belongs to the side question. It ends as a one-line
  // receipt.
  const notice = await journal.step('notice', async (): Promise<Notice> => {
    const { message_id } = await ctx.reply(`${headline(question)}\nasking on the side… (main task keeps running)`);
    noteOn(itemOf(ctx.update), { ackId: message_id });
    return { id: message_id, at: Date.now() };
  });

  let result: BtwResult;
  try {
    result = await pty.askBtw(sessionKey, question, options);
  } catch (error) {
    // Starting a claude for it can fail the way a message's start does.
    console.error('[btw] failed:', sanitizeError(error));
    return { receipt: 'failed', problem: `Failed to answer side question: ${error instanceof Error ? error.message : 'Unknown error'}` };
  }
  if (!result.ok) return { receipt: 'not asked', problem: btwFailure(result.reason) };
  const receipt = formatBtwElapsed(Date.now() - notice.at);
  if (!result.answer) return { receipt, problem: "Claude Code's /btw came back without an answer." };
  const cutShort = "\n\n_(The top of a longer answer: Claude Code's panel showed only this much.)_";
  return { receipt, answer: result.complete ? result.answer : `${result.answer}${cutShort}` };
}

/** Why a /btw went unanswered, for the chat. */
export function btwFailure(reason: Extract<BtwResult, { ok: false }>['reason']): string {
  switch (reason) {
    case 'dialog-open':
      return 'Claude Code is waiting on a dialog, so the side question wasn\'t asked. Answer the dialog, then ask again.';
    case 'busy':
      return 'Claude Code\'s input box isn\'t open right now, so the side question wasn\'t asked. Try again in a moment.';
    case 'not-opened':
      return 'Claude Code didn\'t open its /btw panel, so the side question wasn\'t asked. Try again.';
    case 'closed':
      return 'Claude Code\'s /btw panel closed before it answered.';
    case 'timeout':
      return 'No answer from /btw within 3 minutes, so it was closed.';
    case 'no-session':
      return 'This chat\'s Claude Code stopped before /btw answered.';
  }
}

/** Longest slice of the question echoed back in /btw labels. */
const BTW_LABEL_MAX = 80;

/**
 * One-line echo of the question, for labels that sit next to live turn output.
 * Formatting characters are dropped — the label is interpolated inside an
 * italic run, and a stray `_` or `*` would unbalance it and fail the parse.
 */
export function btwLabel(question: string): string {
  const flat = question.replace(/[_*`[\]]/g, '').replace(/\s+/g, ' ').trim();
  return flat.length > BTW_LABEL_MAX ? `${flat.slice(0, BTW_LABEL_MAX - 1)}…` : flat;
}

/**
 * A /btw answer lands in the middle of a running turn's output, so it has to
 * announce itself — otherwise it reads as something the main task said. The
 * echoed question also tells two concurrent side questions apart.
 */
export function formatSideAnswer(question: string, response: string): string {
  return `💬 **/btw** — _${btwLabel(question)}_\n\n${response}`;
}

function formatBtwElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
}
