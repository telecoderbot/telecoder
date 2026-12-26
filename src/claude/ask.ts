/**
 * Asking something in the chat, and waiting for the answer for as long as the
 * question stands, also when the bot restarts meanwhile.
 *
 * A question is a message with buttons, and whoever asked it is waiting for a
 * tap. The message outlives the bot; the waiting used to end with it, which left
 * buttons that did nothing. Now the asker keeps a journal (journal.ts) of what it
 * asked and what it was told. When it runs again after a restart, it finds the
 * question in the chat already, takes answers to it again under the id its
 * buttons carry, and gives it the time it had left.
 *
 * `ask` is one question with buttons. `waitForAnswer` is what it has in common
 * with a form (ask-user-form.ts).
 */

import type { Api, Context } from 'grammy';
import type { MessageEntity } from 'grammy/types';
import { z } from 'zod';
import {
  answerOrHangUp,
  closeAnsweredQuestion,
  closeCancelledQuestion,
  closeExpiredQuestion,
  closeWithdrawnQuestion,
  createPendingQuestion,
  questionTimeoutMs,
  resolvePendingQuestionWithText,
  withdrawPendingQuestion,
  type AskUserAnswer,
} from './ask-user.js';
import type { Journal } from './journal.js';
import { acceptTypedAnswers, acknowledgeTypedAnswer, shownTypedAnswer } from './typed-answer.js';
import type { WaitKind } from './waiting-on-user.js';

/** What a question always has left after a restart, so that an answer given while the bot was away still counts. */
const MIN_LEFT_MS = 30_000;

export const openQuestionSchema = z.object({
  /** What it takes to close it. */
  kind: z.enum(['buttons', 'poll', 'secret']),
  /** The id its buttons carry; for a poll, Telegram's id for it. */
  id: z.string(),
  sessionKey: z.string(),
  chatId: z.number(),
  messageId: z.number(),
  /** The message as it is in the chat. */
  text: z.string(),
  entities: z.custom<MessageEntity[]>(Array.isArray).optional(),
  askedAt: z.number(),
  /** How long it is waited on. */
  until: z.number(),
  /** What the secret is called, for one that asks for a secret. */
  name: z.string().optional(),
});

/** A question in the chat, as the journal of whoever asked it has it: its `question`. */
export type OpenQuestion = z.infer<typeof openQuestionSchema>;

/** The message a question went out as. */
export type PostedQuestion = Pick<OpenQuestion, 'chatId' | 'messageId' | 'text' | 'entities'>;

export function timeLeft(question: Pick<OpenQuestion, 'until'>): number {
  return Math.max(question.until - Date.now(), MIN_LEFT_MS);
}

/** Under what id, and since when, a question from before a restart was open. */
export interface Before {
  id: string;
  since: number;
}

export interface Asking<A> {
  sessionKey: string;
  /** QUESTION_TIMEOUT_MINUTES when unset. */
  timeoutMs?: number;
  /** Start taking answers. `answer` gives null once the time is up. */
  open(timeoutMs: number, before?: Before): { id: string; answer: Promise<A | null> };
  /** Stop taking them. */
  withdraw(id: string): void;
  /** Put it in the chat, with `id` on its buttons. */
  post(id: string): Promise<PostedQuestion>;
  /** A message sent while it's open. False when it isn't the answer after all. See TypedAnswerTaker. */
  takeText?(ctx: Context, text: string, question: OpenQuestion): boolean;
  /** It is in the chat now. */
  posted?(): Promise<void>;
  /** It got its answer, or nobody waits for one any more. */
  settled?(): Promise<void>;
  /** Aborts when whoever asked stops waiting, as claude does when its turn is stopped. */
  signal?: AbortSignal;
}

export interface Answered<A> {
  question: OpenQuestion;
  answer: A | null | 'hung-up';
  /** The answer came before the bot restarted, which may have been before the question could be closed. */
  earlier: boolean;
}

/** Ask, unless that was done before the bot restarted, and wait for the answer, unless it came before that. */
export async function waitForAnswer<A>(journal: Journal, asking: Asking<A>): Promise<Answered<A>> {
  const asked = journal.get<OpenQuestion>('question');
  const given = journal.get<A | null | 'hung-up'>('answer');
  if (asked && given !== undefined) return { question: asked, answer: given, earlier: true };

  const askedAt = Date.now();
  const timeoutMs = asked ? timeLeft(asked) : asking.timeoutMs ?? questionTimeoutMs();
  const { id, answer } = asking.open(timeoutMs, asked && { id: asked.id, since: asked.askedAt });
  try {
    const question = await journal.step<OpenQuestion>('question', async () => ({
      kind: 'buttons',
      id,
      sessionKey: asking.sessionKey,
      ...(await asking.post(id)),
      askedAt,
      until: askedAt + timeoutMs,
    }));
    if (!asked) await asking.posted?.();

    const { takeText } = asking;
    const stopTakingText = takeText && acceptTypedAnswers({
      sessionKey: asking.sessionKey,
      chatId: question.chatId,
      messageId: question.messageId,
      take: (ctx, text) => takeText(ctx, text, question),
    });
    const got = await journal.wait('answer', () => answerOrHangUp(answer, asking.signal));
    stopTakingText?.();
    await asking.settled?.();
    // What it says may have changed since it was asked, as a form's does.
    return { question: journal.get<OpenQuestion>('question') ?? question, answer: got, earlier: false };
  } finally {
    asking.withdraw(id);
  }
}

export interface Question extends Pick<Asking<AskUserAnswer>, 'sessionKey' | 'timeoutMs' | 'post' | 'posted' | 'settled' | 'signal'> {
  /** What its buttons say, in their order. */
  labels: string[];
  /** Who may answer it. Everyone the bot lets in when unset. */
  responderIds?: number[];
  /** It has a Cancel button (see AskUserAnswer.cancelled). */
  cancellable?: boolean;
  waitKind?: WaitKind;
  /** It can be answered with a message too (typed-answer.ts). */
  takesText?: boolean;
  /** What it says once nobody answered in time. */
  expiredNote: string;
}

type ClosingApi = Pick<Api, 'editMessageText' | 'editMessageReplyMarkup'>;

/** Ask one question with buttons, and close it when that's over. `null` when nobody answered in time. */
export async function ask(api: ClosingApi, journal: Journal, q: Question): Promise<AskUserAnswer | null | 'hung-up'> {
  return (await askAndClose(api, journal, q)).answer;
}

export interface Closed extends Answered<AskUserAnswer> {
  /** False when nobody answered in time and the message couldn't be made to say so. */
  told: boolean;
}

/** `ask`, for who needs to know more than the answer. */
export async function askAndClose(api: ClosingApi, journal: Journal, q: Question): Promise<Closed> {
  const answered = await waitForAnswer<AskUserAnswer>(journal, {
    ...q,
    open: (timeoutMs, before) => {
      const { id, promise } = createPendingQuestion(q.labels, timeoutMs, q.sessionKey, q.responderIds, {
        cancellable: q.cancellable,
        waitKind: q.waitKind,
        ...before,
      });
      return { id, answer: promise };
    },
    withdraw: withdrawPendingQuestion,
    takeText: q.takesText
      ? (ctx, text, { id }) => {
        if (resolvePendingQuestionWithText(id, text, ctx.from?.id) !== 'resolved') return false;
        void acknowledgeTypedAnswer(ctx);
        return true;
      }
      : undefined,
  });

  const { question, answer, earlier } = answered;
  const { text, entities } = question;
  const message = messageOf(question);
  let told = true;
  if (answer === 'hung-up') await closeWithdrawnQuestion(api, message, text, entities);
  else if (answer === null) told = await closeExpiredQuestion(api, message, text, q.expiredNote, entities);
  else if (answer.cancelled) await closeCancelledQuestion(api, message, text, entities);
  else if (answer.typed) await closeAnsweredQuestion(api, message, text, shownTypedAnswer(answer.label), entities);
  // A tap closes the question itself (bot.ts), if the bot lived to do it.
  else if (earlier) await closeAnsweredQuestion(api, message, text, answer.label, entities);
  return { ...answered, told };
}

/** Close the question in `journal` when it is still open in the chat, but nobody will wait for its answer any more. */
export async function closeLeftOpen(api: ClosingApi, journal: Journal): Promise<void> {
  const { data: question } = openQuestionSchema.safeParse(journal.get('question'));
  const answer = journal.get('answer');
  if (question?.kind !== 'buttons' || (answer !== undefined && answer !== 'hung-up')) return;
  await closeWithdrawnQuestion(api, messageOf(question), question.text, question.entities);
}

/** A question's message, the way the calls that close one take it. */
export function messageOf({ chatId, messageId }: Pick<OpenQuestion, 'chatId' | 'messageId'>): { chat: { id: number }; message_id: number } {
  return { chat: { id: chatId }, message_id: messageId };
}
