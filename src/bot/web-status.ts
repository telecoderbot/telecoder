/**
 * How the chats and threads of this bot are doing, for the web app (`telecoder
 * web`), which gets it over the watch socket (claude/pty-watch.ts). The same
 * reading of a thread as /threads gives.
 *
 * Whether a finished thread has loose ends is Haiku's guess, and asking starts
 * a claude. So reading the status never asks: it says how many threads want a
 * verdict, and the web app picks the moment, one bot at a time.
 *
 * A thread whose turn is over while a background task runs is read as well: a
 * question at the end of its last reply can be answered before the task is done.
 * Haiku then quotes the words to act on, if the last reply has any.
 */

import { sessionHistory } from '../claude/session-history.js';
import { hasPendingForm } from '../claude/ask-user-form.js';
import { isQuestionPending } from '../claude/ask-user.js';
import type { ThreadDetails, ThreadStatus } from '../claude/pty-watch.js';
import { hasPendingSecret } from '../claude/secret-request.js';
import { judgeThreadsCached, keptQuote, keptVerdict, quoteKept, type JudgeItem } from '../claude/thread-judge-haiku.js';
import { getPtyProvider } from '../providers/claude-provider.js';
import { getActiveProviderName, getEffort, getModel } from '../providers/provider-router.js';
import { feedOf, type FeedEntry } from '../telegram/chat-feed.js';
import { taskTracker } from '../telegram/task-tracker.js';
import { parseSessionKey } from '../utils/session-key.js';
import { isThreadForgotten } from './deleted-threads.js';
import { getBgProcesses } from './handlers/command/tasks.js';
import { BACKGROUND_TASK, MAX_JUDGED, threadState } from './handlers/command/threads.js';
import { questionsAboutSetAside } from './middleware/queued-messages.js';

/** Whether somebody still waits for an answer from this button. */
function isAwaited(sessionKey: string, data: string): boolean {
  const [kind, id = ''] = data.split(':');
  return kind === 'q' ? isQuestionPending(id) : kind === 'qf' ? hasPendingForm(id) : hasPendingSecret(sessionKey);
}

/** The questions of a session that can be answered with a button now. */
export function openQuestions(sessionKey: string): FeedEntry[] {
  return [
    ...feedOf(sessionKey).filter(({ kind, rows }) => kind === 'question' && rows.length > 0 && isAwaited(sessionKey, rows[0]![0]!.data!)),
    ...questionsAboutSetAside(sessionKey),
  ];
}

function survey(): { threads: ThreadStatus[]; unjudged: JudgeItem[]; unquoted: JudgeItem[] } {
  const threads: ThreadStatus[] = [];
  const finished: JudgeItem[] = [];
  const inBackground = new Set<string>();
  for (const [key, entry] of sessionHistory.getAllActiveSessions()) {
    if (isThreadForgotten(key)) continue;
    const { state, detail, since, meanwhile } = threadState(key);
    if (state === 'working' && detail === BACKGROUND_TASK) inBackground.add(key);
    if ((state === 'waiting' || state === 'working') && !inBackground.has(key)) {
      // In a group, everybody should see who answered, so that is done in Telegram.
      const questions = state === 'waiting' && parseSessionKey(key).chatId > 0
        ? openQuestions(key).map(({ id, text, entities, rows, plan }) => ({
          id, text, entities, plan, rows: rows.map((row) => row.map((button) => ({ text: button.text, data: button.data! }))),
        })) : [];
      threads.push({
        key, state, ...(detail ? { detail } : {}), ...(meanwhile ? { meanwhile } : {}), ...(since ? { since } : {}), ...(questions.length > 0 ? { questions } : {}),
      });
    } else if (entry.lastAssistantPreview) {
      finished.push({
        sessionKey: key,
        stamp: entry.lastActivity,
        summary: { topic: entry.topic, lastUserMessage: entry.lastMessagePreview, lastReply: entry.lastAssistantPreview },
      });
    }
  }
  finished.sort((a, b) => b.stamp.localeCompare(a.stamp));
  const unjudged: JudgeItem[] = [];
  const unquoted: JudgeItem[] = [];
  const asking = new Map<string, Pick<ThreadStatus, 'quote'>>();
  finished.forEach((item, i) => {
    const key = item.sessionKey;
    const verdict = keptVerdict(key, item.stamp);
    const words = keptQuote(key, item.stamp);
    const quote = words ? { quote: words } : {};
    if (verdict === 'asks') asking.set(key, quote);
    if (words === undefined && i < MAX_JUDGED && (verdict === 'asks' || (verdict && !inBackground.has(key)))) unquoted.push(item);
    if (verdict && !inBackground.has(key)) threads.push({ key, state: verdict, ...quote });
    else if (!verdict && i < MAX_JUDGED) unjudged.push(item);
  });
  // Finished or not is for when the task is done. A question is there now.
  for (const key of inBackground) {
    threads.push(asking.has(key) ? { key, state: 'asks', meanwhile: BACKGROUND_TASK, ...asking.get(key) } : { key, state: 'working', detail: BACKGROUND_TASK });
  }
  return { threads, unjudged, unquoted };
}

export function webStatus(): { threads: ThreadStatus[]; unjudged: number } {
  const { threads, unjudged, unquoted } = survey();
  return { threads, unjudged: unjudged.length + unquoted.length };
}

/** Have Haiku read the threads that changed since it last did, and quote what to act on in them. False when it couldn't. */
export async function judgeForWeb(): Promise<boolean> {
  const { unjudged } = survey();
  if (unjudged.length > 0 && (await judgeThreadsCached(unjudged)).failed) return false;
  return quoteKept(survey().unquoted);
}

/**
 * What the footer in Telegram says about a thread and its log doesn't: what the
 * user picked for it, and what runs in the background. And the next prompt that
 * Claude Code suggests. The rest the web app reads from the log.
 */
export function threadDetails(key: string): ThreadDetails {
  const running = taskTracker.getTasks(key);
  const monitors = running.filter((task) => task.taskType === 'monitor_mcp').length;
  const pid = getPtyProvider().getSessionPid(key);
  const details: ThreadDetails = {
    effort: getEffort(key),
    model: getModel(key),
    ccr: getActiveProviderName(key) === 'ccr' || undefined,
    tasks: running.length - monitors || undefined,
    monitors: monitors || undefined,
    shells: (pid !== undefined && getBgProcesses(pid).length) || undefined,
    suggestion: getPtyProvider().promptSuggestion(key),
  };
  return JSON.parse(JSON.stringify(details)) as ThreadDetails;
}
