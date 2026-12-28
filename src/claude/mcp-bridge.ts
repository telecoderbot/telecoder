/**
 * IPC handlers that bridge the standalone MCP subprocess back into the main
 * bot process. The MCP subprocess (src/bin/mcp-server.ts) handles tool
 * registrations and JSON-RPC stdio with claude; the tool implementations that
 * need bot-side context (Telegram API, session state, …) POST to the loopback
 * IPC server, which dispatches to handlers registered here.
 *
 * All imports of bot/handlers/* are lazy to avoid circular dependencies:
 *   bot/handlers/command.handler → providers/provider-router → providers/claude-provider
 *     → claude/pty-provider → claude/mcp-bridge → (here)
 * Eager imports of command.handler would close the loop and TypeScript would
 * resolve some of the exports to `undefined` at module load.
 *
 * Side-effect module: importing it registers the handlers. PtyProvider does so
 * at module load so the IPC server has them ready before any MCP request
 * arrives.
 *
 * A call still open when the bot restarts comes in again, to the bot after it,
 * and its handler runs from the top. What must not happen twice is a step in
 * the call's journal (journal.ts).
 */

import * as fs from 'fs';
import * as path from 'path';
import { InputFile, type Context } from 'grammy';
import { registerIpcHandler, type ActiveTurn } from './ipc-server.js';
import { settleBeforePost } from './monitor-relay.js';
import { sessionManager } from './session-manager.js';
import { getWorkspaceRoot, isPathWithinRoot } from '../utils/workspace-guard.js';
import { resolveSendablePath, sendableRefusalMessage } from '../bot/file-access.js';
import { ask, timeLeft, type OpenQuestion } from './ask.js';
import {
  buildAskUserMessageText,
  buildAskUserKeyboard,
  buildAskUserExpiredNote,
  answerOrHangUp,
  questionTimeoutMinutes,
  questionTimeoutMs,
} from './ask-user.js';
import { resolveAskUserArgs, runAskUserForm } from './ask-user-form.js';
import { createPendingPoll, withdrawPendingPoll } from './poll-user.js';
import { scheduler } from './scheduler.js';
import { flushTurnProse } from './turn-prose-flush.js';
import { isOnlyInApp } from '../telegram/own-threads.js';
import { parseSessionKey } from '../utils/session-key.js';
import { parseSecretRequest, requestSecret } from './secret-request.js';

const TELEGRAM_MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB

function getTelegramCtx(options: unknown): Context | undefined {
  if (!options || typeof options !== 'object') return undefined;
  const ctx = (options as { telegramCtx?: unknown }).telegramCtx;
  if (!ctx || typeof ctx !== 'object') return undefined;
  return ctx as Context;
}

/**
 * Ready the chat for something a tool is about to post. In a turn claude
 * started itself, that means sending what the turn has written so far and
 * sealing the background card, so what the turn writes around the post stays
 * in order.
 */
async function beforePosting(turn: ActiveTurn): Promise<void> {
  if (turn.selfStarted) await settleBeforePost(turn.sessionKey);
}

// ── /mcp/set_topic ───────────────────────────────────────────────────
registerIpcHandler('/mcp/set_topic', async (turn, body) => {
  const topic = String(body.topic ?? '').trim();

  // Topic now lives in the status line, not the Telegram bot name, so
  // setSessionTopic is the only thing we do here — no setMyName call.
  // (The persisted topic survives restarts and is what the status-line
  // renderer reads.)
  const { setSessionTopic } = await import('../bot/handlers/command.handler.js');
  setSessionTopic(turn.sessionKey, topic);

  return {
    success: true,
    message: topic ? `Topic set to "${topic}".` : 'Topic cleared.',
  };
});

// ── /mcp/ask_user ────────────────────────────────────────────────────
// Long-polling IPC handler: posts the question and returns once it is answered,
// with a tap or with a message in the user's own words, which can be after a
// restart of the bot (ask.ts). Without an answer within QUESTION_TIMEOUT_MINUTES
// claude is told so, and when claude cancels the call the question is closed.
registerIpcHandler('/mcp/ask_user', async (turn, body, signal, journal) => {
  const context = typeof body.context === 'string' ? body.context : undefined;
  const asked = resolveAskUserArgs(body);
  if (typeof asked === 'string') return { success: false, message: asked };

  const ctx = getTelegramCtx(turn.options as unknown);
  if (!ctx?.chat?.id) {
    return { success: false, message: 'Error: no Telegram context available to ask the user.' };
  }

  const { sessionKey } = turn;
  const chatId = ctx.chat.id;
  // From the session key, not `ctx.message` — a turn started by a tapped
  // button carries a callback-query context with no `message`, which would
  // silently drop the thread and post the question into General.
  const threadId = parseSessionKey(sessionKey).threadId;

  // Imported lazily to keep this module's eager graph minimal — it is loaded
  // from pty-provider at module scope, so every eager edge here is a chance to
  // close a cycle back through it.
  const { messageSender } = await import('../telegram/message-sender.js');
  // Tell the streaming UI a question is on screen, so the final answer is
  // posted below it rather than edited into the bubble above it, and the
  // status line says we're blocked on the user.
  const posted = () => messageSender.noteQuestionPosted(ctx, sessionKey);
  const settled = () => messageSender.noteQuestionAnswered(ctx, sessionKey);

  if (asked.form) {
    const message = await runAskUserForm({
      api: ctx.api,
      chatId,
      threadId,
      sessionKey,
      questions: asked.form,
      context,
      signal,
      journal,
      beforePost: () => sayWhatLedUpToIt(turn, ctx),
      onPosted: posted,
      onSettled: settled,
    });
    if (message === 'cancelled') return stopForCancelledQuestion(sessionKey);
    return message === null ? withdrawnAnswer() : { success: true, message };
  }

  const { question, options } = asked;
  const answer = await ask(ctx.api, journal, {
    sessionKey,
    labels: options.map((o) => o.label),
    cancellable: true,
    takesText: true,
    expiredNote: buildAskUserExpiredNote(),
    signal,
    post: async (id) => {
      await sayWhatLedUpToIt(turn, ctx);
      const text = buildAskUserMessageText(question, options, context);
      // Plain text (no parse_mode): model-supplied question/context/label/
      // description text can contain stray underscores, asterisks, or backticks
      // (e.g. URL params like `f_WT=2`) that break legacy Markdown parsing —
      // Telegram returns 400, grammy throws, the IPC server returns 500, and the
      // model just sees the tool fail. The bold on labels was a nice-to-have; the
      // body lists every option in full, keyed by the letter on its button.
      const sent = await ctx.api.sendMessage(chatId, text, {
        reply_markup: { inline_keyboard: buildAskUserKeyboard(id, options) },
        ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
      });
      return { chatId, messageId: sent.message_id, text };
    },
    posted,
    settled,
  });

  if (answer === 'hung-up') return withdrawnAnswer();
  if (!answer) {
    return {
      success: true,
      message: `User did not respond within ${questionTimeoutMinutes()} minutes. Proceed using your best judgment or ask again.`,
    };
  }
  if (answer.cancelled) return stopForCancelledQuestion(sessionKey);
  if (answer.typed) return { success: true, message: `User answered in their own words: ${answer.label}` };
  return { success: true, message: `User selected: ${answer.label}` };
});

/**
 * Send what the turn has written so far, ahead of the question it leads up to.
 *
 * A turn's prose stays in the JSONL log until its end, so anything the model
 * wrote to set up a question is still undelivered when it asks. The provider
 * strips it from the end-of-turn text, so it isn't shown twice. A turn claude
 * started itself has its prose sent by the monitor relay instead, which
 * beforePosting has it do now.
 */
async function sayWhatLedUpToIt(turn: ActiveTurn, ctx: Context): Promise<void> {
  await beforePosting(turn);
  const { journal } = turn.options;
  if (turn.selfStarted || !journal) return;
  const { messageSender } = await import('../telegram/message-sender.js');
  await flushTurnProse(turn.sessionKey, journal, ctx, messageSender);
}

/**
 * The user tapped Cancel under a question: stop the turn, as Esc does at
 * Claude Code's own question dialog, so their next message is a new prompt
 * rather than an answer. Before the tool result goes back, or claude would
 * carry on with it before the stop lands. Messages queued behind the turn
 * are kept, unlike /cancel: they are what the user wants to say instead.
 *
 * Imported lazily: pty-provider loads this module at its own module scope.
 */
async function stopForCancelledQuestion(sessionKey: string): Promise<{ success: false; message: string }> {
  const { cancelRequest } = await import('./request-queue.js');
  if (!(await cancelRequest(sessionKey))) {
    const { getPtyProvider } = await import('../providers/claude-provider.js');
    getPtyProvider().interruptOwnTurn(sessionKey);
  }
  return {
    success: false,
    message: 'The user cancelled the question, which stops your turn. Wait for their next message.',
  };
}

/** What claude reads for a question it stopped waiting on, should the reply still reach it. */
function withdrawnAnswer(): { success: false; message: string } {
  return { success: false, message: 'The question was withdrawn before the user answered.' };
}

// ── /mcp/request_secret ──────────────────────────────────────────────
// Long-polls like ask_user: the user's answer is a message that
// captureSecretMessages takes out of the chat, or a sign-in code for the
// claude setup-token run the request starts. Hanging up (claude cancelled the
// call, or its pty went away) withdraws the request, so the next message the
// user sends isn't taken for a secret nobody is waiting on.
registerIpcHandler('/mcp/request_secret', async (turn, body, signal, journal) => {
  const req = parseSecretRequest(body);
  if (typeof req === 'string') return { success: false, message: req };

  const ctx = getTelegramCtx(turn.options as unknown);
  if (!ctx?.chat?.id) {
    return { success: false, message: 'Error: no Telegram context available to ask the user.' };
  }

  const { messageSender } = await import('../telegram/message-sender.js');
  return requestSecret(ctx, turn.sessionKey, req, signal, {
    journal,
    beforePost: () => sayWhatLedUpToIt(turn, ctx),
    onPosted: () => messageSender.noteQuestionPosted(ctx, turn.sessionKey),
    onSettled: () => messageSender.noteQuestionAnswered(ctx, turn.sessionKey),
  });
});

// ── /mcp/switch_project ──────────────────────────────────────────────
// Updates the session's working directory. PtyProvider's _getOrCreateSession
// detects the cwd mismatch on the next turn and respawns the pty in the new
// dir — so the switch is logically "happens on next query".
registerIpcHandler('/mcp/switch_project', async (turn, body) => {
  const projectName = String(body.project_name ?? '').trim();
  if (!projectName) {
    return { success: false, message: 'Error: project_name is required.' };
  }

  const workspaceRoot = getWorkspaceRoot();
  const targetPath = path.resolve(workspaceRoot, projectName);

  if (!isPathWithinRoot(workspaceRoot, targetPath)) {
    return { success: false, message: `Error: Path must be within workspace root: ${workspaceRoot}` };
  }

  if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isDirectory()) {
    return { success: false, message: `Error: Project not found: ${projectName}` };
  }

  sessionManager.setWorkingDirectory(turn.sessionKey, targetPath);

  // A new project is a new topic, as after /dir.
  const { clearTopic } = await import('../bot/handlers/command.handler.js');
  clearTopic(turn.sessionKey);

  return {
    success: true,
    message: `Switched to project: ${projectName} (${targetPath}). The new working directory will take effect on the next query.`,
  };
});

// ── /mcp/create_bot ──────────────────────────────────────────────────
// Offers the create-a-bot button in this turn's chat. The bot itself is
// adopted later, when Telegram reports it: see newbot.handler.ts.
registerIpcHandler('/mcp/create_bot', async (turn, body, _signal, journal) => {
  const projectName = String(body.project_name ?? '').trim();
  if (!projectName) return { success: false, message: 'Error: project_name is required.' };
  const ctx = getTelegramCtx(turn.options as unknown);
  if (!ctx) return { success: false, message: 'Error: no Telegram chat for this turn.' };
  const { offerNewBotForSession } = await import('../bot/handlers/newbot.handler.js');
  const result = await journal.step('offered', () => offerNewBotForSession(ctx.api, turn.sessionKey, projectName));
  return { success: result.ok, message: result.message };
});

// ── /mcp/send_file ───────────────────────────────────────────────────
// Sends a file from the bot's filesystem to the user via Telegram, under the
// same rules as /file (bot/file-access.ts) plus /tmp, routed through IPC so
// the MCP subprocess can stay out of process.
registerIpcHandler('/mcp/send_file', async (turn, body, _signal, journal) => {
  const filePath = String(body.file_path ?? '');
  const caption = typeof body.caption === 'string' && body.caption.length > 0 ? body.caption : undefined;

  const session = sessionManager.getSession(turn.sessionKey);
  if (!session) {
    return { success: false, message: 'Error: No active session.' };
  }

  const ctx = getTelegramCtx(turn.options as unknown);
  if (!ctx) {
    return { success: false, message: 'Error: No Telegram context for this turn.' };
  }

  // The credential denylist for everyone, the chat's project for a guest, the
  // workspace for an admin — judged by who sent the message this turn answers
  // — and /tmp for files claude made to send.
  const resolved = resolveSendablePath(filePath, session.workingDirectory, ctx.from?.id);
  if (!resolved.ok) {
    if (resolved.reason === 'sensitive') {
      console.log(`[MCP] send_file REFUSED credential path for user:${ctx.from?.id ?? 'unknown'}`);
    }
    return { success: false, message: sendableRefusalMessage(resolved.reason, filePath, resolved.root) };
  }
  const resolvedPath = resolved.path;
  const stat = fs.statSync(resolvedPath);
  if (stat.size > TELEGRAM_MAX_FILE_SIZE) {
    const sizeMB = (stat.size / (1024 * 1024)).toFixed(1);
    return { success: false, message: `Error: File too large (${sizeMB}MB). Telegram limit is 50MB.` };
  }

  const fileName = path.basename(resolvedPath);
  try {
    await journal.step('sent', async () => {
      const fileBuffer = fs.readFileSync(resolvedPath);
      const inputFile = new InputFile(fileBuffer, fileName);
      await beforePosting(turn);
      await ctx.replyWithDocument(inputFile, caption ? { caption } : undefined);
    });
  } catch (err) {
    return {
      success: false,
      message: `Error sending file: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const sizeMB = (stat.size / (1024 * 1024)).toFixed(2);
  const { chatId, threadId } = parseSessionKey(turn.sessionKey);
  if (isOnlyInApp(chatId, threadId)) {
    return {
      success: true,
      message: 'The user has this conversation open in TeleCoder\'s web app, which shows the name of a file and not the file itself. '
        + `Tell them where it is: ${resolvedPath}`,
    };
  }
  return {
    success: true,
    message: `File sent to user: ${fileName} (${sizeMB}MB)`,
  };
});

// ── /mcp/poll_user ───────────────────────────────────────────────────
// Telegram poll variant of ask_user. Non-anonymous (required for the bot
// to receive poll_answer events); resolves on the first vote so the agent
// loop doesn't hang. Multi-select snapshots whatever's selected when the
// first poll_answer arrives.
registerIpcHandler('/mcp/poll_user', async (turn, body, signal, journal) => {
  const question = String(body.question ?? '').trim();
  const rawOptions = Array.isArray(body.options) ? body.options : [];
  const options = rawOptions.filter((o): o is string => typeof o === 'string' && o.length > 0).slice(0, 10);
  const allowsMultiple = !!body.allows_multiple_answers;

  if (!question) return { success: false, message: 'Error: question is required.' };
  if (options.length < 2) return { success: false, message: 'Error: at least 2 options required.' };

  const ctx = getTelegramCtx(turn.options as unknown);
  if (!ctx?.chat?.id) {
    return { success: false, message: 'Error: no Telegram context available to ask the user.' };
  }

  // Session key, not `ctx.message` — see the note in the ask_user handler.
  const threadId = parseSessionKey(turn.sessionKey).threadId;
  const chatId = ctx.chat.id;
  if (isOnlyInApp(chatId, threadId)) {
    return { success: false, message: 'Error: the user has this conversation open in TeleCoder\'s web app, which has no polls. Ask with telecoder_ask_user instead.' };
  }
  const { messageSender } = await import('../telegram/message-sender.js');
  const asked = journal.get('question') !== undefined;
  const poll = await journal.step<OpenQuestion>('question', async () => {
    await sayWhatLedUpToIt(turn, ctx);
    const sent = await ctx.api.sendPoll(chatId, question, options.map((o) => ({ text: o })), {
      is_anonymous: false,
      allows_multiple_answers: allowsMultiple,
      ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
    });
    const askedAt = Date.now();
    return {
      kind: 'poll',
      id: sent.poll.id,
      sessionKey: turn.sessionKey,
      chatId: sent.chat.id,
      messageId: sent.message_id,
      text: question,
      askedAt,
      until: askedAt + questionTimeoutMs(),
    };
  });

  const vote = createPendingPoll(poll.id, options, allowsMultiple, turn.sessionKey, timeLeft(poll), poll.askedAt);
  if (!asked) await messageSender.noteQuestionPosted(ctx, turn.sessionKey);
  const answer = await journal.wait('answer', () => answerOrHangUp(vote, signal));
  withdrawPendingPoll(poll.id);
  await messageSender.noteQuestionAnswered(ctx, turn.sessionKey);

  if (!answer || answer === 'hung-up') {
    // Close the poll: nothing is counting votes any more, and an open one
    // still invites them. A stopped poll shows its final results instead.
    try {
      await ctx.api.stopPoll(poll.chatId, poll.messageId);
    } catch {
      // Cosmetic — the agent gets its answer either way.
    }
    if (answer) return withdrawnAnswer();
    return {
      success: true,
      message: `No one voted within ${questionTimeoutMinutes()} minutes. Proceed using your best judgment.`,
    };
  }
  if (answer.labels.length === 0) {
    return { success: true, message: 'Vote received but no options recorded.' };
  }
  if (answer.labels.length === 1) {
    return { success: true, message: `User selected: ${answer.labels[0]}` };
  }
  return { success: true, message: `User selected: ${answer.labels.join(', ')}` };
});

// ── /mcp/schedule_loop ───────────────────────────────────────────────
// Claude-initiated interval scheduling. Same scheduler as the Telegram-side
// /loop command — only the entrypoint differs, so caps and persistence
// are uniformly enforced regardless of who created the schedule.
registerIpcHandler('/mcp/schedule_loop', async (turn, body, _signal, journal) => {
  const prompt = String(body.prompt ?? '').trim();
  const intervalSeconds = typeof body.interval_seconds === 'number' ? body.interval_seconds : 0;
  const maxRuns = typeof body.max_runs === 'number' ? body.max_runs : undefined;
  const label = typeof body.label === 'string' ? body.label : undefined;

  if (!prompt) return { success: false, message: 'Error: prompt is required.' };
  if (intervalSeconds < 60) return { success: false, message: 'Error: interval_seconds must be at least 60.' };

  const session = sessionManager.getSession(turn.sessionKey);
  if (!session) {
    return { success: false, message: 'Error: no session bound to this chat — schedule cannot be created.' };
  }

  try {
    const created = await journal.step('created', () => scheduler.createSchedule({
      sessionKey: turn.sessionKey,
      cwd: session.workingDirectory,
      claudeSessionId: session.claudeSessionId,
      prompt,
      label,
      maxRuns,
      kind: 'interval',
      intervalMs: intervalSeconds * 1000,
    }));
    const nextFire = scheduler.nextFireAt(created.id);
    const nextLine = nextFire ? ` Next fire: ${new Date(nextFire).toLocaleString()}.` : '';
    return {
      success: true,
      message: `Schedule created (id=${created.id}). Will fire every ${intervalSeconds}s, up to ${created.maxRuns} times.${nextLine}`,
    };
  } catch (err) {
    return { success: false, message: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
});

// ── /mcp/schedule_cron ───────────────────────────────────────────────
registerIpcHandler('/mcp/schedule_cron', async (turn, body, _signal, journal) => {
  const prompt = String(body.prompt ?? '').trim();
  const cronExpression = String(body.cron_expression ?? '').trim();
  const maxRuns = typeof body.max_runs === 'number' ? body.max_runs : undefined;
  const label = typeof body.label === 'string' ? body.label : undefined;

  if (!prompt) return { success: false, message: 'Error: prompt is required.' };
  if (!cronExpression) return { success: false, message: 'Error: cron_expression is required.' };

  const session = sessionManager.getSession(turn.sessionKey);
  if (!session) {
    return { success: false, message: 'Error: no session bound to this chat — schedule cannot be created.' };
  }

  try {
    const created = await journal.step('created', () => scheduler.createSchedule({
      sessionKey: turn.sessionKey,
      cwd: session.workingDirectory,
      claudeSessionId: session.claudeSessionId,
      prompt,
      label,
      maxRuns,
      kind: 'cron',
      cronExpr: cronExpression,
    }));
    const nextFire = scheduler.nextFireAt(created.id);
    const nextLine = nextFire ? ` Next fire: ${new Date(nextFire).toLocaleString()}.` : '';
    return {
      success: true,
      message: `Schedule created (id=${created.id}, cron=${cronExpression}, up to ${created.maxRuns} fires).${nextLine}`,
    };
  } catch (err) {
    return { success: false, message: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
});

// ── /mcp/schedule_list ───────────────────────────────────────────────
registerIpcHandler('/mcp/schedule_list', async (turn) => {
  const list = scheduler.listSchedules(turn.sessionKey);
  if (list.length === 0) {
    return { success: true, message: 'No active schedules for this chat.' };
  }
  const lines = list.map((s) => {
    const status = s.disabled ? ' [DISABLED]' : '';
    const cadence = s.kind === 'interval'
      ? `every ${Math.round((s.intervalMs ?? 0) / 1000)}s`
      : `cron ${s.cronExpr ?? '?'}`;
    const next = scheduler.nextFireAt(s.id);
    const nextLine = next ? `, next ${new Date(next).toLocaleString()}` : '';
    const promptPreview = s.prompt.length > 60 ? s.prompt.slice(0, 57) + '...' : s.prompt;
    const labelPart = s.label ? ` "${s.label}"` : '';
    return `${s.id}${labelPart}: ${cadence}, ${s.runs}/${s.maxRuns} runs${nextLine}${status}\n  prompt: ${promptPreview}`;
  });
  return { success: true, message: `Active schedules (${list.length}):\n\n${lines.join('\n\n')}` };
});

// ── /mcp/schedule_cancel ─────────────────────────────────────────────
registerIpcHandler('/mcp/schedule_cancel', async (turn, body) => {
  const id = String(body.id ?? '').trim();
  if (!id) return { success: false, message: 'Error: id is required.' };
  const target = scheduler.getSchedule(id);
  if (!target || target.sessionKey !== turn.sessionKey) {
    return { success: false, message: `No schedule "${id}" in this chat.` };
  }
  scheduler.deleteSchedule(id);
  return { success: true, message: `Schedule ${id} cancelled.` };
});
