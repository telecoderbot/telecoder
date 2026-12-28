/**
 * Messages waiting their turn, and taking one back.
 *
 * A message sent while the bot is busy doesn't reach Claude until the bot is
 * free, so until then it can still be recalled. Deleting it in Telegram can't
 * do that: the Bot API has no event for a delete outside business accounts, and
 * in a bot chat a delete only ever removes the sender's copy, so the bot's stays
 * as it was. The only signal that can reach us is one we offer, hence a button.
 *
 * The wait has to be announced from out here because the handlers can't see it.
 * Every handler awaits its whole turn and sequentialize holds the next update
 * until that returns, so by the time a handler runs there is no turn left to
 * report. A message behind a turn used to wait in silence, which looks exactly
 * like a bot that has gone idle. /cancel couldn't reach it either: the message
 * wasn't in the request queue, so stopping the turn released it.
 *
 * Hence a middleware either side of sequentialize:
 *
 *  - `trackQueuedMessage`, ahead of it, notes the message the moment it arrives
 *    and schedules the ack. It must not await anything on the way to `next`:
 *    updates reach sequentialize in the order they leave here, so waiting on the
 *    ack would let a later message overtake an earlier one.
 *  - `holdQueuedMessage`, behind it, is where the wait ends. It drops a message
 *    that was taken back and otherwise takes the ack down and lets it through.
 *
 * It also holds a message bound for Claude while Claude is busy with something
 * sequentialize knows nothing about: a /loop run, or a turn Claude started
 * itself when a background task reported back. Holding here rather than in the
 * pty provider's readiness wait means taking the message back leaves that turn
 * alone, no "thinking" bubble goes up for a prompt that hasn't been delivered,
 * and the relay still gets to post that turn's reply. The provider's wait stays
 * as the backstop for a turn that starts in the moment after this lets go.
 *
 * Bot commands get the ack and the button while sequentialize holds them, and
 * nothing more. They don't need Claude, so they don't wait for it. A tap on a button
 * that sends Claude something waits as the prompt it stands for.
 *
 * Whether a message is still worth sending can depend on the answer it's waiting
 * behind, so one bound for Claude can also be set aside, to decide on once that
 * answer has been read. "Parked" in here, because "hold" already means the wait
 * above. It leaves the line the way a taken-back message does, since waiting in
 * there for a decision would hold up everything behind it, and it's kept on disk,
 * since the decision can outlast any number of restarts. The question goes up once
 * nothing is running or waiting in the session. Send feeds the update back through
 * the whole middleware chain as if it had just arrived, which is what gets a voice
 * note transcribed and puts the message back in line if a turn has started since.
 *
 * A message can also go in place of the turn. "Interrupt & send" stops the turn
 * the way /cancel does, minus this message, which goes to Claude once the turn
 * has stopped. `/steer <text>` does the same for a message typed knowing that:
 * the command comes off, and what's left takes its place in line and stops the
 * turn from there, so what is sent after it stays behind it. Either way Claude
 * still has the stopped prompt and whatever it did before the stop, so the new
 * message reads as a correction to it.
 *
 * `/later <text>` sets an idea aside without typing it at Claude first. It's the
 * only way in while nothing is running, when any message would start a turn, and
 * it saves racing the ack's button against the end of a turn. It goes into the
 * same store and through the same question, with the command taken off what goes
 * out. Sent while Claude is idle, it waits for the next turn to come and go before
 * asking, or the question would go up at once. `/later` alone lists what's set
 * aside in the chat.
 *
 * A message set aside can still go before the question, from its notice: "Interrupt
 * & send" while a turn runs, which it then goes in place of, and "Send now" while
 * nothing does, since then sending it is all there is to do. One set aside from a
 * place in line it still holds takes that place back, as if the button had been
 * tapped on its ack. Otherwise it goes through the chain again, as Send sends one.
 *
 * A question left unanswered while the conversation moves on would scroll out of
 * sight, so once another turn has run it's taken down and asked again below the
 * new reply, without a buzz the second time.
 *
 * A message doesn't have to wait for the turn at all. "Ask as /btw" answers it
 * on the side straight away, and "Ask in a branch" sends it to a new thread whose
 * conversation is this one as it stood before the running turn, so the two carry
 * on side by side. Either way it leaves the line, as a taken-back message does.
 * The first goes through the chain again as a /btw. What opens the thread lives
 * with the handlers, which hand it in through `setBranchOpener`, so this file
 * doesn't pull in the agent.
 *
 * A message can stand for two: /refocus is a compact and then its task. The second
 * goes in the place in line that the first held (`follow`), so ahead of whatever
 * was sent meanwhile.
 *
 * And a message doesn't always wait for the turn's end. In a terminal one
 * typed while Claude works reaches it when the tool it is running finishes,
 * and so does a plain text message here: it goes to Claude with the answer to
 * the turn's next PostToolUse hook (claude/mid-turn-messages.ts). It leaves the
 * line once Claude's log shows that it got there. Its ack then says so, for good,
 * since no reply of its own will follow. An answer can come too late, as when the bot
 * was restarting, and a turn that calls no further tool has none to give: then the
 * message is still in line when the turn ends, to go as the next prompt.
 * Until Claude has it, every button on the ack still does what it says.
 *
 * What's waiting here is in the inbox as well (bot/inbox.ts), which is on disk,
 * so a restart of the bot doesn't lose it. The next bot sends it through the
 * chain again before anything new comes in (`resendWaiting`): each message takes
 * its place in line, and its ack carries on being its ack. A message that waited
 * out more than a restart, or that every new bot crashes on, isn't sent
 * unasked: it's set aside, with a question saying so. Nor is one that was sent
 * while there was no bot, when that is long ago by now. One that had become a turn
 * takes its place at the front of the line, without passing through here
 * (startup/carry-on-turns.ts).
 */

import * as path from 'path';
import { sequentialize } from '@grammyjs/runner';
import type { Api, Bot, Context, MiddlewareFn } from 'grammy';
import type { Message, Update } from 'grammy/types';
import { z } from 'zod';
import { BOT_ID, config } from '../../config.js';
import { commandIn, isForClaude } from '../../claude/command-parser.js';
import { finish } from '../../claude/journal.js';
import { hasSelfStartedTurn, whenRepliesSent } from '../../claude/monitor-relay.js';
import {
  becomesTurn,
  cancelRequest,
  clearQueue,
  isProcessing,
  isTurnComing,
  onTheWayToTurn,
  stopOnTheWay,
} from '../../claude/request-queue.js';
import { cancelSecretRequest } from '../../claude/secret-request.js';
import { stopTypedAnswers } from '../../claude/typed-answer.js';
import { fitsNextStep, setMidTurnSource, stepState, type ToolStep } from '../../claude/mid-turn-messages.js';
import { turnWithClaude } from '../../claude/sent-turn.js';
import { getPtyProvider } from '../../providers/claude-provider.js';
import { hasGuestUsers, isAdmin } from '../../utils/admins.js';
import { unlessClosing } from '../../utils/closing.js';
import { ensureStateDir, getStateDir, readJsonFile, writeJsonFile } from '../../utils/json-store.js';
import { openKeyboard, recordBranchLink } from '../branch-links.js';
import {
  closeInbox,
  countTry,
  downForMs,
  itemOf,
  itemsIn,
  joinedLine,
  journalOfTurn,
  journalOfUpdate,
  keep,
  noteEdited,
  noteOn,
  onItsWay,
  putBack,
  settle,
  settleUnlessGathered,
  succeed,
  waitingItems,
  whenInLine,
  type InboxItem,
} from '../inbox.js';
import { sanitizeError } from '../../utils/sanitize.js';
import { forceReplyFlow } from '../../telegram/force-reply-tracker.js';
import { isRefusedForGood, takesNothingYet } from '../../telegram/outbox.js';
import { getSessionKeyFromCtx, parseSessionKey, type SessionKey } from '../../utils/session-key.js';
import { notInFeed, type FeedEntry } from '../../telegram/chat-feed.js';
import { albumParts, allIn, bundleParts, firstWords, leading, wasSplit } from './gathered.js';
import { stripBotMention } from './group-mention.middleware.js';
import { isSecondPass, markSecondPass } from './second-pass.js';

/**
 * How long a message must have been waiting before it says so. Long enough that
 * one arriving as a turn winds up, or behind a command that answers at once,
 * doesn't flash a notice that's gone a moment later; short enough to read as an
 * immediate answer.
 */
const ACK_DELAY_MS = 500;

/** How often a held message looks again at what it is waiting for. */
const HOLD_POLL_MS = 500;

/**
 * How long a message waits on a turn Claude started itself before it moves on
 * to the pty provider's readiness wait, which reports a turn that never ends
 * instead of sitting on it. Matches that wait's own patience. A turn TeleCoder
 * started has no ceiling here, because CLAUDE_PTY_HARD_TIMEOUT_MS already caps
 * it.
 */
const OWN_TURN_CEILING_MS = 30 * 60_000;

/** How often a message set aside looks again at whether it can be asked about. */
const REMIND_POLL_MS = 1_000;

/**
 * How long the bot can have been gone for what was waiting to go out by itself
 * when it's back, or a message have been on its way here. A restart takes seconds,
 * and a crash is retried within minutes. After that whoever sent it may have moved
 * on, or done it some other way.
 */
const LEFT_OVER_AFTER_MS = 60 * 60_000;
/** How many bots may crash with a message on hand before the next one asks about it. */
const MAX_TRIES = 3;
/** How long the next message waits for one from before a restart to join the line ahead of it. */
const JOIN_WAIT_MS = 5_000;

/** The buttons that send Claude something: a 💡 suggestion, and ↩️ Send it again. A tap waits in line as the prompt it stands for. */
const PROMPT_TAP = /^(?:sgt|rsd):/;

const CALLBACK_PREFIX = 'queued:';
/** A bare message id is Take back. */
const CALLBACK_PATTERN = /^queued:(?:(park|send|drop|btw|branch|steer):)?(\d+)$/;

const BEHIND_TURN = '⏳ Queued behind the running turn.';
const BEHIND_OWN_TURN = '⏳ Queued behind a turn Claude started itself.';
/** Added to the ack of a message Claude can be handed before the turn ends. See takeForNextStep. */
const NEXT_STEP_NOTE = ' Claude reads it at its next step, if the turn has one.';
const PASSED_ON = '📨 Passed to Claude, in the turn that was running.';
const ALREADY_PASSED_ON = 'Claude already has it.';
const STEERING = '⚡ Stopping the turn, then sending this.';
const TAKEN_BACK = '🗑 Taken back before it reached Claude.';
const CANCELLED = '🛑 Cancelled before it reached Claude.';
const CANCELLED_JUST_THEN = '🛑 Cancelled just as it went to Claude, which may have read it.';
const NO_LONGER_WAITING = '⌛ No longer waiting. If Claude never answered it, send it again.';
const PARKED = "🔔 Set aside. I'll ask when Claude is done.";
const PARKED_AFTER_NEXT_TURN = "🔔 Set aside. I'll ask after Claude's next turn.";
const REMINDER = '🔔 You set this aside. Still want to send it?\n✏️ Edit your message above to change what goes out.';
const LEFT_OVER = '🔔 I was gone for a while, and this was waiting for Claude. Still want to send it?\n'
  + '✏️ Edit your message above to change what goes out.';
const CRASHED_ON = "🔔 This was waiting for Claude, and I've crashed a few times since. Still want to send it?\n"
  + '✏️ Edit your message above to change what goes out.';
const NOTHING_SET_ASIDE = 'Nothing is set aside in this chat.\n\n'
  + "/later <text> keeps an idea for after Claude's turn, without it reaching Claude now. "
  + 'Or tap 🔔 Ask me after on a message waiting behind a turn.';
const LIST_HEADING = '🔔 Set aside in this chat:';
const LIST_FOOTER = 'Each gets a question below the reply, with Send and Drop. Edit a message to change what goes out.';
/** The command and the whitespace after it, on a message that starts with it. */
const LATER_COMMAND = /^\/later(?:@\w+)?(?:\s+|$)/i;
const STEER_COMMAND = /^\/steer(?:@\w+)?(?:\s+|$)/i;
/** The commands that are gone from the message behind them by the time it waits. */
const STRIPPED_COMMAND = /^\/(?:later|steer|collect)(?:@\w+)?(?:\s+|$)/i;
const STEER_USAGE = '⚡ /steer <text> stops the running turn and sends <text> in its place. '
  + 'Claude keeps what it had done, so <text> can be a correction to it.';
const SENT = '📤 Sent.';
const SENT_IN_PLACE = '⚡ Sent in place of the turn.';
const DROPPED = '🗑 Dropped before it reached Claude.';
const NOT_YOURS = 'Only the person who sent this, or an admin, can do that.';
const ASKED_AS_BTW = '💬 Asked as /btw instead. The answer is below.';
const ASKED_IN_BRANCH = '🌱 Asked in a branch instead:';

/** An update carrying a message, the only kind this file holds on to. */
type MessageUpdate = Update & { message: NonNullable<Update['message']> };

/** A message in line, or a tap that stands for one (PROMPT_TAP). */
interface QueuedMessage {
  chatId: number;
  threadId: number | undefined;
  sessionKey: SessionKey;
  /** For a tap, that of the message with the button. */
  messageId: number;
  senderId: number | undefined;
  update: Update;
  /** Bound for Claude, so it also waits for whatever Claude is doing. */
  forClaude: boolean;
  takenBack: boolean;
  /** Set aside: it leaves the line the way a taken-back message does, but isn't gone. */
  parked: boolean;
  /** A message for Claude, so there's an answer to read first. */
  canPark: boolean;
  /** Plain text, which is all /btw takes. */
  canBtw: boolean;
  /** In a chat where a branch gets a thread of its own. */
  canBranch: boolean;
  /** A branch is being opened for it: it keeps its place until that works out. */
  diverting: boolean;
  /** Going in place of the turn, which is being stopped for it. */
  steering: boolean;
  /** The tool call it was handed to Claude with, during the turn it waits behind. That happens once. */
  handedOver: ToolStep | undefined;
  /** And it got there, so it has nothing left to wait for. */
  passedOn: boolean;
  /** Its place in the inbox, which outlives the bot. */
  item: InboxItem | undefined;
  /** Set until the ack is due, and cleared early if it never becomes due. */
  ackTimer: NodeJS.Timeout | null;
  /** The ack on its way, resolving to its message id. Undefined if it never landed. */
  ack: Promise<number | undefined> | null;
}

/** From arrival until the message is let through or dropped, keyed by entryKey, in the order of the line. */
const queued = new Map<string, QueuedMessage>();

/** What each update waits as, for when its turn has come. */
const entries = new WeakMap<Update, QueuedMessage>();

/** Updates that go in the place in line of the message before them, which still holds it. */
const inPlace = new WeakSet<Update>();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const hasMessage = (update: Update): update is MessageUpdate => update.message !== undefined;

const parkedMessageSchema = z.object({
  chatId: z.number(),
  threadId: z.number().optional(),
  sessionKey: z.string(),
  messageId: z.number(),
  senderId: z.number().optional(),
  /** Kept whole, because any handler may read any of it. */
  update: z.custom<MessageUpdate>((value) => isRecord(value) && isRecord(value.message)),
  /** The ack, now saying the message is set aside. Taken down when the question goes up. */
  noticeId: z.number().optional(),
  /** The question, once it's gone up. */
  reminderId: z.number().optional(),
  /** Set aside with /later: the command is taken off the text, on arrival and after an edit. */
  command: z.boolean().optional(),
  /** Set aside while nothing was running, so the next turn is what it waits for. */
  awaitsTurn: z.boolean().optional(),
  /** A turn has run since the question went up, so it's to be asked again below the new reply. */
  repost: z.boolean().optional(),
  /** What's to follow it once it's handled, as /spinoff's task follows its compact. See replayIntoThread. */
  then: z.custom<Partial<Message>>(isRecord).optional(),
  /** The bot was gone while it was on its way to Claude, and why the next one asks about it rather than sending it. */
  leftOver: z.enum(['gone-long', 'crashed']).optional(),
});

type ParkedMessage = z.infer<typeof parkedMessageSchema>;

/** From the tap until it's sent or dropped, keyed by entryKey. Mirrored on disk. */
const parked = new Map<string, ParkedMessage>();

/**
 * Messages from arrival until their handler returns, per session. isProcessing
 * can't stand in for this, because a message let through a moment ago, or a voice
 * note still being transcribed, isn't a turn yet.
 */
const inFlight = new Map<SessionKey, number>();

/** Replays a message on Send, and posts the questions. */
let botRef: Bot | undefined;

/**
 * For "Ask in a branch": opens a thread with the conversation as it stood before
 * the running turn, ready for the message, which is sent there once this resolves.
 */
export type BranchOpener = (ctx: Context, sessionKey: SessionKey, message: Message) =>
  Promise<{ threadId: number; threadKey: string; name: string; link?: string } | { error: string }>;

let openBranch: BranchOpener | undefined;

/** Called once at startup by whatever wires the handlers. */
export function setBranchOpener(open: BranchOpener | undefined): void {
  openBranch = open;
}
let reminderTimer: NodeJS.Timeout | null = null;
let reminding = false;
/** Messages whose chat refused the question for good. Tried again after a restart. */
const unreachable = new Set<string>();

function entryKey(chatId: number, messageId: number): string {
  return `${chatId}:${messageId}`;
}

/** The message an update waits in line as: itself, or for a tap that stands for a prompt, the one with the button. */
function waitsAs({ message, callbackQuery: tap }: Context): Pick<Message, 'chat' | 'message_id'> | undefined {
  return message ?? (tap?.data !== undefined && PROMPT_TAP.test(tap.data) ? tap.message : undefined);
}

/** Whether a tap is on a button whose prompt is in line already. */
function waitsAlready(ctx: Context): boolean {
  const message = ctx.callbackQuery && waitsAs(ctx);
  return message !== undefined && queued.get(entryKey(message.chat.id, message.message_id))?.takenBack === false;
}

/**
 * Whether a message would go to Claude, or null for one with nothing to take
 * back: a video gets told it isn't supported, a sticker gets nothing. A slash
 * command the bot doesn't handle is typed at Claude, so it counts as a message,
 * and so does one of the bot's that stands for a prompt, such as /refocus.
 */
function boundForClaude(msg: Message): boolean | null {
  // One that leads others goes there with them, whatever it is itself.
  if (bundleParts(msg) || albumParts(msg)) return true;
  if (msg.text !== undefined) {
    const command = commandIn(msg.text);
    return command === undefined || isForClaude(command);
  }
  return msg.voice || msg.photo || msg.document ? true : null;
}

function ackText(entry: QueuedMessage): string {
  if (entry.passedOn) return PASSED_ON;
  if (entry.steering) return STEERING;
  const behind = !isProcessing(entry.sessionKey) && getPtyProvider().isSessionGenerating(entry.sessionKey)
    ? BEHIND_OWN_TURN
    : BEHIND_TURN;
  return midTurnText(entry) !== null ? `${behind}${NEXT_STEP_NOTE}` : behind;
}

function takeBackButton(messageId: number) {
  return { text: '🗑 Take back', callback_data: `${CALLBACK_PREFIX}${messageId}` };
}

function ackKeyboard(entry: QueuedMessage) {
  if (entry.passedOn) return { inline_keyboard: [] };
  const first = [takeBackButton(entry.messageId)];
  // The turn is already being stopped for it, so there's nothing else to wait out.
  if (entry.steering) return { inline_keyboard: [first] };
  if (entry.canPark) {
    first.push({ text: '🔔 Ask me after', callback_data: `${CALLBACK_PREFIX}park:${entry.messageId}` });
  }
  // Four don't fit across a phone, so the ways around the wait get a row of their own.
  const second = [];
  if (entry.canBtw) {
    second.push({ text: '💬 Ask as /btw', callback_data: `${CALLBACK_PREFIX}btw:${entry.messageId}` });
  }
  if (entry.canBranch && openBranch) {
    second.push({ text: '🌱 Ask in a branch', callback_data: `${CALLBACK_PREFIX}branch:${entry.messageId}` });
  }
  // Last, as the one that stops something.
  const steer = [{ text: '⚡ Interrupt & send', callback_data: `${CALLBACK_PREFIX}steer:${entry.messageId}` }];
  return { inline_keyboard: second.length > 0 ? [first, second, steer] : [first, steer] };
}

async function postAck(api: Api, entry: QueuedMessage): Promise<number | undefined> {
  try {
    const { message_id } = await api.sendMessage(entry.chatId, ackText(entry), {
      // It's answering the message it hangs off, and the person who sent that
      // is looking at the chat, so a buzz would say nothing. Sent regardless of
      // whether that message still exists: deleting it doesn't recall it.
      reply_parameters: { message_id: entry.messageId, allow_sending_without_reply: true },
      reply_markup: ackKeyboard(entry),
      disable_notification: true,
      ...(entry.threadId !== undefined ? { message_thread_id: entry.threadId } : {}),
    });
    noteOn(entry.item, { ackId: message_id });
    return message_id;
  } catch (err) {
    console.warn('[Queued] Could not post the ack:', sanitizeError(err));
    return undefined;
  }
}

function stopAckTimer(entry: QueuedMessage): void {
  if (!entry.ackTimer) return;
  clearTimeout(entry.ackTimer);
  entry.ackTimer = null;
}

/** Note a message that has just arrived, `item` its place in the inbox. Null when it isn't one we track. */
function noteArrival(ctx: Context, item: InboxItem | undefined): QueuedMessage | null {
  const { api, message: msg } = ctx;
  const keyInfo = getSessionKeyFromCtx(ctx);
  const at = waitsAs(ctx);
  if (!at || !keyInfo) return null;

  const forClaude = msg ? boundForClaude(msg) : true;
  if (forClaude === null) return null;

  // One that was taken back stays until the line gets to it, and by then there can be
  // another for the same message: its button tapped again, or itself asked in a branch.
  const key = entryKey(keyInfo.chatId, at.message_id);
  if (queued.get(key)?.takenBack === false) return null;

  // A slash command typed at Claude means something to the conversation it's
  // in, so it neither goes on the side nor somewhere new.
  const typed = msg?.text ?? msg?.caption ?? '';
  const said = forClaude && msg !== undefined && !typed.trimStart().startsWith('/');
  const entry: QueuedMessage = {
    chatId: keyInfo.chatId,
    threadId: keyInfo.threadId,
    sessionKey: keyInfo.sessionKey,
    messageId: at.message_id,
    senderId: ctx.from?.id,
    update: ctx.update,
    forClaude,
    takenBack: false,
    parked: false,
    canPark: forClaude && msg !== undefined,
    canBtw: said && msg.text !== undefined && msg.text.trim() !== '' && !bundleParts(msg),
    canBranch: said && ctx.chat?.type === 'private' && ctx.me?.has_topics_enabled === true,
    diverting: item?.branching === true,
    steering: item?.steering === true,
    handedOver: item?.handedOver,
    passedOn: false,
    item,
    ackTimer: null,
    // From before a restart, and still over the message.
    ack: item?.ackId === undefined ? null : Promise.resolve(item.ackId),
  };
  if (!entry.ack) {
    entry.ackTimer = setTimeout(() => {
      entry.ackTimer = null;
      entry.ack = postAck(api, entry);
    }, ACK_DELAY_MS);
  }
  entries.set(ctx.update, entry);
  queued.delete(key);
  // One that goes in the place of the message before it goes ahead of what waits behind that.
  const behind = inPlace.has(ctx.update) ? [...queued] : [];
  queued.set(key, entry);
  for (const [at, one] of behind) {
    queued.delete(at);
    queued.set(at, one);
  }
  inFlight.set(entry.sessionKey, (inFlight.get(entry.sessionKey) ?? 0) + 1);
  if (entry.handedOver) void followHandOver(entry);
  if (entry.diverting) void askInBranch(ctx, entry);
  return entry;
}

function noteHandled(sessionKey: SessionKey): void {
  const remaining = (inFlight.get(sessionKey) ?? 0) - 1;
  if (remaining > 0) inFlight.set(sessionKey, remaining);
  else inFlight.delete(sessionKey);
}

/**
 * Edit the ack or take it down, once it's in the chat, if it ever got there. A bot
 * on its way out still gets to it, since the next one may know nothing of it.
 */
async function changeAck(entry: QueuedMessage, change: (ackId: number) => Promise<unknown>): Promise<void> {
  try {
    await finish(async () => {
      const ackId = await entry.ack;
      if (typeof ackId === 'number') await change(ackId);
    });
  } catch (err) {
    console.warn('[Queued] Could not update the ack:', sanitizeError(err));
  }
}

/** Take down the ack of something that went on, for the bot before this one, which didn't get to it. */
export async function takeDownAck(api: Api, item: InboxItem): Promise<void> {
  const { ackId, sessionKey } = item;
  if (ackId === undefined) return;
  noteOn(item, { ackId: undefined });
  try {
    await api.deleteMessage(parseSessionKey(sessionKey).chatId, ackId);
  } catch (err) {
    console.warn('[Queued] Could not take down the ack:', sanitizeError(err));
  }
}

/** The wait is over and the message is going through, so the ack has served. */
function release(api: Api, entry: QueuedMessage): void {
  const key = entryKey(entry.chatId, entry.messageId);
  if (queued.get(key) !== entry) return;
  queued.delete(key);
  stopAckTimer(entry);
  void changeAck(entry, async (ackId) => {
    await api.deleteMessage(entry.chatId, ackId);
    if (entry.item?.ackId === ackId) noteOn(entry.item, { ackId: undefined });
  });
}

/**
 * Mark a message so `holdQueuedMessage` drops it, and say so on its ack. It stays
 * registered until it gets there, so the update can still be told apart from one
 * that was never tracked.
 */
function takeBack(api: Api, entry: QueuedMessage, notice: string): void {
  entry.takenBack = true;
  settle(entry.item);
  stopAckTimer(entry);
  void changeAck(entry, (ackId) => api.editMessageText(entry.chatId, ackId, notice, { reply_markup: { inline_keyboard: [] } }));
}

/**
 * Drop every message waiting in a session. Call this before stopping the running
 * turn, because the end of that turn is what lets the next message through. One
 * set aside isn't going anywhere by itself, so it stays set aside.
 */
export function takeBackAllQueued(api: Api, sessionKey: SessionKey, kept?: QueuedMessage): number {
  let count = 0;
  for (const entry of queued.values()) {
    if (entry === kept || entry.sessionKey !== sessionKey || entry.takenBack || entry.parked) continue;
    // Claude has it already, and stopping the turn doesn't take it back.
    if (reachedClaude(entry)) continue;
    takeBack(api, entry, withClaude(entry) ? CANCELLED_JUST_THEN : CANCELLED);
    count++;
  }
  return count;
}

/**
 * What /cancel does to a session: drop what's waiting, withdraw a request for a
 * secret, stop taking messages as answers to a question, and stop the turn,
 * whoever started it, also one that a message is still being made into. `kept`
 * stays in line, to go once the turn has stopped. Whether anything was stopped,
 * and how many were dropped.
 */
export async function stopTurn(api: Api, sessionKey: SessionKey, kept?: QueuedMessage):
  Promise<{ stopped: boolean; dropped: number }> {
  // What was to follow a message isn't wanted either (see `follow`), except
  // behind the one that stays: its own follow-up goes with it.
  for (const item of itemsIn(sessionKey)) {
    if (!item.then || item === kept?.item) continue;
    noteOn(item, { then: undefined });
    console.log(`[Queued] Not following ${item.key}: the session was stopped`);
  }
  // First, because the turn ending is what would let them through.
  const takenBack = takeBackAllQueued(api, sessionKey, kept);
  // Before the turn, too: until the request is withdrawn, the next message
  // would still be taken for the secret it asked for.
  const secretCancelled = cancelSecretRequest(sessionKey);
  stopTypedAnswers(sessionKey);
  const coming = stopOnTheWay(sessionKey);
  // A turn claude started itself has no handle for cancelRequest to find.
  const running = await cancelRequest(sessionKey) || getPtyProvider().interruptOwnTurn(sessionKey);
  return { stopped: coming || running || secretCancelled, dropped: takenBack + clearQueue(sessionKey) };
}

function parkedFile(): string {
  return path.join(getStateDir(), `parked-messages-${BOT_ID}.json`);
}

function saveParked(): void {
  ensureStateDir(getStateDir(), 'Queued');
  writeJsonFile(parkedFile(), { messages: [...parked.values()] }, 'Queued');
}

/** Called once, before updates flow, so a tap on an old question finds its message. */
export function initParkedMessages(bot: Bot): void {
  botRef = bot;
  setMidTurnSource(takeForNextStep);
  const schema = z.object({ messages: z.array(parkedMessageSchema) });
  for (const message of readJsonFile(parkedFile(), schema, 'Queued')?.messages ?? []) {
    parked.set(entryKey(message.chatId, message.messageId), message);
  }
}

/** Forget what's in memory, leaving the file. Test seam, standing in for a restart. */
export function forgetParkedMessages(): void {
  parked.clear();
  unreachable.clear();
  if (reminderTimer) clearInterval(reminderTimer);
  reminderTimer = null;
  reminding = false;
}

/** Whether Claude is on a turn in the session, whoever started it, or is about to be. */
function turnRunning(sessionKey: SessionKey): boolean {
  return isProcessing(sessionKey)
    || isTurnComing(sessionKey)
    || getPtyProvider().isSessionGenerating(sessionKey)
    || hasSelfStartedTurn(sessionKey);
}

/**
 * What the session still has going on that deleting its thread would lose: a
 * turn, a message on its way or waiting for one, or one set aside with
 * /later. Undefined when there's none of that.
 */
export function pendingWork(sessionKey: SessionKey): 'working' | 'messages waiting' | 'message set aside' | undefined {
  if (inFlight.has(sessionKey) || turnRunning(sessionKey)) return 'working';
  for (const entry of queued.values()) {
    if (entry.sessionKey === sessionKey && !entry.takenBack && !entry.parked) return 'messages waiting';
  }
  for (const message of parked.values()) {
    if (message.sessionKey === sessionKey) return 'message set aside';
  }
  return undefined;
}

/**
 * Whether the session has nothing left that would change the answer the question
 * is about. Background tasks don't count: they can run for hours with the session
 * free, and if one reports back, a question already asked still stands.
 */
function sessionIsIdle(sessionKey: SessionKey): boolean {
  return !inFlight.has(sessionKey) && !turnRunning(sessionKey);
}

function questionFor(message: ParkedMessage): string {
  if (message.leftOver === 'crashed') return CRASHED_ON;
  return message.leftOver ? LEFT_OVER : REMINDER;
}

function reminderButtons({ messageId }: ParkedMessage): { text: string; callback_data: string }[] {
  return [
    { text: '📤 Send', callback_data: `${CALLBACK_PREFIX}send:${messageId}` },
    { text: '🗑 Drop', callback_data: `${CALLBACK_PREFIX}drop:${messageId}` },
  ];
}

/**
 * The session's questions about a message set aside that are in the chat now, for
 * the web app. In Telegram the question is a reply to the message, which is what
 * shows what it's about. Here the message is quoted below it.
 */
export function questionsAboutSetAside(sessionKey: SessionKey): FeedEntry[] {
  return [...parked.values()].flatMap((message) => {
    if (message.sessionKey !== sessionKey || message.reminderId === undefined) return [];
    const asks = `${questionFor(message).split('\n')[0]}\n`;
    const about = wordsOf(message);
    return [{
      id: message.reminderId,
      kind: 'question' as const,
      sessionKey,
      chatId: message.chatId,
      at: 0,
      messageId: message.reminderId,
      text: asks + about,
      entities: [{ type: 'blockquote' as const, offset: asks.length, length: about.length }],
      rows: [reminderButtons(message).map(({ text, callback_data: data }) => ({ text, data }))],
    }];
  });
}

/** Post the question, or post it again below a newer reply. */
async function postReminder(api: Api, key: string, message: ParkedMessage): Promise<void> {
  const again = message.reminderId !== undefined;
  try {
    // The web app shows it as a question of its own, from questionsAboutSetAside.
    const sent = await notInFeed(() => api.sendMessage(message.chatId, questionFor(message), {
      // Unlike the ack this does buzz: its whole job is to reach someone who has
      // looked away. Asked again it doesn't, since that only keeps it in view.
      // The message it hangs off is what shows what's being asked about, and
      // stays right if that message is edited.
      reply_parameters: { message_id: message.messageId, allow_sending_without_reply: true },
      reply_markup: { inline_keyboard: [reminderButtons(message)] },
      ...(again ? { disable_notification: true } : {}),
      ...(message.threadId !== undefined ? { message_thread_id: message.threadId } : {}),
    }));
    // The notice, or the question this one replaces, would only sit above the
    // reply saying what this now says below it.
    const superseded = again ? message.reminderId : message.noticeId;
    message.reminderId = sent.message_id;
    delete message.noticeId;
    delete message.repost;
    saveParked();
    if (superseded !== undefined) {
      void api.deleteMessage(message.chatId, superseded)
        .catch((err: unknown) => console.warn('[Queued] Could not take down what the question replaces:', sanitizeError(err)));
    }
  } catch (err) {
    console.warn(`[Queued] Could not ask about message ${message.messageId}:`, sanitizeError(err));
    // Telegram said no, so asking again every poll won't help. Anything else has
    // been through auto-retry already, and the next poll is one more try, once
    // Telegram takes messages again.
    if (isRefusedForGood(err)) unreachable.add(key);
  }
}

async function remindWhereIdle(): Promise<void> {
  if (reminding) return;
  reminding = true;
  try {
    const watched = [...parked].filter(([key]) => !unreachable.has(key));
    if (watched.length === 0 && reminderTimer) {
      clearInterval(reminderTimer);
      reminderTimer = null;
    }
    for (const [key, message] of watched) {
      if (!botRef) break;
      const running = turnRunning(message.sessionKey);
      // Set aside while nothing was running: the next turn is what it's waiting for.
      if (message.awaitsTurn) {
        if (running) {
          delete message.awaitsTurn;
          saveParked();
          void noticeTurnStarted(botRef.api, message);
        }
        continue;
      }
      // Asked already. A turn running now leaves the question above its reply,
      // so once that's over it's asked again below.
      if (message.reminderId !== undefined) {
        if (running && !message.repost) {
          message.repost = true;
          saveParked();
        }
        if (!message.repost) continue;
      }
      if (!sessionIsIdle(message.sessionKey)) continue;
      // Refused now, or still to come below an answer that was: ask later.
      if (takesNothingYet(message.chatId, message.threadId)) continue;
      // A turn Claude started itself is only over once its reply is in the chat,
      // and the question belongs below that.
      await whenRepliesSent(message.sessionKey);
      if (parked.get(key) === message) await postReminder(botRef.api, key, message);
    }
  } finally {
    reminding = false;
  }
}

/**
 * Start looking for the moment to ask, for as long as anything is set aside. It
 * polls because the turn ending is only one of the things it's waiting for, and
 * the poll only runs while something is set aside.
 */
export function armReminders(): void {
  if (reminderTimer) return;
  reminderTimer = setInterval(() => void remindWhereIdle(), REMIND_POLL_MS);
  reminderTimer.unref();
}

/**
 * Take the command off, leaving the idea as the message Claude will get. The
 * command entity would then point at nothing, and nothing downstream reads
 * entities, which is also what lets the mention gate rewrite text in place.
 */
function stripCommand(msg: Message, command: RegExp): void {
  if (typeof msg.text !== 'string') return;
  (msg as { text: string }).text = msg.text.replace(command, '');
  delete (msg as { entities?: unknown }).entities;
}

/**
 * The buttons on the notice of a message set aside. While a turn runs it can go in
 * place of that turn. With nothing running, sending it starts one, so it can just go.
 */
function setAsideKeyboard(messageId: number, turnRunning: boolean) {
  if (!turnRunning) {
    return {
      inline_keyboard: [[
        takeBackButton(messageId),
        { text: '📤 Send now', callback_data: `${CALLBACK_PREFIX}send:${messageId}` },
      ]],
    };
  }
  // On a row of its own, as on the ack, as the one that stops something.
  return {
    inline_keyboard: [
      [takeBackButton(messageId)],
      [{ text: '⚡ Interrupt & send', callback_data: `${CALLBACK_PREFIX}steer:${messageId}` }],
    ],
  };
}

/**
 * The turn a message set aside while nothing was running has started. Send now
 * would only put it behind that turn, so the notice offers to interrupt it instead.
 */
async function noticeTurnStarted(api: Api, message: ParkedMessage): Promise<void> {
  if (message.noticeId === undefined) return;
  try {
    await api.editMessageText(message.chatId, message.noticeId, PARKED, {
      reply_markup: setAsideKeyboard(message.messageId, true),
    });
  } catch (err) {
    console.warn('[Queued] Could not update the notice:', sanitizeError(err));
  }
}

async function postNotice(api: Api, message: ParkedMessage, text: string): Promise<number | undefined> {
  try {
    const sent = await api.sendMessage(message.chatId, text, {
      // Answering the person who just typed it, who is looking at the chat.
      reply_parameters: { message_id: message.messageId, allow_sending_without_reply: true },
      reply_markup: setAsideKeyboard(message.messageId, !message.awaitsTurn),
      disable_notification: true,
      ...(message.threadId !== undefined ? { message_thread_id: message.threadId } : {}),
    });
    return sent.message_id;
  } catch (err) {
    console.warn('[Queued] Could not post the notice:', sanitizeError(err));
    return undefined;
  }
}

function firstLine(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/** What the message says, or what it is when it has no words. */
function wordsOf({ update: { message } }: ParkedMessage): string {
  return firstWords(message)?.trim()
    ?? (message.voice ? '🎤 voice note' : message.photo ? '🖼 photo' : message.document ? '📎 file' : 'message');
}

/** One line of the list: what the message says, and what it's waiting for. */
function describeSetAside(message: ParkedMessage): string {
  const state = message.reminderId !== undefined ? 'asked, see below the reply'
    : message.awaitsTurn ? "after Claude's next turn"
      : 'when Claude is done';
  return `${firstLine(wordsOf(message))} · ${state}`;
}

async function listSetAside(ctx: Context, sessionKey: SessionKey): Promise<void> {
  const mine = [...parked.values()]
    .filter((message) => message.sessionKey === sessionKey)
    .sort((a, b) => a.messageId - b.messageId);
  if (mine.length === 0) {
    await ctx.reply(NOTHING_SET_ASIDE);
    return;
  }
  const lines = mine.map((message, i) => `${i + 1}. ${describeSetAside(message)}`);
  await ctx.reply([LIST_HEADING, ...lines, '', LIST_FOOTER].join('\n'));
}

/**
 * `/later <text>`: set an idea aside without it reaching Claude. Asked about once
 * Claude is done, or after the next turn if nothing is running, since asking at
 * once would be no help. On its own, lists what's set aside in the chat. Registered
 * ahead of sequentialize, or it would wait behind the very turn it's meant to
 * outlast.
 */
export async function handleLater(ctx: Context): Promise<void> {
  const msg = ctx.message;
  const keyInfo = getSessionKeyFromCtx(ctx);
  if (!msg || typeof msg.text !== 'string' || !keyInfo) return;
  if (!msg.text.replace(LATER_COMMAND, '').trim()) return listSetAside(ctx, keyInfo.sessionKey);

  const key = entryKey(keyInfo.chatId, msg.message_id);
  // Telegram delivering it twice.
  if (parked.has(key)) return;

  const update = ctx.update as MessageUpdate;
  stripCommand(update.message, LATER_COMMAND);
  const awaitsTurn = !turnRunning(keyInfo.sessionKey);
  const message: ParkedMessage = {
    chatId: keyInfo.chatId,
    threadId: keyInfo.threadId,
    sessionKey: keyInfo.sessionKey,
    messageId: msg.message_id,
    senderId: ctx.from?.id,
    update,
    command: true,
    ...(awaitsTurn ? { awaitsTurn: true } : {}),
  };
  parked.set(key, message);
  saveParked();
  armReminders();
  console.log(`[Queued] Set message ${msg.message_id} in ${keyInfo.sessionKey} aside with /later`);

  const noticeId = await postNotice(ctx.api, message, awaitsTurn ? PARKED_AFTER_NEXT_TURN : PARKED);
  if (noticeId === undefined) return;
  if (parked.get(key) === message && message.reminderId === undefined) {
    message.noticeId = noticeId;
    saveParked();
    // The turn it was waiting for started while the notice was on its way.
    if (awaitsTurn && !message.awaitsTurn) void noticeTurnStarted(ctx.api, message);
  } else {
    // Dealt with, or asked about, while the notice was on its way.
    void ctx.api.deleteMessage(keyInfo.chatId, noticeId)
      .catch((err: unknown) => console.warn('[Queued] Could not remove the notice:', sanitizeError(err)));
  }
}

/**
 * `/steer <text>`: stop the running turn and send `<text>` in its place. The rest
 * is up to the line: the text joins it as any message would, and the turn is
 * stopped from there (trackQueuedMessage). With nothing running it's just a
 * message: stopping nothing would still end background work a turn left going.
 */
export const handleSteer: MiddlewareFn<Context> = async (ctx, next) => {
  const msg = ctx.message;
  const keyInfo = getSessionKeyFromCtx(ctx);
  if (!msg || typeof msg.text !== 'string' || !keyInfo) return;
  if (!msg.text.replace(STEER_COMMAND, '').trim()) {
    await ctx.reply(STEER_USAGE);
    return;
  }
  stripCommand(msg, STEER_COMMAND);
  if (turnRunning(keyInfo.sessionKey)) noteOn(itemOf(ctx.update), { steering: true });
  await next();
};

/**
 * A message set aside, back in the inbox to go through the chain as if it had
 * just arrived, with what was to follow it. `steering` to stop the running turn
 * for it, once it has its place in line.
 */
function inboxItemFor({ sessionKey, update, then }: ParkedMessage, steering = false): InboxItem {
  return keep(sessionKey, update, { sentOn: true, ...(then ? { then } : {}), ...(steering ? { steering } : {}) });
}

/** For a caller that doesn't wait for the message to be handled. */
function sendAndLog(item: InboxItem): void {
  void sendItem(item).catch((err: unknown) => {
    console.error(`[Queued] Sending ${item.key} failed:`, sanitizeError(err));
  });
}

/**
 * What a waiting message would hand Claude mid-turn, or null for one that has
 * to wait for the turn's end.
 *
 * Plain text only. A voice note or a file has work ahead of it that the
 * handlers do, a slash command or a `!` line is something typed at Claude
 * Code and not said to Claude, and a reply to one of the bot's own prompts
 * is an answer to that prompt. Each of those goes when its turn comes, and so
 * does a text too long to get there whole.
 */
function midTurnText(entry: QueuedMessage): string | null {
  if (!entry.forClaude || entry.takenBack || entry.parked || entry.diverting || entry.steering || entry.handedOver) return null;
  const msg = entry.update.message;
  // A forward, or a message leading others, goes to the bundle handler, which labels it.
  if (!msg || msg.forward_origin || bundleParts(msg)) return null;
  const text = msg.text?.trim();
  if (!text || /^[/!]/.test(text)) return null;
  const replyTo = msg.reply_to_message;
  if (replyTo?.from?.is_bot && forceReplyFlow(entry.chatId, replyTo.message_id) !== undefined) return null;
  return fitsNextStep([text]) ? text : null;
}

/**
 * The messages at the front of a session's line that Claude can be handed now,
 * with the result of `step`, in the order they came. The line is not jumped: the
 * first message that has to wait for the turn's end keeps everything behind it
 * waiting too, a bot command included, since `/clear` then "now do X" means
 * something else with the order reversed. What doesn't fit with those ahead of it
 * goes with the next result.
 *
 * `startedBy` is whoever's turn is running. On a bot with guests the turn's
 * tool calls are judged as that person's (the permission gate, auto-approve),
 * so only they and the admins may add to it; anyone else's message waits.
 */
function takeForNextStep(sessionKey: string, startedBy: number | undefined, step: ToolStep): string[] {
  if (oneIsAhead(sessionKey)) return [];
  const going: { entry: QueuedMessage; text: string }[] = [];
  for (const entry of queued.values()) {
    if (entry.sessionKey !== sessionKey || entry.takenBack || entry.parked || reachedClaude(entry)) continue;
    const text = midTurnText(entry);
    if (text === null || !fitsNextStep([...going.map((one) => one.text), text])) break;
    if (hasGuestUsers() && entry.senderId !== startedBy && !isAdmin(entry.senderId)) break;
    going.push({ entry, text });
  }
  if (going.length === 0) return [];
  const state = stepState(step);
  // Claude went on without waiting for this answer. The next tool's will do.
  if (state !== undefined && state !== 'open') return [];
  for (const { entry } of going) {
    entry.handedOver = step;
    noteOn(entry.item, { handedOver: step });
    // A log that doesn't have the call isn't going to tell.
    if (state === undefined) void passOn(entry);
    else void followHandOver(entry);
  }
  return going.map(({ text }) => text);
}

/**
 * Whether a message that has left the line is still to get to Claude, which goes
 * ahead of those in line. It's being made into a turn, or that turn waits for one
 * that Claude or a schedule started.
 */
function oneIsAhead(sessionKey: SessionKey): boolean {
  return isTurnComing(sessionKey)
    || itemsIn(sessionKey).some((item) => item.turn && !item.turn.scheduled && !turnWithClaude(journalOfTurn(item, item.turn)));
}

/** Claude has the message, so there's nothing left to wait for. It leaves the inbox once its ack says so. */
async function passOn(entry: QueuedMessage): Promise<void> {
  entry.passedOn = true;
  await notePassedOn(entry);
  settle(entry.item);
}

/** Whether Claude got the message during the turn it waits behind. */
function reachedClaude(entry: QueuedMessage): boolean {
  if (!entry.passedOn && entry.handedOver && stepState(entry.handedOver) === 'carried') void passOn(entry);
  return entry.passedOn;
}

/** The same, or it may be getting there right now. Then there's nothing to take back any more. */
function withClaude(entry: QueuedMessage): boolean {
  return reachedClaude(entry) || (entry.handedOver !== undefined && stepState(entry.handedOver) !== 'missed');
}

/** From the moment a message is handed over until it's known what came of it, so that its ack can say so. */
async function followHandOver(entry: QueuedMessage): Promise<void> {
  const key = entryKey(entry.chatId, entry.messageId);
  while (queued.get(key) === entry && !entry.passedOn && withClaude(entry)) {
    await new Promise((resolve) => setTimeout(resolve, HOLD_POLL_MS));
  }
  if (queued.get(key) === entry && !entry.passedOn) {
    console.log(`[Queued] Claude went on before message ${entry.messageId} in ${entry.sessionKey} got there, so it waits for the turn to end`);
  }
}

/** Say on the ack that Claude has the message, posting the ack if it wasn't due yet. */
async function notePassedOn(entry: QueuedMessage): Promise<void> {
  const api = botRef?.api;
  if (!api) return;
  if (entry.ackTimer) {
    stopAckTimer(entry);
    entry.ack = postAck(api, entry);
    await entry.ack;
    return;
  }
  await changeAck(entry, (ackId) => api.editMessageText(entry.chatId, ackId, PASSED_ON, { reply_markup: { inline_keyboard: [] } }));
}

/** Until nothing stands between this message and Claude, or it left the line. */
async function waitForClaude(entry: QueuedMessage): Promise<void> {
  let ownTurnSince: number | null = null;
  while (!entry.takenBack && !entry.parked && !reachedClaude(entry)) {
    if (entry.diverting || isProcessing(entry.sessionKey)) {
      ownTurnSince = null;
    } else if (!getPtyProvider().isSessionGenerating(entry.sessionKey)) {
      return;
    } else {
      ownTurnSince ??= Date.now();
      if (Date.now() - ownTurnSince >= OWN_TURN_CEILING_MS) return;
    }
    await new Promise((resolve) => setTimeout(resolve, HOLD_POLL_MS));
  }
}

const oneAtATime = sequentialize((ctx: Context) => getSessionKeyFromCtx(ctx)?.sessionKey);

/**
 * The line: what comes in for a conversation is handled one at a time, in order,
 * and conversations don't wait for each other. The two around it are the ends of
 * the wait.
 */
export const waitInLine: MiddlewareFn<Context> = (ctx, next) => (inPlace.has(ctx.update) ? next() : oneAtATime(ctx, next));

/**
 * Whether a message for Claude took so long to get here that whoever sent it may
 * not expect it to go any more, as when there was no bot. Telegram keeps what is
 * sent meanwhile for a day.
 */
function cameLate({ update, message }: Context): boolean {
  return message !== undefined && !isSecondPass(update) && boundForClaude(message) === true
    && Date.now() - message.date * 1000 > LEFT_OVER_AFTER_MS;
}

/** Registered just ahead of sequentialize. */
export const trackQueuedMessage: MiddlewareFn<Context> = async (ctx, next) => {
  if (waitsAlready(ctx)) {
    await ctx.answerCallbackQuery({ text: 'Already waiting its turn.' });
    return;
  }
  const item = joinedLine(ctx);
  if (item && cameLate(ctx)) {
    askAboutLeftOver(item, 'gone-long');
    armReminders();
    return;
  }
  const entry = noteArrival(ctx, item);
  // Now that it has its place, which the stop leaves it.
  if (entry?.steering && turnRunning(entry.sessionKey)) {
    void stopFor(ctx.api, entry).catch((err: unknown) => {
      console.error(`[Queued] Stopping the turn in ${entry.sessionKey} failed:`, sanitizeError(err));
    });
  }
  try {
    await next();
  } finally {
    if (entry) {
      // Long gone on the normal path. This is for a chain that threw before it
      // reached holdQueuedMessage, which would otherwise leave the entry behind.
      release(ctx.api, entry);
      noteHandled(entry.sessionKey);
    }
    // A message leaves the inbox with whoever put it in. A tap only went in here.
    if (ctx.callbackQuery) settle(item);
  }
};

/** Registered just behind sequentialize. */
export const holdQueuedMessage: MiddlewareFn<Context> = async (ctx, next) => {
  const { update } = ctx;
  const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
  const entry = entries.get(update);
  if (entry?.forClaude) await waitForClaude(entry);

  if (entry && (entry.takenBack || entry.parked || entry.passedOn)) {
    const key = entryKey(entry.chatId, entry.messageId);
    if (queued.get(key) === entry) queued.delete(key);
    const why = entry.passedOn ? 'passed to Claude during the turn it waited behind'
      : entry.takenBack ? 'taken back before it reached Claude' : 'set aside until its sender decides';
    console.log(`[Queued] Dropped message ${entry.messageId} in ${entry.sessionKey}: ${why}`);
    return;
  }
  await unlessClosing();
  if (entry) release(ctx.api, entry);
  const goesToClaude = ctx.message ? boundForClaude(ctx.message) === true : entry !== undefined;
  if (!sessionKey || !goesToClaude) return next();
  // Out of the inbox when it's stopped, or the next bot would go on with it.
  await onTheWayToTurn(sessionKey, update, () => settle(itemOf(update)), next);
  await follow(itemOf(update));
};

/** The message of this one's id in what waits: itself, or a part of what it was gathered into. */
function sameIn(waiting: Update | undefined, { message_id: id }: Message): Message | undefined {
  return waiting?.message && allIn(waiting.message).find((one) => one.message_id === id);
}

/** The one in `held` that is this message, or that it was gathered into. */
function holderOf<T extends QueuedMessage | ParkedMessage>(message: Message, held: Map<string, T>): T | undefined {
  return [...held.values()].find((one) => one.chatId === message.chat.id && sameIn(one.update, message));
}

/**
 * An edit to a message that hasn't gone out yet is what should go out. Telegram
 * sends the whole message again, and the handlers read the update only when the
 * wait is over, so swapping it in is all there is to it.
 */
export async function handleEditedMessage(ctx: Context): Promise<void> {
  const edited = ctx.editedMessage;
  if (!edited) return;
  const inLine = holderOf(edited, queued);
  const setAside = holderOf(edited, parked);
  const onTheWay = inLine || setAside ? undefined : onItsWay(edited);
  const message = sameIn((inLine ?? setAside ?? onTheWay)?.update, edited);
  if (!message) return;

  if (wasSplit(message)) {
    console.log(`[Queued] Ignored an edit to message ${edited.message_id}: merged with the messages after it`);
    return;
  }
  // The gate did this for the message as it arrived, and passes edits untouched.
  if (config.GROUP_REQUIRE_MENTION && !onTheWay) stripBotMention(edited, ctx.me);
  // As did the handler of the command it was sent with, which an edit doesn't reach either.
  if (!onTheWay && STRIPPED_COMMAND.test(edited.text ?? '')) {
    stripCommand(edited, STRIPPED_COMMAND);
    // Nothing left that could go in its place.
    if (!edited.text) return;
  }
  // In the message itself, which a collector may be holding. What was gathered
  // into it still goes with it.
  const { album, bundle } = message as { album?: Message[]; bundle?: Message[] };
  for (const field of Object.keys(message)) delete (message as unknown as Record<string, unknown>)[field];
  Object.assign(message, edited, album && { album }, bundle && leading(edited, bundle));
  if (setAside) saveParked();
  else noteEdited(inLine?.item ?? onTheWay);
}

function maySettle(ctx: Context, senderId: number | undefined): boolean {
  return ctx.from?.id === senderId || isAdmin(ctx.from?.id);
}

async function answerNoLongerWaiting(ctx: Context): Promise<void> {
  await ctx.answerCallbackQuery({ text: 'This message is no longer waiting.' });
  // A bot that went down before it could note the ack leaves it standing,
  // promising a delivery that has happened or won't come.
  try {
    await ctx.editMessageText(NO_LONGER_WAITING, { reply_markup: { inline_keyboard: [] } });
  } catch {
    // Its turn has started, and the ack is already gone or about to be.
  }
}

async function handleTakeBackTap(ctx: Context, key: string): Promise<void> {
  const entry = queued.get(key);
  // Set aside, perhaps with its place in line long gone.
  const setAside = parked.get(key);
  const sender = entry ?? setAside;
  if (!sender) return answerNoLongerWaiting(ctx);

  if (entry && (entry.takenBack || withClaude(entry))) {
    await ctx.answerCallbackQuery({ text: entry.takenBack ? 'Already taken back.' : ALREADY_PASSED_ON });
    return;
  }

  if (!maySettle(ctx, sender.senderId)) {
    await ctx.answerCallbackQuery({ text: NOT_YOURS, show_alert: true });
    return;
  }

  if (setAside) {
    parked.delete(key);
    saveParked();
  }
  if (entry) {
    takeBack(ctx.api, entry, TAKEN_BACK);
  } else {
    try {
      await ctx.editMessageText(TAKEN_BACK, { reply_markup: { inline_keyboard: [] } });
    } catch (err) {
      console.warn('[Queued] Could not update the notice:', sanitizeError(err));
    }
  }
  await ctx.answerCallbackQuery({ text: 'Taken back.' });
}

async function handleParkTap(ctx: Context, key: string): Promise<void> {
  const entry = await claimWaiting(ctx, key);
  if (!entry || !hasMessage(entry.update)) return;

  // Before anything that awaits, or the turn could end and let the message through.
  entry.parked = true;
  parked.set(key, {
    chatId: entry.chatId,
    threadId: entry.threadId,
    sessionKey: entry.sessionKey,
    messageId: entry.messageId,
    senderId: entry.senderId,
    update: entry.update,
    noticeId: ctx.callbackQuery?.message?.message_id,
    then: entry.item?.then,
  });
  saveParked();
  settle(entry.item);
  armReminders();

  await ctx.answerCallbackQuery({ text: 'Set aside.' });
  try {
    // It was waiting behind something, which it can still go in place of.
    await ctx.editMessageText(PARKED, { reply_markup: setAsideKeyboard(entry.messageId, true) });
  } catch (err) {
    console.warn('[Queued] Could not update the ack:', sanitizeError(err));
  }
}

/** The checks every button on the ack makes first. The entry when the tap can go ahead. */
async function claimWaiting(ctx: Context, key: string): Promise<QueuedMessage | undefined> {
  const entry = queued.get(key);
  if (!entry) {
    await answerNoLongerWaiting(ctx);
    return undefined;
  }
  if (entry.takenBack || entry.parked || entry.diverting || entry.steering || withClaude(entry)) {
    await ctx.answerCallbackQuery({
      text: entry.takenBack ? 'Already taken back.'
        : entry.parked ? 'Already set aside.'
          : entry.diverting ? 'Already opening a branch.'
            : entry.steering ? 'Already stopping the turn for it.'
              : ALREADY_PASSED_ON,
    });
    return undefined;
  }
  if (!maySettle(ctx, entry.senderId)) {
    await ctx.answerCallbackQuery({ text: NOT_YOURS, show_alert: true });
    return undefined;
  }
  return entry;
}

async function handleBtwTap(ctx: Context, key: string): Promise<void> {
  const entry = await claimWaiting(ctx, key);
  if (!entry || !hasMessage(entry.update)) return;
  // The ack can be from before a restart, when the bot offered this for more.
  if (!entry.canBtw) {
    await ctx.answerCallbackQuery({ text: 'Only a message that is nothing but text can go as /btw.' });
    return;
  }

  // As if it had been sent with /btw in front.
  const update = structuredClone(entry.update);
  update.message.text = `/btw ${update.message.text?.trim()}`;
  // grammY finds commands by their entity.
  update.message.entities = [{ type: 'bot_command', offset: 0, length: '/btw'.length }];
  // Not awaited: the answer can take minutes, and the tap is done with. In the
  // inbox by the time it leaves the line, before anything that awaits, or the
  // turn could end and let it through as well.
  void sendThrough(update).catch((err: unknown) => {
    console.error(`[Queued] /btw for message ${entry.messageId} failed:`, sanitizeError(err));
  });
  takeBack(ctx.api, entry, ASKED_AS_BTW);
  console.log(`[Queued] Asked message ${entry.messageId} in ${entry.sessionKey} as /btw`);
  await ctx.answerCallbackQuery({ text: 'Asking on the side.' });
}

async function handleSteerTap(ctx: Context, key: string): Promise<void> {
  const setAside = parked.get(key);
  if (setAside) return steerSetAside(ctx, key, setAside);
  const entry = await claimWaiting(ctx, key);
  if (entry) await steer(ctx, entry);
}

/** Stop the running turn for a message with its place in line, which goes in place of that turn. */
async function stopFor(api: Api, entry: QueuedMessage): Promise<void> {
  console.log(`[Queued] Stopping the turn in ${entry.sessionKey} for message ${entry.messageId}`);
  await stopTurn(api, entry.sessionKey, entry);
}

/** Interrupt & send, on a message with its place in line. */
async function steer(ctx: Context, entry: QueuedMessage): Promise<void> {
  // Set at once, so a second tap can't stop a turn that has already moved on to this one.
  entry.steering = true;
  noteOn(entry.item, { steering: true });
  // Started before anything else awaits, so what's waiting is dropped before the turn can end.
  const stopping = stopFor(ctx.api, entry);
  await ctx.answerCallbackQuery({ text: 'Stopping the turn.' });
  try {
    await ctx.editMessageText(STEERING, { reply_markup: { inline_keyboard: [[takeBackButton(entry.messageId)]] } });
  } catch (err) {
    console.warn('[Queued] Could not update the ack:', sanitizeError(err));
  }
  await stopping;
}

/**
 * Interrupt & send, on the notice of a message set aside. One that still holds its
 * place behind the turn it was set aside from, whose notice is its ack, takes that
 * place back. Otherwise it goes back through the chain, as /steer sends one, and
 * with nothing to interrupt it simply goes.
 */
async function steerSetAside(ctx: Context, key: string, message: ParkedMessage): Promise<void> {
  if (!maySettle(ctx, message.senderId)) {
    await ctx.answerCallbackQuery({ text: NOT_YOURS, show_alert: true });
    return;
  }
  // Off the store before anything that awaits, or the question could go up
  // meanwhile, and in the inbox before that.
  const entry = queued.get(key);
  if (entry?.parked && !entry.takenBack) {
    entry.parked = false;
    putBack(entry.item, { ackId: message.noticeId });
    parked.delete(key);
    saveParked();
    return steer(ctx, entry);
  }

  // It stops the turn from its place in line, as one sent with /steer does.
  const running = turnRunning(message.sessionKey);
  sendAndLog(inboxItemFor(message, running));
  parked.delete(key);
  saveParked();
  console.log(`[Queued] Sending set-aside message ${message.messageId} in ${message.sessionKey}${running ? '' : ', with nothing to interrupt'}`);
  await ctx.answerCallbackQuery({ text: running ? 'Stopping the turn.' : 'Sent.' });
  try {
    await ctx.editMessageText(running ? SENT_IN_PLACE : SENT, { reply_markup: { inline_keyboard: [] } });
  } catch (err) {
    console.warn('[Queued] Could not update the notice:', sanitizeError(err));
  }
}

/**
 * The message as if it had been sent in the new thread: the same update, with
 * the thread's id on it, through the whole chain the way Send replays one.
 */
function sendIntoThread(update: MessageUpdate, threadId: number): void {
  void replayIntoThread(update, threadId).catch((err: unknown) => {
    console.error(`[Queued] Sending message ${update.message.message_id} into the branch failed:`, sanitizeError(err));
  });
}

/**
 * sendIntoThread's replay, for a caller that sends something of its own into a
 * thread: `changes` go over the message first (its text, entities, id), and the
 * promise settles once the whole chain has handled it, which for a prompt is
 * once its turn is over.
 *
 * `then`, when given, is what follows it: the same message again with `then` over
 * it. Not after a stop, or when the replay was taken back. A replay set aside takes
 * it along, and it follows whenever that's sent, after a restart too, so `then` has
 * to survive JSON: give `entities: []` rather than leaving the replay's own in place.
 */
export async function replayIntoThread(
  update: Update, threadId: number, changes: Partial<Message> = {}, then?: Partial<Message>,
): Promise<void> {
  await sendThrough(madeInto(update, { ...changes, message_thread_id: threadId, is_topic_message: true } as Partial<Message>), { then });
}

/** The same replay, in the chat or thread the update came from. */
export async function replayInPlace(update: Update, changes: Partial<Message>): Promise<void> {
  await sendThrough(madeInto(update, changes));
}

/** A message of the bot's own making: that of `update`, with `changes` over it. */
function madeInto(update: Update, changes: Partial<Message>): MessageUpdate {
  const copy = structuredClone(update) as MessageUpdate;
  Object.assign(copy.message, changes);
  delete (copy.message as { reply_to_message?: unknown }).reply_to_message;
  return copy;
}

/**
 * For a command behind sequentialize that stands for something else, as /refocus
 * does for a compact with its task behind it: go on as that, in its place in line.
 * `changes` and `then` are as in replayIntoThread. Not when it was stopped by now.
 */
export async function goOnAs(update: Update, changes: Partial<Message>, then?: Partial<Message>): Promise<void> {
  if (!becomesTurn(update)) return;
  const item = itemOf(update);
  if (!item) throw new Error('Not in line');
  await sendInPlace(item, changes, then);
}

/** What was to follow a message that has been handled, unless a stop meant that isn't wanted any more. */
export async function follow(item: InboxItem | undefined): Promise<void> {
  if (item?.then) await sendInPlace(item, item.then);
}

/** The place in line of `item` goes to a message made of it. The caller holds that place until this resolves. */
async function sendInPlace(item: InboxItem, changes: Partial<Message>, then?: Partial<Message>): Promise<void> {
  const next = succeed(item, madeInto(item.update, changes), then ? { then } : {});
  inPlace.add(next.update);
  await sendItem(next);
}

/**
 * An update of the bot's own making through the whole chain, as if it had just
 * been sent. In the inbox before anything else happens, so a caller that had it
 * somewhere else can let go of it there right after the call.
 */
export async function sendThrough(update: MessageUpdate, { then }: { then?: Partial<Message> } = {}): Promise<void> {
  const { message } = update;
  const sessionKey = getSessionKeyFromCtx({ chat: message.chat, message })?.sessionKey;
  if (!sessionKey) return;
  await sendItem(keep(sessionKey, update, { sentOn: true, ...(then ? { then } : {}) }));
}

/** Something from the inbox through the whole chain. Resolves once that has dealt with it. */
async function sendItem(item: InboxItem): Promise<void> {
  if (item.sentOn || item.inLine) markSecondPass(item.update);
  try {
    await botRef?.handleUpdate(item.update);
  } finally {
    settleUnlessGathered(item);
  }
}

/**
 * Whether a message may have others with it that are to be gathered first. That goes
 * by itself: it's what they are together that is asked about, in line (cameLate).
 */
function stillGathering({ inLine, sentOn, update: { message } }: InboxItem): boolean {
  return !inLine && !sentOn && message !== undefined && boundForClaude(message) !== false;
}

/** Why something from before the restart isn't gone on with unasked, if it isn't. */
export function whyLeftOver(item: InboxItem): ParkedMessage['leftOver'] {
  // Claude got it in time, and all that's left is to say so.
  if (item.handedOver && stepState(item.handedOver) === 'carried') return undefined;
  if ((item.tries ?? 0) >= MAX_TRIES) return 'crashed';
  if (downForMs() <= LEFT_OVER_AFTER_MS) return undefined;
  // Claude went on with a turn it had, so what it has to say is still to come.
  return item.turn && turnWithClaude(journalOfTurn(item, item.turn)) ? undefined : 'gone-long';
}

/**
 * Go on with what was waiting when the bot went down. Called once at startup,
 * before new updates come in, so what waited longest is still first in line.
 * What had become a turn is ahead of it already (startup/carry-on-turns.ts).
 */
export async function resendWaiting(): Promise<void> {
  const waiting = waitingItems().filter((item) => !item.turn);
  if (waiting.length === 0) return;
  console.log(`[Queued] ${waiting.length} from before the restart still to deal with`);
  for (const item of waiting) {
    const leftOver = whyLeftOver(item);
    if (leftOver && !(leftOver === 'gone-long' && stillGathering(item))) {
      askAboutLeftOver(item, leftOver);
      continue;
    }
    countTry(item);
    const joined = whenInLine(item);
    sendAndLog(item);
    // Each behind the one before it. Not those still being gathered: they came
    // in together, and wait for each other before they join the line.
    if (item.inLine) await Promise.race([joined, new Promise((resolve) => setTimeout(resolve, JOIN_WAIT_MS).unref())]);
  }
}

/**
 * The bot is on its way out, and what's waiting is the next one's. An ack not
 * posted yet is left to that one. One on its way is waited for: until its id is
 * in the inbox, nobody could take it down.
 */
export async function leaveWaiting(): Promise<void> {
  closeInbox();
  queued.forEach(stopAckTimer);
  await Promise.all([...queued.values()].map((entry) => entry.ack));
}

/**
 * Set aside something that took too long, or was tried once too often, to be sent
 * unasked. Only a message there's something to decide about: a bot command or a
 * tap was about a moment that's gone, and one that never got as far as the line
 * may not have been meant for the bot, in a group.
 */
export function askAboutLeftOver(item: InboxItem, leftOver: ParkedMessage['leftOver']): void {
  const { message } = item.update;
  const { chatId, threadId } = parseSessionKey(item.sessionKey);
  const ask = message && boundForClaude(message) === true && (item.inLine || message.chat.type === 'private');
  if (ask) {
    parked.set(entryKey(chatId, message.message_id), {
      chatId,
      threadId,
      sessionKey: item.sessionKey,
      messageId: message.message_id,
      senderId: message.from?.id,
      update: item.update as MessageUpdate,
      noticeId: item.ackId,
      then: item.then,
      leftOver,
    });
    saveParked();
  } else if (item.ackId !== undefined) {
    void botRef?.api.editMessageText(chatId, item.ackId, NO_LONGER_WAITING, { reply_markup: { inline_keyboard: [] } })
      .catch((err: unknown) => console.warn('[Queued] Could not update the ack:', sanitizeError(err)));
  }
  console.log(`[Queued] Not sending ${item.key} unasked: ${leftOver}`);
  settle(item);
}

async function handleBranchTap(ctx: Context, key: string): Promise<void> {
  const entry = await claimWaiting(ctx, key);
  if (!entry || !openBranch) return;
  entry.diverting = true;
  noteOn(entry.item, { branching: true });
  await ctx.answerCallbackQuery({ text: 'Opening a branch…' });
  await askInBranch(ctx, entry);
}

/**
 * Ask a waiting message in a branch, for which a thread has to be opened first. It
 * holds its place meanwhile, so it can go back in line if that fails, and doesn't
 * slip through to the running conversation. After a restart this runs again, from
 * the message's own `ctx`.
 */
async function askInBranch(ctx: Context, entry: QueuedMessage): Promise<void> {
  const { update } = entry;
  if (!hasMessage(update)) return;
  const journal = journalOfUpdate(update);
  const opened = await journal.step('branch', async (): ReturnType<BranchOpener> => {
    try {
      if (openBranch) return await openBranch(ctx, entry.sessionKey, update.message);
    } catch (err) {
      console.error(`[Queued] Branch for message ${entry.messageId} failed:`, sanitizeError(err));
    }
    return { error: 'Could not open a branch.' };
  });
  entry.diverting = false;

  if (entry.takenBack) {
    // Meanwhile. There's nothing to ask in that thread any more, and no place in line to give back.
    if ('error' in opened) return;
    // Lazy, since that stops turns through this file.
    const { deleteThread } = await import('../handlers/command/thread.js');
    await deleteThread(ctx.api, opened.threadKey, 'what it was opened for was taken back');
    return;
  }

  if ('error' in opened) {
    journal.forget('branch');
    noteOn(entry.item, { branching: undefined });
    await changeAck(entry, (ackId) => ctx.api.editMessageText(entry.chatId, ackId, `${ackText(entry)}\n🌱 ${opened.error}`, {
      reply_markup: ackKeyboard(entry),
    }));
    return;
  }

  entry.takenBack = true;
  stopAckTimer(entry);
  console.log(`[Queued] Asked message ${entry.messageId} in ${entry.sessionKey} in a branch, thread ${opened.threadId}`);
  sendIntoThread(update, opened.threadId);
  settle(entry.item);
  await changeAck(entry, async (ackId) => {
    await ctx.api.editMessageText(entry.chatId, ackId, `${ASKED_IN_BRANCH} ${opened.name}`, {
      reply_markup: opened.link ? openKeyboard([], opened.name, opened.link) : { inline_keyboard: [] },
    });
    recordBranchLink({
      chatId: entry.chatId,
      messageId: ackId,
      originKey: entry.sessionKey,
      threadKey: opened.threadKey,
      keep: [],
    });
  });
}

async function handleReminderTap(ctx: Context, key: string, action: 'send' | 'drop'): Promise<void> {
  const message = parked.get(key);
  if (!message) {
    await ctx.answerCallbackQuery({ text: 'Already dealt with.' });
    try {
      await ctx.editMessageReplyMarkup();
    } catch {
      // The tap that dealt with it took the buttons off already.
    }
    return;
  }

  if (!maySettle(ctx, message.senderId)) {
    await ctx.answerCallbackQuery({ text: NOT_YOURS, show_alert: true });
    return;
  }

  // In the inbox before it leaves the store.
  if (action === 'send') sendAndLog(inboxItemFor(message));
  parked.delete(key);
  saveParked();

  await ctx.answerCallbackQuery({ text: action === 'send' ? 'Sent.' : 'Dropped.' });
  try {
    await ctx.editMessageText(action === 'send' ? SENT : DROPPED, { reply_markup: { inline_keyboard: [] } });
  } catch (err) {
    console.warn('[Queued] Could not update the question:', sanitizeError(err));
  }
}

/** The buttons in this file. Registered ahead of sequentialize, or they'd wait in line too. */
export async function handleQueuedCallback(ctx: Context): Promise<void> {
  const match = ctx.callbackQuery?.data?.match(CALLBACK_PATTERN);
  const chatId = ctx.chat?.id;
  if (!match || chatId === undefined) return;

  const action = match[1];
  const key = entryKey(chatId, Number(match[2]));
  if (action === 'park') return handleParkTap(ctx, key);
  if (action === 'send' || action === 'drop') return handleReminderTap(ctx, key, action);
  if (action === 'btw') return handleBtwTap(ctx, key);
  if (action === 'branch') return handleBranchTap(ctx, key);
  if (action === 'steer') return handleSteerTap(ctx, key);
  return handleTakeBackTap(ctx, key);
}
