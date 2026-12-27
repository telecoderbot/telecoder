/**
 * Running a turn: a prompt goes to Claude, and what comes of it goes in the chat.
 *
 * A turn can start with a typed message, a voice note, an upload, a tap on a
 * suggestion or on ↩️ Send it again, or a schedule. What starts it makes a
 * `TurnSpec` of it, and from there on they all run here, the same way.
 *
 * A turn can outlast the bot. Claude goes on working while the bot restarts
 * (host/claude-host.ts), and the turn is in the inbox (inbox.ts) with a journal of
 * what it has done so far (claude/journal.ts). The next bot runs it again from the
 * top, and it comes by everything it did before without doing it a second time. So
 * code in here, and in what it calls, does what mustn't happen twice in a step.
 */

import type { Api, Context } from 'grammy';
import { closeLeftOpen } from '../claude/ask.js';
import { turnErrorReply } from '../claude/claude-auth.js';
import { unansweredDialogNotice } from '../claude/dialog-left-open.js';
import { scoped, type Journal } from '../claude/journal.js';
import { dropGuardQuestion, guardSpawn } from '../claude/memory-guard.js';
import { markTurnEnd } from '../claude/monitor-relay.js';
import { becomesTurn, cancelRequest, queueRequest, setAbortController } from '../claude/request-queue.js';
import { turnWithClaude, type SentTurn } from '../claude/sent-turn.js';
import { sessionManager } from '../claude/session-manager.js';
import { TurnCutOffError } from '../claude/turn-cut-off.js';
import { logTurn } from '../claude/turn-log.js';
import { isUndelivered } from '../claude/undelivered.js';
import { sendToAgent } from '../providers/provider-router.js';
import type { AgentResponse } from '../providers/types.js';
import { messageSender } from '../telegram/message-sender.js';
import { plain } from '../telegram/entities.js';
import { splitEntityMessage } from '../telegram/markdown.js';
import { replyOrHold, sendOrHold } from '../telegram/outbox.js';
import { taskListDisplay } from '../telegram/task-list.js';
import { turnCallbacks } from '../telegram/turn-callbacks.js';
import { formatDuration } from '../utils/agent-timer.js';
import { unlessClosing } from '../utils/closing.js';
import { sanitizeError } from '../utils/sanitize.js';
import { parseSessionKey, type SessionKey } from '../utils/session-key.js';
import { closeTurn, relayCatchUpIfMissed } from './handlers/message/turn-notify.js';
import { resendKeyboard, type ResendKeyboard } from './handlers/resend.js';
import { itemOf, journalOfTurn, keep, noteOn, settle, type InboxItem, type StoredTurn } from './inbox.js';

/** What a turn is made of, by whoever starts it. */
export type TurnSpec = Omit<StoredTurn, 'done'>;

/** Told once a turn from before a restart is back where it was. */
const backWatchers = new WeakMap<InboxItem, () => void>();
/** The chats that hear their turn was cut off, since the bot started. */
const cutOff = new Map<SessionKey, Promise<void>>();

/**
 * Run a turn, behind any other in its session, and say in the chat what went
 * wrong if it fails. Resolves once it's over, to the error if there was one. A
 * message that was stopped before it got this far doesn't become one.
 */
export async function startTurn(ctx: Context, sessionKey: SessionKey, spec: TurnSpec): Promise<Error | undefined> {
  if (!becomesTurn(ctx.update)) return undefined;
  const turn: StoredTurn = { ...spec, done: {} };
  // A schedule's turn comes of no update that was in the inbox.
  const waiting = itemOf(ctx.update);
  if (waiting) noteOn(waiting, { turn });
  const item = waiting ?? keep(sessionKey, ctx.update, { turn });
  try {
    return await carryOut(ctx, item, turn);
  } finally {
    // A message leaves the inbox with whoever put it in.
    if (!waiting) settle(item);
  }
}

/** Resolves once the turn `item` became is back where it was before the restart, or over. */
export function whenBack(item: InboxItem): Promise<void> {
  return new Promise((resolve) => { backWatchers.set(item, resolve); });
}

/**
 * Whether this chat has heard since the bot started that its turn was cut off,
 * with the prompt and the task list. It has by the time this resolves.
 */
export async function wasCutOff(sessionKey: SessionKey): Promise<boolean> {
  const told = cutOff.get(sessionKey);
  await told;
  return told !== undefined;
}

/**
 * End a turn from before a restart without going on with it. What it left in the
 * chat stops looking like a turn that runs, and if Claude had its prompt, the chat
 * hears that it was cut off: unless it isn't to `hear` anything from the bot any more.
 */
export async function giveUp(ctx: Context, item: InboxItem, turn: StoredTurn, hear = true): Promise<void> {
  const journal = journalOfTurn(item, turn);
  await closeQuestions(ctx, item.sessionKey, turn, journal);
  if (messageSender.hasAnswer(journal)) return;
  if (messageSender.hasLive(journal)) {
    await messageSender.startStreaming(ctx, turn.prompt, journal);
    await messageSender.cancelStreaming(ctx, new TurnCutOffError());
  }
  if (!hear || !turnWithClaude(journal)) return;
  const told = reportCutOff(ctx, item.sessionKey, turn);
  cutOff.set(item.sessionKey, told);
  await told;
}

/** Run the turn an item became, from where it was. */
export async function carryOut(ctx: Context, item: InboxItem, turn: StoredTurn): Promise<Error | undefined> {
  const { sessionKey } = item;
  const wasUnderWay = Object.keys(turn.done).length > 0;
  const journal = journalOfTurn(item, turn, () => backWatchers.get(item)?.());
  const logEnd = (ended: string): void => logEndOf(ctx, sessionKey, turn, journal, ended, wasUnderWay);
  try {
    logEnd(await queueRequest(sessionKey, async () => {
      // From here the message is the turn, and it no longer waits for one.
      noteOn(item, { started: true });
      const ended = await runTurn(ctx, sessionKey, turn, journal);
      await closeQuestions(ctx, sessionKey, turn, journal);
      return ended;
    }));
    return undefined;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    // How a turn that was still waiting ends on /cancel, which has said so itself. Also
    // when this bot is on its way out: the next one isn't to go on with it.
    if (error.message === 'Queue cleared') {
      logEnd('cancelled while it waited');
      return undefined;
    }
    // That one goes on with any other, which beats an error that came of this one going away.
    await unlessClosing();
    logEnd(`failed (${error.name})`);
    await closeQuestions(ctx, sessionKey, turn, journal);
    const told = journal.step('failure', () => reportFailure(ctx, sessionKey, turn, error));
    // At once, since whoever waits for the turn to be back asks right after.
    if (error instanceof TurnCutOffError) cutOff.set(sessionKey, told);
    await told;
    return error;
  } finally {
    backWatchers.get(item)?.();
  }
}

/** Say in the log how a turn ended. `wasUnderWay` is whether it was when the bot started. */
function logEndOf(
  ctx: Context, sessionKey: SessionKey, { label }: TurnSpec, journal: Journal, ended: string, wasUnderWay: boolean,
): void {
  const { message_id: messageId, date: sentAt } = ctx.message ?? {};
  const startedAt = journal.get<number>('started');
  logTurn({
    sessionKey,
    turn: `${label.toLowerCase()} ${messageId || 'turn'}`,
    ended,
    tookMs: startedAt && Date.now() - startedAt,
    notes: [
      ...(messageId && sentAt && startedAt ? [`began ${formatDuration(Math.max(0, startedAt - sentAt * 1000))} after it was sent`] : []),
      ...(wasUnderWay ? ['went on over a restart'] : []),
    ],
    claudeSessionId: journal.get<SentTurn>('turn')?.claudeSessionId,
  });
}

/** Resolves to how it ended, in a word or a few for the log. */
async function runTurn(ctx: Context, sessionKey: SessionKey, turn: StoredTurn, journal: Journal): Promise<string> {
  const { prompt, scheduled = false } = turn;
  // Before anything that takes time, so /cancel can always reach the turn.
  const abortController = new AbortController();
  const { signal } = abortController;
  setAbortController(sessionKey, abortController);
  if (journal.get('cancelled')) await cancelRequest(sessionKey);
  else signal.addEventListener('abort', () => journal.set('cancelled', true));

  if (!scheduled && !await passesGuard(ctx, sessionKey, turn, journal, signal)) {
    return signal.aborted ? 'stopped' : 'dropped for lack of memory';
  }
  // Stopped before the chat or Claude had anything of it.
  if (signal.aborted && !messageSender.hasLive(journal) && !turnWithClaude(journal)) return 'stopped';
  const startedAt = await journal.step('started', () => Date.now());

  // The prompt is shown again at the bottom of the action log, which pushes the
  // message it came in off screen.
  await messageSender.startStreaming(ctx, prompt, journal);

  try {
    let response = journal.get<AgentResponse>('response');
    if (!response) {
      response = await sendToAgent(sessionKey, prompt, {
        ...turnCallbacks(ctx, sessionKey),
        abortController,
        journal,
        telegramCtx: ctx,
      });
      journal.set('response', response);
    }
    const reply = response;
    await messageSender.finishStreaming(ctx, reply.text, {
      nextPromptSuggestion: scheduled ? undefined : reply.nextPromptSuggestion,
      stopped: signal.aborted,
    });
    await journal.step('caught-up', () => relayCatchUpIfMissed(ctx, sessionKey, reply));
    // Editing the live message notifies nobody, so a turn that took long says it's done.
    await journal.step('pinged', () => messageSender.sendCompletionNotification(ctx, Date.now() - startedAt, journal));
    // The short form for a schedule: it can fire every minute, and the whole
    // block under each fire would outweigh the result it closes.
    await journal.step('closed', () => closeTurn(ctx, sessionKey, reply, prompt, { brief: scheduled }));
  } catch (error) {
    await unlessClosing();
    // Or the spinner would go on for ever.
    await messageSender.cancelStreaming(ctx, error as Error);
    throw error;
  } finally {
    // What claude says from here on is no part of this turn, and is posted as it comes.
    markTurnEnd(sessionKey);
  }
  return signal.aborted ? 'stopped' : 'done';
}

/**
 * Close what the turn asked in the chat and nobody waits for any more. A turn
 * closes its questions itself, so there is only one when the bot restarted while
 * it was open, and the turn then had nothing to go on with.
 */
async function closeQuestions(ctx: Context, sessionKey: SessionKey, { done }: StoredTurn, journal: Journal): Promise<void> {
  if (done['guard/open'] && !done.guard) await dropGuardQuestion(ctx, sessionKey, scoped(journal, 'guard'));
  const asked = Object.keys(done).flatMap((name) => /^(.+)\/question$/.exec(name)?.[1] ?? []);
  await Promise.all(asked.map((part) => closeLeftOpen(ctx.api, scoped(journal, part))));
}

/** Offers to send the turn's prompt again, to whoever sent it. */
function resendButton(ctx: Context, sessionKey: SessionKey, spec: TurnSpec, deleteNotice = false): ResendKeyboard {
  const { prompt, imagePaths } = spec;
  return resendKeyboard(sessionKey, { prompt, ...(imagePaths?.length ? { imagePaths } : {}) }, ctx.from?.id, { deleteNotice });
}

/**
 * Whether the turn may go ahead. A message that would start a new claude on a
 * machine short of memory is held until the chat says so (memory-guard.ts); one
 * to a running claude passes straight through. One the guard drops gets a button
 * that sends it again, so nobody has to retype it. One that is stopped while it is
 * held just goes.
 */
async function passesGuard(ctx: Context, sessionKey: SessionKey, spec: TurnSpec, journal: Journal, signal: AbortSignal): Promise<boolean> {
  const guard = await journal.wait('guard', () => guardSpawn(ctx, sessionKey, scoped(journal, 'guard'), signal));
  if (guard.proceed) return true;
  if (signal.aborted) return false;
  await journal.step('dropped', async () => {
    await ctx.reply(guard.message, { reply_markup: resendButton(ctx, sessionKey, spec, true) });
  });
  return false;
}

/**
 * Say in the chat that the turn failed. When the prompt never reached Claude
 * (claude/undelivered.ts), the reply offers to send it again. A schedule sends
 * its own again the next time.
 */
async function reportFailure(ctx: Context, sessionKey: SessionKey, spec: TurnSpec, error: Error): Promise<void> {
  if (error instanceof TurnCutOffError) return reportCutOff(ctx, sessionKey, spec);
  const offer = isUndelivered(error) && !spec.scheduled
    ? { reply_markup: resendButton(ctx, sessionKey, spec) }
    : undefined;
  // A dialog nobody answered is a pause, and the dialog's own message says
  // so. An `❌ Error` beside it read as if something had broken.
  const unanswered = unansweredDialogNotice(error);
  if (unanswered) {
    console.warn(`[${spec.label}] ${sessionKey}: stopped waiting on a dialog nobody answered`);
    if (unanswered.reply) await replyOrHold(ctx, unanswered.reply, offer);
    return;
  }
  console.error(`[${spec.label}] Turn failed:`, error);
  // An auth failure gets a reply saying how to sign in rather than the
  // CLI's own "Please run /login", which nobody can do from a phone.
  await replyOrHold(ctx, turnErrorReply(error), offer);
}

function reportCutOff(ctx: Context, sessionKey: SessionKey, { prompt, label }: TurnSpec): Promise<void> {
  console.warn(`[${label}] ${sessionKey}: the turn from before the restart was cut off`);
  return tellCutOff(ctx.api, sessionKey, prompt);
}

/**
 * Tell a chat that a turn of its ended halfway, because the bot or its claude did.
 * The prompt comes along, since what was asked may be a long way up by now, and so
 * does the task list.
 */
export async function tellCutOff(api: Api, sessionKey: SessionKey, prompt: string): Promise<void> {
  const { chatId, threadId } = parseSessionKey(sessionKey);
  const inThread = threadId !== undefined ? { message_thread_id: threadId } : {};
  const say = (text: string) => sendOrHold(api, { chat_id: chatId, text, ...inThread }, () => api.sendMessage(chatId, text, inThread));
  try {
    await say('⚠️ I was interrupted while running a task. The last action may not have completed.');
    if (prompt) {
      await say('📝 Last prompt:');
      for (const part of splitEntityMessage(plain(prompt))) await say(part.text);
    }
  } catch (err) {
    console.error(`[Turns] ${sessionKey}: could not say that its turn was cut off:`, sanitizeError(err));
  }
  await taskListDisplay.showRestored(api, sessionKey, sessionManager.getSession(sessionKey)?.claudeSessionId);
}
