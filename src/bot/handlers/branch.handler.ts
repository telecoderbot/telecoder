/**
 * /branch — hand off a conversation from this bot to a sibling bot at a chosen
 * past assistant message.
 *
 * Tap flow:
 *   1. "🌱 Branch" button on a past bot message     → branch:pick
 *      ↳ shows picker of sibling bots
 *   2. Tap target bot                             → branch:to:<botId>:<msgId>
 *      ↳ shows confirmation
 *   3. Tap Confirm                                → branch:confirm:<botId>:<msgId>
 *      ↳ truncates source JSONL, writes pending branch to target's file
 *
 * On a bot with threads none of that is asked: the 🌱 tap (or /branch) opens a
 * new thread at once with createForumTopic, the branch goes into the new
 * thread's session, and this one carries on.
 *
 * `/branch <prompt>` starts the branch on the prompt, wherever it goes: in the new
 * thread, here, or in the other bot once it's accepted there.
 *
 * Target-side pickup (in message.handler):
 *   user sends any message → bot sees pending branch → shows accept/decline
 *      Accept  → branch:accept    (loads transcript, switches project if needed)
 *      Decline → branch:decline   (discards pending branch)
 *
 * Both confirmations keep a 🌱 Branch button anchored at the branch point — the
 * "Branched to" message here and the loaded branch's in the bot that received it
 * — so the same point can be branched again from either chat without scrolling
 * back to the message it was taken from.
 *
 * /branchaccept and /branchdecline slash commands behave the same as the buttons, in
 * case the inline keyboard isn't accessible.
 */

import { Context, Bot } from 'grammy';
import type { Message, Update } from 'grammy/types';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { BOT_ID, config } from '../../config.js';
import { buildSessionKey, getSessionKeyFromCtx } from '../../utils/session-key.js';
import { messageOffsets, countJsonlLines, type MessageOffsetEntry } from '../../claude/message-offsets.js';
import { BRANCH_KEYBOARD, BRANCH_MARKER_KEYBOARD } from '../../telegram/message-sender.js';
import {
  getPendingBranch,
  putPendingBranch,
  removePendingBranch,
  markBranchOffered,
  listPendingBranches,
  pendingBranchesPathFor,
  PendingBranch,
  type BranchPrompt,
} from '../../claude/pending-branches.js';
import { listSiblingBots, findBotById } from '../../utils/instances.js';
import { buildLetteredKeyboard, letteredOptionLines } from '../../telegram/lettered-options.js';
import {
  sessionJsonlPath,
  lastAssistantTurnText,
  lastExchangeIn,
  rewriteJsonlSessionId,
  branchPastRunningTurn,
  type RecapExchange,
} from '../../claude/session-jsonl.js';
import { sessionManager } from '../../claude/session-manager.js';
import { isSessionOpenElsewhere } from '../../claude/session-scan.js';
import { clearConversation } from '../../providers/provider-router.js';
import { isAllowedUser } from '../../utils/user-roster.js';
import { EntityText, joinMessages, plain, type EntityMessage } from '../../telegram/entities.js';
import { editCallbackMessage, replyFormatted, sendFormatted } from '../../telegram/send.js';
import { cutLabel, promptLabel } from '../../telegram/prompt-label.js';
import { restoreTopic } from './command.handler.js';
import { getSessionTopic } from './command.handler.js';
import { sessionDisplayName } from './command/shared.js';
import { isOnlyInApp, openThreadBeside, threadUrl } from '../../telegram/own-threads.js';
import { adoptThread, threadName } from '../../telegram/thread-titles.js';
import { isHomeProject } from '../../utils/home-project.js';
import { userPreferences } from '../../providers/user-preferences.js';
import { buildSyntheticCtx } from '../../claude/synthetic-ctx.js';
import type { Journal } from '../../claude/journal.js';
import { journalOfUpdate } from '../inbox.js';
import { firstWords } from '../middleware/gathered.js';
import { replayInPlace, replayIntoThread } from '../middleware/queued-messages.js';
import { sanitizeError } from '../../utils/sanitize.js';
import { summarizeTopicWithHaiku } from '../../claude/auto-topic-haiku.js';
import { sessionHistory } from '../../claude/session-history.js';
import { SHORT_REPLY_FOCUS } from './refocus.handler.js';
import {
  getBranchLink,
  hasBranchLinkOn,
  moveBranchLinks,
  openKeyboard,
  recordBranchLink,
  type BranchLink,
} from '../branch-links.js';
import { isThreadForgotten } from '../deleted-threads.js';


/** In front of a branched thread's name, so it reads apart from the one it came from. */
const BRANCH_THREAD_PREFIX = '🌱 ';

/**
 * Whether a branch can open a thread of its own here: a private chat with a bot
 * that has threads turned on. Groups have forum topics, but people name and
 * order those for each other, so a branch doesn't add to them.
 *
 * Where it can, that's where every branch goes, without a picker: a new thread
 * keeps both conversations open side by side, which a branch here or a
 * sibling bot only approximates, and someone who turned threads on wants them.
 */
function canBranchToThread(ctx: Context): boolean {
  const key = getSessionKeyFromCtx(ctx);
  return ctx.chat?.type === 'private' && (ctx.me?.has_topics_enabled === true || (!!key && isOnlyInApp(key.chatId, key.threadId)));
}

interface BranchOfferTexts {
  text: EntityMessage;
  keyboard: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
}

/**
 * Build the branch-target picker: this bot itself (a fresh branch of the current
 * conversation) first, then every sibling bot, then Cancel. Self is always
 * offered so you can branch a thread without needing a second bot.
 *
 * Returns the body lines as well as the rows. A sibling's name is whatever the
 * operator wrote in the instances config, and on a button anything past the
 * width Telegram renders is ellipsised away with no way to read it — two bots
 * sharing a prefix would arrive as the same clipped line. So the targets are
 * written out in the message keyed A/B/C and the same letter keys the button,
 * the way /resume and `telecoder_ask_user` list their options. Cancel keeps
 * its own row and no letter: it is the way out, not one of the targets.
 */
export function buildTargetPicker(anchorMsgId: number): {
  lines: string[];
  keyboard: Array<Array<{ text: string; callback_data: string }>>;
} {
  const targets = [
    // Which bot "here" is goes in the description rather than the label: it
    // is the one sending the message, so it is context, not the choice — and
    // parenthesising it on the label costs the whole keyboard its labels.
    {
      label: '🌱 New branch here',
      description: config.BOT_NAME,
      callbackData: `branch:to:${BOT_ID}:${anchorMsgId}`,
    },
    ...listSiblingBots(BOT_ID).map((b) => ({
      label: b.name,
      callbackData: `branch:to:${b.botId}:${anchorMsgId}`,
    })),
  ];

  return {
    lines: letteredOptionLines(targets),
    keyboard: [
      ...buildLetteredKeyboard(targets),
      [{ text: 'Cancel', callback_data: 'branch:cancel' }],
    ],
  };
}

/**
 * Compose the "branch received" message + inline keyboard. Shared between the
 * lazy in-message path (reply in current chat) and the proactive watcher
 * (DMs the user without waiting for them to type).
 */
function buildBranchOffer(branch: PendingBranch, mode: 'lazy' | 'proactive'): BranchOfferTexts {
  const projectLabel = path.basename(branch.projectPath);
  const text = new EntityText()
    .add('📦 ').bold(`Branch received from ${branch.fromBotName}`).newline(2)
    .add('Project: ').bold(projectLabel);
  if (branch.topic) text.newline().bold('Topic:').add(` ${branch.topic}`);
  if (branch.assistantPreview) {
    text.newline(2).italic('Last assistant message:').newline().add(branch.assistantPreview.substring(0, 200));
  }
  if (branch.prompt) {
    text.newline(2).bold('It starts with your prompt:').add(` ${promptLine(branch.prompt.text, MARKER_PROMPT_LEN)}`);
  }
  text.newline(2).add("Accepting will replace this bot's current conversation (saved to /resume history). Decline to discard the branch.");
  if (mode === 'lazy') {
    text.newline(2).italic("Your message was held back so it doesn't get attached to the wrong context. Re-send it after deciding.");
  }

  return {
    text: text.build(),
    keyboard: {
      inline_keyboard: [
        [
          { text: '✅ Accept branch', callback_data: 'branch:accept' },
          { text: '❌ Decline', callback_data: 'branch:decline' },
        ],
      ],
    },
  };
}

export async function handleBranchCallback(ctx: Context): Promise<void> {
  const data = ctx.callbackQuery?.data;
  if (!data) return;
  const parts = data.split(':');
  const action = parts[1];

  try {
    if (action === 'pick') {
      await onPick(ctx);
    } else if (action === 'to') {
      await onTo(ctx, parts[2], parseInt(parts[3], 10));
    } else if (action === 'confirm') {
      await onConfirm(ctx, parts[2], parseInt(parts[3], 10));
    } else if (action === 'cancel') {
      await onCancel(ctx);
    } else if (action === 'accept') {
      await onAccept(ctx);
    } else if (action === 'decline') {
      await onDecline(ctx);
    } else if (action === 'reopen') {
      await onReopen(ctx, parts[2]);
    } else {
      await ctx.answerCallbackQuery({ text: 'Unknown branch action.' });
    }
  } catch (err) {
    console.error('[Branch] callback failed:', err instanceof Error ? err.message : err);
    try {
      await ctx.answerCallbackQuery({ text: 'Branch failed — see bot logs.' });
    } catch { /* ignore */ }
  }
}

/** Messages whose 🌱 Branch tap is being carried out. */
const branching = new Set<string>();

async function onPick(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  const msgId = ctx.callbackQuery?.message?.message_id;
  if (!keyInfo || !msgId) {
    await ctx.answerCallbackQuery({ text: 'Cannot identify this message.' });
    return;
  }

  const offset = messageOffsets.lookup(keyInfo.sessionKey, msgId);
  if (!offset) {
    await ctx.answerCallbackQuery({ text: 'Branch point no longer available for this message.' });
    return;
  }
  if (canBranchToThread(ctx)) {
    // A second tap while the first is still opening its thread would open another.
    const tapKey = `${keyInfo.sessionKey}:${msgId}`;
    if (branching.has(tapKey)) {
      await ctx.answerCallbackQuery({ text: 'Branching…' });
      return;
    }
    branching.add(tapKey);
    try {
      await branchIntoThread(ctx, keyInfo.sessionKey, offset, msgId);
    } finally {
      branching.delete(tapKey);
    }
    return;
  }

  await ctx.answerCallbackQuery();

  const projectLabel = path.basename(offset.projectPath);

  const picker = buildTargetPicker(msgId);
  await replyFormatted(
    ctx,
    new EntityText()
      .add('🌱 ').bold('Branch conversation').newline(2)
      .add('From this point in ').bold(projectLabel).add(' — pick where to branch it:').newline(2)
      .add(picker.lines.join('\n'))
      .build(),
    {
      reply_parameters: { message_id: msgId },
      reply_markup: { inline_keyboard: picker.keyboard },
    },
  );
}

async function onTo(ctx: Context, targetBotId: string, sourceMsgId: number): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  if (!keyInfo || Number.isNaN(sourceMsgId)) {
    await ctx.answerCallbackQuery({ text: 'Invalid branch target.' });
    return;
  }

  const offset = messageOffsets.lookup(keyInfo.sessionKey, sourceMsgId);
  if (!offset) {
    await ctx.answerCallbackQuery({ text: 'Branch point no longer available.' });
    return;
  }
  const target = findBotById(targetBotId);
  if (!target) {
    await ctx.answerCallbackQuery({ text: 'Target bot not found.' });
    return;
  }

  await ctx.answerCallbackQuery();

  const projectLabel = path.basename(offset.projectPath);
  const isSelf = targetBotId === BOT_ID;
  const prompt = promptOfPicker(ctx, sourceMsgId);
  const text = new EntityText();
  if (isSelf) {
    text.add('🌱 ').bold('Branch into a new conversation?').newline(2)
      .add('This copies ').bold(projectLabel)
      .add(' up to that point into a fresh conversation on this bot. '
        + 'Your current conversation is saved to /resume history, '
        + (prompt ? 'and the branch starts on your prompt.' : 'and you continue from the branch point.'));
  } else {
    const name = target.name;
    text.add('🌱 ').bold(`Branch to ${name}?`).newline(2)
      .add('This will copy the conversation in ').bold(projectLabel)
      .add(' up to that point and hand it off to ').bold(name).add('.').newline(2)
      .add('When you open ').bold(name).add(" and send any message, you'll get a prompt to accept the branch. ")
      .add('Accepting replaces ').bold(name).add("'s current conversation (saved to its /resume history)"
        + (prompt ? ', and starts on your prompt.' : '.'));
  }

  try {
    await editCallbackMessage(ctx, text.build(), {
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ Confirm branch', callback_data: `branch:confirm:${targetBotId}:${sourceMsgId}` }],
          [{ text: 'Cancel', callback_data: 'branch:cancel' }],
        ],
      },
    });
  } catch (err) {
    console.debug('[Branch] onTo edit failed:', err instanceof Error ? err.message : err);
  }
}

async function onConfirm(ctx: Context, targetBotId: string, sourceMsgId: number): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  if (!keyInfo || Number.isNaN(sourceMsgId)) {
    await ctx.answerCallbackQuery({ text: 'Invalid branch target.' });
    return;
  }

  const offset = messageOffsets.lookup(keyInfo.sessionKey, sourceMsgId);
  if (!offset) {
    await ctx.answerCallbackQuery({ text: 'Branch point no longer available.' });
    return;
  }
  const target = findBotById(targetBotId);
  if (!target) {
    await ctx.answerCallbackQuery({ text: 'Target bot not found.' });
    return;
  }

  const cut = cutBranch(ctx, keyInfo.sessionKey, offset);
  if ('error' in cut) {
    await ctx.answerCallbackQuery({ text: cut.error });
    return;
  }
  const { branch } = cut;
  const prompt = promptOfPicker(ctx, sourceMsgId);

  const userId = ctx.from?.id;
  if (!userId) {
    await ctx.answerCallbackQuery({ text: 'Could not identify user.' });
    return;
  }

  // Self-branch: branch within this same bot/chat. The pending-branch handoff
  // (and its accept/decline prompt) only exists to cross bots — here the
  // source and target are the same conversation, so load the branch right
  // now. loadBranch saves the current conversation to /resume history first.
  if (targetBotId === BOT_ID) {
    const loaded = await loadBranch(ctx, keyInfo.sessionKey, branch);
    if (loaded && prompt) startOn(ctx, prompt);
    await ctx.answerCallbackQuery({ text: loaded ? 'Branched.' : 'Could not load the branch.' });
    return;
  }

  // Key the pending branch by Telegram user id, not sessionKey: each bot has
  // its own DM with the user with a different chatId, so the target bot
  // can't find the branch by chatId-based key. User id is constant across
  // bots; the offer will land in whichever chat the user next messages
  // the target bot in.
  putPendingBranch(target.botId, userId, prompt ? { ...branch, prompt } : branch);

  await ctx.answerCallbackQuery({ text: 'Branched.' });

  const projectLabel = path.basename(offset.projectPath);
  try {
    await editCallbackMessage(
      ctx,
      new EntityText()
        .add('✅ ').bold(`Branched to ${target.name}`).newline(2)
        .add('Open ').bold(target.name)
        .add(` and send any message — you'll get the option to accept the branched conversation (${projectLabel}).`
          + (prompt ? ' It then starts on your prompt.' : ''))
        .newline(2)
        .italic('This conversation carries on here unchanged.')
        .build(),
      { reply_markup: BRANCH_KEYBOARD },
    );
    // This confirmation stands for the same point as the message the branch was
    // taken from, and it's the one at the bottom of the chat — so it gets that
    // message's branch point, and sending the point on to another bot, or
    // branching it here, doesn't mean scrolling back up to find it.
    const anchorId = ctx.callbackQuery?.message?.message_id;
    if (anchorId) messageOffsets.record(keyInfo.sessionKey, anchorId, offset);
  } catch (err) {
    console.debug('[Branch] onConfirm edit failed:', err instanceof Error ? err.message : err);
  }
}

/**
 * The conversation as it stood at a branch point: the source transcript cut to
 * the recorded line count, with what the receiving side shows about it.
 */
function cutBranch(
  ctx: Context,
  sessionKey: string,
  offset: MessageOffsetEntry,
): { branch: PendingBranch } | { error: string } {
  const sourceJsonl = sessionJsonlPath(offset.projectPath, offset.claudeSessionId);
  if (!fs.existsSync(sourceJsonl)) return { error: 'Source transcript no longer on disk.' };

  let truncated: string;
  try {
    const raw = fs.readFileSync(sourceJsonl, 'utf-8');
    const lines = raw.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const sliced = lines.slice(0, offset.lineCount);
    truncated = sliced.join('\n') + (sliced.length > 0 ? '\n' : '');
  } catch (err) {
    console.error('[Branch] Failed to read source JSONL:', err);
    return { error: 'Could not read source transcript.' };
  }

  return {
    branch: {
      fromBotName: config.BOT_NAME,
      fromBotId: BOT_ID,
      fromChatId: ctx.chat?.id,
      projectPath: offset.projectPath,
      jsonl: truncated,
      topic: getSessionTopic(sessionKey),
      // The reply the branch was taken from, read out of the cut transcript. The
      // chat's stored preview is its latest reply, which a branch taken from any
      // earlier message doesn't contain.
      assistantPreview: lastAssistantTurnText(truncated)?.substring(0, 200),
      createdAt: new Date().toISOString(),
    },
  };
}

/** A short notice: the tapped button's toast, or a reply when /branch was typed. */
async function tell(ctx: Context, text: string): Promise<void> {
  if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text });
  else await ctx.reply(text);
}

/**
 * A branch on a bot with threads: straight into a new thread, with no picker
 * and no confirmation. Nothing here changes, and a thread you didn't want is
 * deleted as easily as a confirmation is cancelled.
 *
 * The new thread starts with the settings this one chose for itself (model,
 * effort, transport…), since it carries on the same conversation, and a name
 * from the same topic with 🌱 in front, which it keeps through later renames
 * so the two stay apart in the list. The branch's banner goes into the new
 * thread; here, a reply to `replyTo`, the message the branch was taken from,
 * says where it went, links to it, and keeps the branch point as 🌱 Branch
 * again. On that message itself, the tapped 🌱 Branch turns into the link.
 *
 * With a `prompt`, from /branch <prompt>, the new thread starts on that at once,
 * and is named after it as a spinoff is after its task. A /branch that a restart
 * cuts off is run again (bot.ts), so what it does in the chat is in steps.
 */
async function branchIntoThread(
  ctx: Context,
  sessionKey: string,
  offset: MessageOffsetEntry,
  replyTo: number,
  prompt?: BranchPrompt,
): Promise<void> {
  const cut = cutBranch(ctx, sessionKey, offset);
  if ('error' in cut) {
    await tell(ctx, cut.error);
    return;
  }
  const { branch } = cut;
  const journal = journalOfUpdate(ctx.update);
  if (prompt) branch.topic = await topicFor(journal, prompt.text, branch);
  const opened = await journal.step('opened', () => openBranchThread(ctx, sessionKey, branch, {
    above: 'The conversation it was branched from carries on in its own thread.',
  }));
  if ('error' in opened) {
    await tell(ctx, opened.error);
    return;
  }
  if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'Branched into a new thread.' });
  const { name, link } = opened;
  const projectLabel = path.basename(branch.projectPath);

  const b = new EntityText().add('✅ ').bold('Branched into a new thread').newline(2);
  if (link) b.link(name, link);
  else b.bold(name);
  b.add(' carries on from that point in ').bold(projectLabel)
    .add(prompt ? ', starting on your prompt.' : '.').newline(2)
    .italic('This thread carries on here unchanged.');
  const text = b.build();
  const chatId = ctx.chat!.id;

  // The tapped message's 🌱 Branch becomes the way to the branch it made, so a
  // second tap opens that branch and doesn't make another. A message that
  // links to a branch already is a confirmation, whose button is 🌱 Branch
  // again: that one stays.
  const tapped = ctx.callbackQuery?.message;
  if (tapped && link && !hasBranchLinkOn(chatId, tapped.message_id)) {
    const others = withoutBranchButton(tapped.reply_markup?.inline_keyboard ?? []);
    try {
      await ctx.editMessageReplyMarkup({ reply_markup: openKeyboard(others, name, link) });
      recordBranchLink({
        chatId,
        messageId: tapped.message_id,
        originKey: sessionKey,
        threadKey: opened.threadKey,
        // A suggestion is spent by the time the branch could be reopened.
        keep: others
          .map((row) => row.filter((button) => !button.callback_data.startsWith('sgt:')))
          .filter((row) => row.length > 0),
      });
    } catch (err) {
      console.debug('[Branch] Could not turn the tapped button into a link:', sanitizeError(err));
    }
  }

  const promptLineId = prompt && await postPromptLine(ctx, journal, opened.threadId, prompt.text);

  try {
    const anchorId = await journal.step('confirmed', async () => (await replyFormatted(ctx, text, {
      reply_markup: link ? openKeyboard(BRANCH_AGAIN_ROWS, name, link) : { inline_keyboard: BRANCH_AGAIN_ROWS },
      reply_parameters: { message_id: replyTo },
    })).message_id);
    // Same as a branch to another bot: this message stands for the point the
    // branch was taken from, so it can be branched again from here.
    if (anchorId) {
      messageOffsets.record(sessionKey, anchorId, offset);
      recordBranchLink({
        chatId,
        messageId: anchorId,
        originKey: sessionKey,
        threadKey: opened.threadKey,
        keep: BRANCH_AGAIN_ROWS,
      });
    }
  } catch (err) {
    console.debug('[Branch] branchIntoThread reply failed:', err instanceof Error ? err.message : err);
  }

  if (!prompt) return;
  // As if typed in the new thread: under the You line, or as the thread's first
  // message when that line didn't go up.
  void replayIntoThread(ctx.update, opened.threadId, { ...prompt, message_id: promptLineId ?? opened.threadId })
    .catch((err: unknown) => {
      console.error(`[Branch] Starting the branch in thread ${opened.threadId} failed:`, sanitizeError(err));
    });
}

/**
 * What a new thread that starts on `prompt` is named after: the prompt, asked
 * without the topic of the conversation it came from (see handleSpinoffCommand),
 * or that topic when there's no summary to be had.
 */
async function topicFor(journal: Journal, prompt: string, branch: PendingBranch): Promise<string | undefined> {
  if (!config.AUTO_TOPIC_HAIKU) return branch.topic;
  return await journal.wait('topic', () =>
    summarizeTopicWithHaiku(prompt, undefined, path.basename(branch.projectPath))) ?? branch.topic;
}

/** Show the prompt a new thread starts on in that thread, since the bot can't post it as the user. Its message id. */
async function postPromptLine(ctx: Context, journal: Journal, threadId: number, prompt: string): Promise<number | undefined> {
  try {
    return await journal.step('task-line', async () =>
      (await sendFormatted(ctx.api, ctx.chat!.id, youLine(prompt, MARKER_PROMPT_LEN), {
        message_thread_id: threadId,
      })).message_id);
  } catch (err) {
    console.warn('[Branch] Could not post the You line:', sanitizeError(err));
    return undefined;
  }
}

const BRANCH_COMMAND = /^\/branch(?:@\w+)?(?:\s+|$)/i;
const SPINOFF_COMMAND = /^\/spinoff(?:@\w+)?\s*/i;

/** What was typed after a command, with its formatting, or undefined when there's nothing. */
function promptAfter(command: RegExp, { text = '', entities = [] }: Pick<Message, 'text' | 'entities'>): BranchPrompt | undefined {
  const start = text.match(command)?.[0].length;
  if (start === undefined) return undefined;
  const prompt = text.slice(start).trim();
  if (!prompt) return undefined;
  return {
    text: prompt,
    entities: entities
      .filter((e) => e.offset >= start && e.type !== 'bot_command')
      .map((e) => ({ ...e, offset: e.offset - start })),
  };
}

/** The /branch message a picker was posted under, which it is a reply to. A tap brings it along, also after a restart. */
function commandOfPicker(ctx: Context, sourceMsgId: number): Message | undefined {
  const picker = ctx.callbackQuery?.message;
  const repliedTo = picker && 'reply_to_message' in picker ? picker.reply_to_message : undefined;
  return repliedTo?.message_id === sourceMsgId && !repliedTo.from?.is_bot ? repliedTo as Message : undefined;
}

/** The prompt typed with the /branch a picker came from, if any. */
function promptOfPicker(ctx: Context, sourceMsgId: number): BranchPrompt | undefined {
  const command = commandOfPicker(ctx, sourceMsgId);
  return command && promptAfter(BRANCH_COMMAND, command);
}

/**
 * Send the branch just loaded into this chat its prompt, as if the one who
 * tapped or typed had sent it here. For a tap it goes in under the message with
 * the button, which is the branch's banner by now.
 */
function startOn(ctx: Context, prompt: BranchPrompt): void {
  const tapped = ctx.callbackQuery?.message;
  const update = tapped
    ? { update_id: ctx.update.update_id, message: { ...tapped, from: ctx.from, date: Math.floor(Date.now() / 1000) } } as Update
    : ctx.update;
  void replayInPlace(update, prompt).catch((err: unknown) => {
    console.error('[Branch] Starting the branch on its prompt failed:', sanitizeError(err));
  });
}

/** Under a "Branched into" reply: the same point, branched once more. */
const BRANCH_AGAIN_ROWS = [[{ text: '🌱 Branch again', callback_data: 'branch:pick' }]];

/** A message's callback buttons other than 🌱 Branch, row by row. */
function withoutBranchButton(
  rows: ReadonlyArray<ReadonlyArray<{ text: string; callback_data?: string }>>,
): Array<Array<{ text: string; callback_data: string }>> {
  return rows
    .map((row) => row.flatMap((button) => (
      button.callback_data && button.callback_data !== 'branch:pick'
        ? [{ text: button.text, callback_data: button.callback_data }]
        : []
    )))
    .filter((row) => row.length > 0);
}

/**
 * Open a new thread named after the conversation, with this thread's
 * settings, and load the branch into it with its banner. Nothing is said here.
 */
async function openBranchThread(
  ctx: Context,
  sessionKey: string,
  branch: PendingBranch,
  marker: BranchMarkerOptions,
): Promise<{ threadId: number; threadKey: string; name: string; link?: string } | { error: string }> {
  const chatId = ctx.chat?.id;
  if (!chatId) return { error: 'Cannot identify this chat.' };

  const name = branchThreadName(branch.topic, branch.projectPath);
  let threadId: number;
  try {
    threadId = await openThreadBeside(ctx.api, sessionKey, chatId, name);
  } catch (err) {
    console.error('[Branch] createForumTopic failed:', err instanceof Error ? err.message : err);
    return { error: 'Could not open a new thread.' };
  }

  const threadKey = buildSessionKey(chatId, threadId);
  adoptThread(threadKey, name, BRANCH_THREAD_PREFIX);
  userPreferences.copyScope(sessionKey, threadKey);

  const threadCtx = buildSyntheticCtx({ api: ctx.api, sessionKey: threadKey, syntheticText: '' });
  if (!await loadBranch(threadCtx, threadKey, branch, marker)) {
    return { error: 'Could not load the conversation into the new thread.' };
  }

  return { threadId, threadKey, name, link: threadLink(ctx, threadId) };
}

/** A branch thread's name: the conversation's topic, and its project unless that's the home project. */
function branchThreadName(topic: string | undefined, projectPath: string): string {
  const projectLabel = path.basename(projectPath);
  return threadName(topic ?? '', BRANCH_THREAD_PREFIX, isHomeProject(projectPath) ? '' : projectLabel)
    || `${BRANCH_THREAD_PREFIX}${projectLabel}`;
}

function threadLink(ctx: Context, threadId: number): string | undefined {
  return threadUrl(ctx.me?.username, ctx.chat!.id, threadId);
}

/**
 * What a branch taken while a turn is running has Claude say about that turn.
 * In Claude's voice, because it stands as Claude's reply to the prompt.
 */
export const STILL_RUNNING_NOTE = 'TeleCoder branched this conversation while the original was still working on the '
  + 'message above, so none of that work happened here. The original is still on it, in the same working '
  + "directory, so files may change while this branch runs. I won't redo or undo that work, and I'll check a "
  + "file's current state before relying on it.";

/** What one sent while a turn was running says, on one line, for the `You:` line in the branch. */
function describeMessage(message: Message): string {
  const words = firstWords(message);
  if (words) return words;
  return message.voice ? '🎤 voice note' : message.photo ? '🖼 photo' : message.document ? '📎 file' : 'message';
}

/**
 * The conversation as it stands, for a branch taken whether or not a turn is
 * running: up to the last turn that ended, with the running one's prompt and
 * STILL_RUNNING_NOTE after it when there is one (see branchPastRunningTurn).
 */
function branchOfLatest(ctx: Context, sessionKey: string): { branch: PendingBranch; noted: boolean } | { error: string } {
  const session = sessionManager.getSession(sessionKey);
  if (!session?.claudeSessionId) return { error: 'No conversation to branch yet.' };
  const sourceJsonl = sessionJsonlPath(session.workingDirectory, session.claudeSessionId);
  let raw: string;
  try {
    raw = fs.readFileSync(sourceJsonl, 'utf-8');
  } catch {
    return { error: 'No transcript on disk to branch.' };
  }

  const { jsonl, noted } = branchPastRunningTurn(raw, STILL_RUNNING_NOTE);
  return {
    noted,
    branch: {
      fromBotName: config.BOT_NAME,
      fromBotId: BOT_ID,
      fromChatId: ctx.chat?.id,
      projectPath: session.workingDirectory,
      jsonl,
      topic: getSessionTopic(sessionKey),
      assistantPreview: lastAssistantTurnText(jsonl)?.substring(0, 200),
      createdAt: new Date().toISOString(),
    },
  };
}

/**
 * "Ask in a branch" on a message waiting behind a running turn: the conversation
 * as it stood before that turn goes into a new thread, with the running prompt
 * and a reply saying it's still being worked on elsewhere (see
 * branchPastRunningTurn), and a `You:` line showing what's about to be asked
 * there. Sending the message itself is the caller's: it's the queue that holds
 * the update.
 */
export async function branchPastRunningTurnIntoThread(
  ctx: Context,
  sessionKey: string,
  message: Message,
): Promise<{ threadId: number; threadKey: string; name: string; link?: string } | { error: string }> {
  if (!canBranchToThread(ctx)) return { error: 'Branches need threads, which are off for this bot.' };
  const latest = branchOfLatest(ctx, sessionKey);
  if ('error' in latest) return latest;
  const { branch, noted } = latest;
  if (!noted) console.warn(`[Branch] ${sessionKey}: running turn not on disk yet, branching without the note`);

  const opened = await openBranchThread(ctx, sessionKey, branch, {
    above: 'The conversation it was branched from carries on in its own thread, still working on that prompt.',
  });
  if ('error' in opened) return opened;

  try {
    await sendFormatted(
      ctx.api,
      ctx.chat!.id,
      youLine(describeMessage(message), MARKER_PROMPT_LEN),
      { message_thread_id: opened.threadId },
    );
  } catch (err) {
    console.warn('[Branch] Could not post the You line:', err instanceof Error ? err.message : err);
  }
  return { threadId: opened.threadId, threadKey: opened.threadKey, name: opened.name, link: opened.link };
}

/** Branches being reopened, so a second tap meanwhile doesn't open a second thread. */
const reopening = new Set<string>();

/**
 * 🌱 Reopen branch, on a message that linked to a branch whose thread was
 * deleted (branch-links.ts): a new thread carries on the conversation that
 * thread was in when it went, and the button links to it from then on.
 *
 * The deleted thread's history entry still names that conversation, since
 * letting a thread go keeps it for /resume. The new thread starts with the
 * settings of the thread the message is in, as the branch first did.
 */
async function onReopen(ctx: Context, linkId: string | undefined): Promise<void> {
  const link = linkId ? getBranchLink(linkId) : undefined;
  if (!link || !linkId) {
    await ctx.answerCallbackQuery({ text: "That branch can't be reopened any more." });
    return;
  }
  if (!link.gone) {
    await ctx.answerCallbackQuery({ text: 'That branch is open already.' });
    return;
  }
  if (!isThreadForgotten(link.threadKey)) {
    await ctx.answerCallbackQuery({ text: 'That branch was restored in the web app. It goes on there.', show_alert: true });
    return;
  }
  if (!canBranchToThread(ctx)) {
    await ctx.answerCallbackQuery({ text: 'Reopening a branch needs threads, which are off for this bot.' });
    return;
  }
  // By thread, since the message tapped and its confirmation both offer the same branch.
  if (reopening.has(link.threadKey)) {
    await ctx.answerCallbackQuery({ text: 'Reopening it…' });
    return;
  }
  const goneKey = link.threadKey;
  reopening.add(goneKey);
  try {
    await reopenBranch(ctx, link);
  } finally {
    reopening.delete(goneKey);
  }
}

async function reopenBranch(ctx: Context, link: BranchLink): Promise<void> {
  const entry = sessionHistory.getLastResumableSession(link.threadKey);
  const claudeSessionId = entry?.claudeSessionId;
  if (!entry || !claudeSessionId) {
    await ctx.answerCallbackQuery({ text: 'There was no conversation in that branch to reopen.' });
    return;
  }
  const file = sessionJsonlPath(entry.projectPath, claudeSessionId);
  if (!fs.existsSync(entry.projectPath) || !fs.existsSync(file)) {
    await ctx.answerCallbackQuery({ text: "That branch's transcript is gone from disk.", show_alert: true });
    return;
  }
  if (isSessionOpenElsewhere(claudeSessionId)) {
    await ctx.answerCallbackQuery({
      text: "That branch's conversation is open in another Claude Code session. It's in /resume.",
      show_alert: true,
    });
    return;
  }

  const name = branchThreadName(entry.topic, entry.projectPath);
  let threadId: number;
  try {
    threadId = await openThreadBeside(ctx.api, link.originKey, link.chatId, name);
  } catch (err) {
    console.error('[Branch] createForumTopic for a reopen failed:', sanitizeError(err));
    await ctx.answerCallbackQuery({ text: 'Could not open a new thread.' });
    return;
  }
  const threadKey = buildSessionKey(link.chatId, threadId);
  adoptThread(threadKey, name, BRANCH_THREAD_PREFIX);
  userPreferences.copyScope(link.originKey, threadKey);
  sessionManager.setWorkingDirectory(threadKey, entry.projectPath);
  sessionManager.setClaudeSessionId(threadKey, claudeSessionId, entry.ownerProvider);
  restoreTopic(threadKey, entry.topic);

  const threadCtx = buildSyntheticCtx({ api: ctx.api, sessionKey: threadKey, syntheticText: '' });
  await postMarker(
    threadCtx,
    threadKey,
    buildReopenedMarker({ projectPath: entry.projectPath, topic: getSessionTopic(threadKey), jsonl: readOrEmpty(file) }),
    { claudeSessionId, projectPath: entry.projectPath, lineCount: countJsonlLines(file) },
  );

  const goneKey = link.threadKey;
  const moved = moveBranchLinks(goneKey, threadKey);
  console.log(`[Branch] Reopened ${goneKey} as ${threadKey}, conversation ${claudeSessionId}`);
  const url = threadLink(ctx, threadId);
  // The tap can't open the thread itself: Telegram refuses a thread link as
  // the answer to a button (URL_INVALID, tried 2026-12-05). The Open button
  // the messages get below does.
  await ctx.answerCallbackQuery({ text: url ? 'Reopened in a new thread. Tap Open to go there.' : 'Reopened in a new thread.' });
  // Every message that offered to reopen it links to the new thread.
  for (const each of moved) {
    try {
      await ctx.api.editMessageReplyMarkup(each.chatId, each.messageId, {
        reply_markup: url ? openKeyboard(each.keep, name, url) : { inline_keyboard: each.keep },
      });
    } catch (err) {
      console.warn('[Branch] Could not link the reopened branch:', sanitizeError(err));
    }
  }
}

function readOrEmpty(file: string): string {
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return '';
  }
}

async function onCancel(ctx: Context): Promise<void> {
  await ctx.answerCallbackQuery({ text: 'Cancelled.' });
  try {
    await ctx.editMessageText('🌱 Branch cancelled.');
  } catch { /* ignore */ }
}

// ── Target-side accept / decline ─────────────────────────────────────────

/**
 * Show the "branch received" prompt in the target bot when a pending branch
 * exists for this user. Called from message.handler before normal message
 * handling. Returns true if a branch was offered (and the caller should drop
 * the incoming message), false otherwise.
 */
export async function offerPendingBranchIfAny(ctx: Context): Promise<boolean> {
  const userId = ctx.from?.id;
  if (!userId) return false;
  const branch = getPendingBranch(BOT_ID, userId);
  if (!branch) return false;

  const offer = buildBranchOffer(branch, 'lazy');
  await replyFormatted(ctx, offer.text, { reply_markup: offer.keyboard });
  markBranchOffered(BOT_ID, userId);
  return true;
}

async function onAccept(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  const userId = ctx.from?.id;
  if (!keyInfo || !userId) {
    await ctx.answerCallbackQuery({ text: 'No active chat.' });
    return;
  }
  const branch = getPendingBranch(BOT_ID, userId);
  if (!branch) {
    await ctx.answerCallbackQuery({ text: 'No pending branch.' });
    try { await ctx.editMessageText('No pending branch to accept.'); } catch { /* ignore */ }
    return;
  }

  const loaded = await loadBranch(ctx, keyInfo.sessionKey, branch);
  removePendingBranch(BOT_ID, userId);
  if (loaded && branch.prompt) startOn(ctx, branch.prompt);
  await ctx.answerCallbackQuery({ text: loaded ? 'Branch loaded.' : 'Could not load the branch.' });
}

async function onDecline(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) {
    await ctx.answerCallbackQuery({ text: 'No active chat.' });
    return;
  }
  removePendingBranch(BOT_ID, userId);
  await ctx.answerCallbackQuery({ text: 'Branch discarded.' });
  try {
    await ctx.editMessageText('❌ Branch discarded. Send a message to continue your current conversation.');
  } catch { /* ignore */ }
}

/**
 * Slash-command equivalents of the inline buttons. Useful if the inline
 * keyboard is missing (e.g. user scrolled away in a busy chat) or for power
 * users who'd rather type. Both shape the response the same as the buttons.
 */
/**
 * /branch [prompt] — alternative to tapping the 🌱 Branch button. Branches from
 * the current session state (the latest JSONL line): on a bot with threads
 * straight into a new thread, otherwise through the target picker. The branch
 * starts on the prompt at once; without one it waits for a message.
 *
 * Claude Code's own `/branch <name>` takes a name there, and its `/fork <prompt>`
 * the prompt. Here it's the prompt on purpose: that's what one types after it in
 * a chat, where the thread gets a name by itself.
 */
export async function handleBranchCommand(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  if (!keyInfo) return;

  const session = sessionManager.getSession(keyInfo.sessionKey);
  if (!session?.claudeSessionId) {
    await ctx.reply('No active conversation to branch. Send at least one message in this session first.');
    return;
  }

  const jsonlPath = sessionJsonlPath(session.workingDirectory, session.claudeSessionId);
  if (!fs.existsSync(jsonlPath)) {
    await ctx.reply('No transcript on disk yet — finish an assistant turn before branching.');
    return;
  }
  const raw = fs.readFileSync(jsonlPath, 'utf-8');
  const lines = raw.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const lineCount = lines.length;
  if (lineCount === 0) {
    await ctx.reply('Transcript is empty — nothing to branch.');
    return;
  }

  // Record a synthetic offset against the user's /branch message so the rest
  // of the flow can reuse the inline-button machinery unchanged. The
  // /branch command itself is the anchor message.
  const anchorMsgId = ctx.message?.message_id;
  if (!anchorMsgId) {
    await ctx.reply('Could not anchor branch — try the 🌱 button on a bot message instead.');
    return;
  }
  messageOffsets.record(keyInfo.sessionKey, anchorMsgId, {
    claudeSessionId: session.claudeSessionId,
    projectPath: session.workingDirectory,
    lineCount,
    conversationId: session.conversationId,
  });
  const offset = messageOffsets.lookup(keyInfo.sessionKey, anchorMsgId);
  if (offset && canBranchToThread(ctx)) {
    await branchIntoThread(ctx, keyInfo.sessionKey, offset, anchorMsgId, promptAfter(BRANCH_COMMAND, ctx.message!));
    return;
  }

  const projectLabel = path.basename(session.workingDirectory);

  const picker = buildTargetPicker(anchorMsgId);
  // As a reply, since that's where the tap finds the prompt (promptOfPicker).
  await journalOfUpdate(ctx.update).step('picker', async () => {
    await replyFormatted(
      ctx,
      new EntityText()
        .add('🌱 ').bold('Branch conversation').newline(2)
        .add('From the current state of ').bold(projectLabel).add(' — pick where to branch it:').newline(2)
        .add(picker.lines.join('\n'))
        .build(),
      {
        reply_parameters: { message_id: anchorMsgId },
        reply_markup: { inline_keyboard: picker.keyboard },
      },
    );
  });
}

/**
 * What the spun-off conversation is compacted around: the task, and that the
 * rest of the work stays with the conversation it came from.
 */
export function spinoffCompactFocus(task: string): string {
  return 'This conversation is being spun off into a new session for one task, which is the next message. '
    + 'Keep what that task needs: the decisions, constraints and knowledge of the code that bear on it. '
    + 'The original conversation carries on separately in the same working directory, with its own work '
    + 'and background tasks; mention those only as far as they affect this task, and as belonging to the '
    + 'other session, not this one. '
    + SHORT_REPLY_FOCUS
    + `The task: ${task}`;
}

/**
 * /spinoff <task> — split one task off into a conversation of its own. The
 * conversation as it stands (past a running turn, as "Ask in a branch" takes
 * it) goes into a new thread, is compacted there around the task, and the
 * task goes in as the first prompt. This thread carries on unchanged, so it
 * works mid-turn: it's registered ahead of sequentialize, and the new thread
 * has a queue of its own.
 *
 * Unlike a /branch <prompt>, which takes the whole conversation along, the
 * spinoff starts with only what its task needs.
 *
 * Sent as a reply to one of the bot's messages, it spins off from that point
 * instead, the way that message's 🌱 button branches: for a task planned before
 * a tangent the spinoff has no need of.
 *
 * The thread is named after the task, not the conversation it came from. A
 * thread's name is its topic's general half, which the topic summarizer keeps
 * from one message to the next, so the source's topic would name the thread
 * for good. Asked with no previous topic, it names the task's own area.
 *
 * One that a restart cuts off in here is run again (bot.ts), so what it does in
 * the chat is in steps.
 */
export async function handleSpinoffCommand(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  const message = ctx.message;
  if (!keyInfo || !message?.text) return;

  const prompt = promptAfter(SPINOFF_COMMAND, message);
  if (!prompt) {
    await ctx.reply(
      'Usage: /spinoff <task>\n\n'
      + 'Opens a new thread with this conversation compacted around the task, and starts on it there. '
      + 'This thread carries on as it is. Send it as a reply to one of my messages to spin off from that point.',
    );
    return;
  }
  const task = prompt.text;
  if (!canBranchToThread(ctx)) {
    await ctx.reply('A spinoff opens a new thread, and threads are off for this bot.');
    return;
  }

  // In a thread, a message that isn't a reply still carries the thread's
  // opening service message as its reply_to_message; that isn't a branch point.
  const repliedTo = message.reply_to_message?.forum_topic_created ? undefined : message.reply_to_message;
  const offset = repliedTo && messageOffsets.lookup(keyInfo.sessionKey, repliedTo.message_id);
  if (repliedTo && !offset) {
    await ctx.reply(
      "There's no branch point on that message. Reply to one of my replies to spin off from there, "
      + 'or send /spinoff without replying to spin off from where the conversation is now.',
    );
    return;
  }
  const cut = offset ? cutBranch(ctx, keyInfo.sessionKey, offset) : branchOfLatest(ctx, keyInfo.sessionKey);
  if ('error' in cut) {
    await ctx.reply(cut.error);
    return;
  }
  const { branch } = cut;
  const journal = journalOfUpdate(ctx.update);
  branch.topic = await topicFor(journal, task, branch);

  const opened = await journal.step('opened', () => openBranchThread(ctx, keyInfo.sessionKey, branch, {
    above: 'The conversation it was spun off from carries on in its own thread. '
      + 'This one is compacted around the task below first, then starts on it.',
  }));
  if ('error' in opened) {
    await ctx.reply(opened.error);
    return;
  }

  const taskLineId = await postPromptLine(ctx, journal, opened.threadId, task);

  const b = new EntityText().add('🌱 ').bold('Spun off into ');
  if (opened.link) b.link(opened.name, opened.link);
  else b.bold(opened.name);
  b.newline(2).italic('It compacts this conversation around the task, then starts on it. This thread carries on unchanged.');
  try {
    await journal.step('confirmed', async () => {
      const sent = await replyFormatted(ctx, b.build(), {
        reply_parameters: { message_id: message.message_id },
        ...(opened.link ? { reply_markup: openKeyboard([], opened.name, opened.link) } : {}),
      });
      recordBranchLink({
        chatId: message.chat.id,
        messageId: sent.message_id,
        originKey: keyInfo.sessionKey,
        threadKey: opened.threadKey,
        keep: [],
      });
    });
  } catch (err) {
    console.warn('[Spinoff] Could not confirm:', sanitizeError(err));
  }

  // The compact and then the task, each as if typed in the new thread. The task
  // under the You line, or the thread's first message when that line didn't go up.
  const compact = `/compact ${spinoffCompactFocus(task)}`;
  void replayIntoThread(ctx.update, opened.threadId, {
    text: compact,
    entities: [{ type: 'bot_command', offset: 0, length: '/compact'.length }],
  }, {
    ...prompt,
    message_id: taskLineId ?? opened.threadId,
  }).catch((err: unknown) => {
    console.error(`[Spinoff] Starting the spinoff in thread ${opened.threadId} failed:`, sanitizeError(err));
  });
}

export async function handleBranchAcceptCommand(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  const userId = ctx.from?.id;
  if (!keyInfo || !userId) return;
  const branch = getPendingBranch(BOT_ID, userId);
  if (!branch) {
    await ctx.reply('There is no pending branch to accept.');
    return;
  }
  await loadBranch(ctx, keyInfo.sessionKey, branch);
  removePendingBranch(BOT_ID, userId);
}

export async function handleBranchDeclineCommand(ctx: Context): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId) return;
  if (!getPendingBranch(BOT_ID, userId)) {
    await ctx.reply('There is no pending branch to decline.');
    return;
  }
  removePendingBranch(BOT_ID, userId);
  await ctx.reply('❌ Branch discarded.');
}

/**
 * Take a pending branch, write the truncated JSONL to a fresh session file in
 * the source project's Claude Code dir, and point this bot's session at it.
 * If the project we're branching into is different from the current one, the
 * session-manager call mints a fresh conversation in the new cwd; if it's
 * the same project, we still want a fresh conversation so we don't tack the
 * old transcript onto whatever's already loaded.
 *
 * `marker` rewords the banner for a caller whose branch doesn't come from the
 * chat above it — /tree branches from any point, not the message you tapped.
 *
 * False when it couldn't be loaded, which the chat has been told by then.
 */
export async function loadBranch(
  ctx: Context,
  sessionKey: string,
  branch: PendingBranch,
  marker?: BranchMarkerOptions,
): Promise<boolean> {
  // Generate a fresh sessionId for this bot's copy of the transcript. We
  // rewrite the `sessionId` field in each record so the file is internally
  // consistent — Claude Code stamps the original session's id into every
  // record, and a resume can get confused if the filename and contents
  // disagree.
  const newSessionId = crypto.randomUUID();
  const rewritten = rewriteJsonlSessionId(branch.jsonl, newSessionId);

  const targetPath = sessionJsonlPath(branch.projectPath, newSessionId);
  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, rewritten, { mode: 0o600 });
  } catch (err) {
    console.error('[Branch] Failed to write target JSONL:', err);
    await ctx.reply('❌ Failed to load branch: could not write transcript to disk.');
    return false;
  }

  // The branch point, for the 🌱 Branch button on the done message below.
  // Counted before the session points at the file: from then on the next
  // turn appends to it.
  const loadedLineCount = countJsonlLines(targetPath);

  // Reset this bot's session to the branched project + transcript. Calling
  // setWorkingDirectory mints a fresh conversation; if the project matches
  // an existing session, we still want a clean slate, so we follow up with
  // startNewConversation when needed.
  const existing = sessionManager.getSession(sessionKey);
  if (existing && existing.workingDirectory === branch.projectPath) {
    sessionManager.startNewConversation(sessionKey);
  } else {
    sessionManager.setWorkingDirectory(sessionKey, branch.projectPath);
  }
  sessionManager.setClaudeSessionId(sessionKey, newSessionId);

  // Sever any live process bound to the old session. A long-lived
  // `claude` process is reused as long as its cwd is unchanged (see
  // PtyProvider._getOrCreateSession) — so a same-project branch would otherwise
  // keep serving the pre-branch session and silently ignore the branch we just
  // loaded. Tearing it down (exactly what /clear does) forces the next turn to
  // respawn with `--resume <newSessionId>` onto the branched transcript. Order
  // matters: this must run AFTER setClaudeSessionId, since clearConversation
  // leaves sessionManager's session id untouched — only the live process and
  // in-memory provider state are dropped.
  clearConversation(sessionKey);

  // Restore the source topic, for the status line and the thread name.
  //
  // Even with no topic to restore: the one in memory is the conversation this
  // chat just left, and a branch that arrives without a topic — from a chat
  // that had none, or from /tree, where no history may name the point — would
  // otherwise carry it on. Restoring none falls back to the title Claude Code
  // gave the transcript.
  restoreTopic(sessionKey, branch.topic);

  await postMarker(ctx, sessionKey, buildBranchMarker(branch, marker), {
    claudeSessionId: newSessionId,
    projectPath: branch.projectPath,
    lineCount: loadedLineCount,
  });
  return true;
}

/**
 * Put a banner where the chat switched conversations — over the message whose
 * button made the switch, or as a reply to the command that did — and anchor
 * its 🌱 Branch button at `point`.
 *
 * The banner is where the new conversation starts in this chat, so it branches
 * that point: sending it to another bot, or branching it again here, doesn't
 * mean scrolling back to the message it was first taken from. Like that
 * message's button, it branches the transcript as it was at that point, whatever
 * the conversation has done since. Its 🌳 button opens the tree the
 * conversation is part of.
 *
 * A marker Telegram won't format still has to land in plain text: left
 * unedited, the message would go on offering the buttons that made the switch.
 * The send helpers retry it unformatted.
 */
export async function postMarker(
  ctx: Context,
  sessionKey: string,
  marker: EntityMessage,
  point: { claudeSessionId: string; projectPath: string; lineCount: number },
): Promise<void> {
  try {
    let anchorId: number | undefined;
    if (ctx.callbackQuery) {
      await editCallbackMessage(ctx, marker, { reply_markup: BRANCH_MARKER_KEYBOARD });
      anchorId = ctx.callbackQuery.message?.message_id;
    } else {
      const sent = await replyFormatted(ctx, marker, { reply_markup: BRANCH_MARKER_KEYBOARD });
      anchorId = sent.message_id;
    }
    if (anchorId) {
      messageOffsets.record(sessionKey, anchorId, {
        ...point,
        conversationId: sessionManager.getSession(sessionKey)?.conversationId,
      });
    }
  } catch { /* ignore */ }
}

/** A line heavy enough to read as a break in the chat, short enough for a phone. */
const MARKER_RULE = '━'.repeat(16);

/**
 * How long the prompt a branch picks up after can run before the banner shows
 * only its start and its end: as long as /prompts and the status line let one
 * run. The longest reply a banner holds still fits in the message with it.
 */
const MARKER_PROMPT_LEN = 300;

/**
 * How much of the reply a branch picks up after its marker holds. Telegram caps
 * a message at 4096 characters, and the rest of the banner has to fit too.
 */
const MARKER_REPLY_LEN = 3000;

/** What a switch left above the banner, when it wasn't the conversation branched from. */
export const LEFT_ABOVE = "What's above is the conversation you were in — it's in /resume.";

export interface BranchMarkerOptions {
  /** What the closing line says went where — the conversation above the banner. */
  above?: string;
}

/**
 * The message a loaded branch leaves in its chat: a banner where
 * one conversation ends and another begins.
 *
 * Scrolled back through, the messages on either side of it would otherwise
 * read as one thread — and for a branch taken in the same chat, the messages
 * just above even carry on past the point the branch starts from. So it says
 * outright that a new conversation starts here, shows the exchange it picks
 * up after, and says where the conversation above went.
 *
 * The reply goes in whole, collapsed. A branch to another bot would otherwise
 * leave it in the other bot's chat, and a branch taken here would leave the
 * last reply above your next message one the branch never had.
 */
export function buildBranchMarker(branch: PendingBranch, opts: BranchMarkerOptions = {}): EntityMessage {
  const isBranch = branch.fromBotId === BOT_ID;
  return buildMarker({
    title: isBranch ? '🌱 New branch' : `🌱 Branched from ${branch.fromBotName}`,
    name: sessionDisplayName({ projectName: path.basename(branch.projectPath), topic: branch.topic }),
    lead: 'A new conversation starts here.',
    after: 'It picks up after:',
    exchange: lastExchangeIn(branch.jsonl),
    above: opts.above ?? (isBranch
      ? "What's above is the conversation you branched from — it's in /resume."
      : "What's above is this bot's previous conversation — it's in /resume."),
  });
}

/**
 * The banner for going back to a branch that already exists: the same break
 * in the chat as a branch's, except the conversation below it isn't new — it
 * carries on from the exchange shown.
 */
export function buildBackOnBranchMarker(branch: { projectPath: string; topic?: string; jsonl: string }): EntityMessage {
  return buildMarker({
    title: '↪️ Back on a branch',
    name: sessionDisplayName({ projectName: path.basename(branch.projectPath), topic: branch.topic }),
    lead: "You're back on an earlier branch.",
    after: 'It carries on from:',
    exchange: lastExchangeIn(branch.jsonl),
    above: LEFT_ABOVE,
  });
}

/** The banner in a branch's new thread, after its old thread was deleted and the branch reopened. */
export function buildReopenedMarker(branch: { projectPath: string; topic?: string; jsonl: string }): EntityMessage {
  return buildMarker({
    title: '🌱 Branch reopened',
    name: sessionDisplayName({ projectName: path.basename(branch.projectPath), topic: branch.topic }),
    lead: "This branch's thread was deleted, so it carries on here.",
    after: 'It carries on from:',
    exchange: lastExchangeIn(branch.jsonl),
    above: 'The conversation it was branched from carries on in its own thread.',
  });
}

function buildMarker(parts: {
  title: string;
  name: string;
  lead: string;
  after: string;
  exchange?: RecapExchange;
  above: string;
}): EntityMessage {
  const { title, name, lead, after, exchange, above } = parts;
  return joinMessages([
    plain(MARKER_RULE),
    new EntityText().bold(title).build(),
    plain(MARKER_RULE),
    plain(name),
    plain(''),
    ...(exchange
      ? [
          plain(`${lead} ${after}`),
          youLine(exchange.user, MARKER_PROMPT_LEN),
          ...replyQuote(exchange.assistant),
        ]
      : [plain(lead)]),
    plain(''),
    new EntityText().italic(above).build(),
  ], '\n');
}

/** `You: <prompt>`, the prompt on one line: how a banner or a node names what was asked. */
export function youLine(user: string, max: number): EntityMessage {
  return new EntityText().bold('You:').add(` ${promptLine(user, max)}`).build();
}

/**
 * The prompt of an exchange, on one line: cleaned the way promptLabel cleans
 * one — a paste's text without its tags, an upload's caption, the words
 * written under a quote — or as the log has it when it was a command. Whole
 * up to `max` characters, past that by its start and its end.
 */
export function promptLine(user: string, max: number): string {
  return cutLabel(promptLabel(user) ?? user.replace(/\s+/g, ' ').trim(), max);
}

/**
 * The first `end` UTF-16 units of `text`, one fewer when the cut would fall
 * inside an emoji. Half a surrogate pair is not valid text, and Telegram
 * rejects a message carrying one.
 */
function sliceWhole(text: string, end: number): string {
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

/**
 * The reply as a collapsed quote. A quote holds plain text only, so markdown
 * markers go rather than show up as stray asterisks, backticks and hashes. A
 * reply longer than `max` is cut at a line or word, followed by `rest` — by
 * default, naming /history, which shows the reply whole, formatted. One message
 * per line of the result.
 */
export function replyQuote(
  reply: string,
  max: number = MARKER_REPLY_LEN,
  rest: string | null = 'The rest of the reply is in /history.',
): EntityMessage[] {
  const text = reply
    .replace(/^\s*```.*$/gm, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const collapsed = (body: string) => new EntityText().quote(body, true).build();
  if (text.length <= max) return [collapsed(text)];

  const cut = sliceWhole(text, max);
  const end = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf(' '));
  return [
    collapsed(`${(end > 0 ? cut.slice(0, end) : cut).trimEnd()} …`),
    ...(rest ? [plain(rest)] : []),
  ];
}

/**
 * Proactively DM the branch offer to the user as soon as it lands, without
 * waiting for them to type something into the target bot.
 *
 * Implementation: poll the mtime of pending-branches-<botId>.json every few
 * seconds. On change (and once at startup), scan for entries where
 * `offered` is unset and the userId is allowed (`.env` or the roster). For each, try
 * bot.api.sendMessage(userId, …) — in a Telegram DM, chat_id == user_id,
 * so this hits the user's existing conversation with this bot. On success,
 * stamp `offered: true` so we don't re-send on the next file change.
 *
 * If the send fails (user has never DM'd this bot — "chat not found"),
 * leave the entry unoffered and let the lazy in-message path handle it
 * whenever the user does message the bot.
 */
export function startPendingBranchWatcher(bot: Bot): void {
  const filePath = pendingBranchesPathFor(BOT_ID);
  let lastMtimeMs = 0;
  let scanInFlight = false;

  const tick = async (): Promise<void> => {
    if (scanInFlight) return;
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      return; // file doesn't exist yet — nothing to do
    }
    if (mtimeMs === lastMtimeMs) return;
    lastMtimeMs = mtimeMs;

    scanInFlight = true;
    try {
      await scanAndOffer(bot);
    } finally {
      scanInFlight = false;
    }
  };

  // Startup scan: there may already be unoffered branches waiting from a
  // crash/restart while a branch was sitting unsent.
  void tick();

  setInterval(() => { void tick(); }, 2_000).unref();
}

async function scanAndOffer(bot: Bot): Promise<void> {
  const entries = listPendingBranches(BOT_ID);
  for (const [userIdStr, branch] of Object.entries(entries)) {
    if (branch.offered) continue;
    const userId = Number.parseInt(userIdStr, 10);
    if (!Number.isFinite(userId)) continue;
    if (!isAllowedUser(userId)) continue;

    const offer = buildBranchOffer(branch, 'proactive');
    try {
      await sendFormatted(bot.api, userId, offer.text, { reply_markup: offer.keyboard });
      markBranchOffered(BOT_ID, userId);
    } catch (err) {
      // 403 "bot can't initiate conversation with a user" / "chat not found"
      // is expected when the user has never DM'd this bot. Leave the branch
      // unoffered so the lazy in-message path picks it up next time the
      // user messages this bot.
      const msg = err instanceof Error ? err.message : String(err);
      console.debug(`[Branch] Proactive offer to ${userIdStr} failed (will retry via lazy path): ${msg}`);
    }
  }
}
