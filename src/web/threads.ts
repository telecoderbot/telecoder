/**
 * Every bot's threads, for the web app's list.
 *
 * Read from the files the bots keep in the state directory: the chat history,
 * the threads' names and which threads were deleted. So it takes no running
 * bot to list them, and reading along costs the bots nothing. What a thread
 * is doing right now isn't in a file; bot-status.ts gets that from the bots.
 *
 * Deleted threads are listed as well, as long as their conversations are still
 * on disk: finding one back is something Telegram can't do.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { sessionHistoryDataSchema, type SessionHistoryEntry } from '../claude/session-history.js';
import { sessionJsonlPath } from '../claude/session-jsonl.js';
import type { ThreadQuestion } from '../claude/pty-watch.js';
import { botPhotoFileName, botPhotoSchema } from '../telegram/bot-photo-file.js';
import { feedFileName, feedFilePath, feedSchema, type FeedEntry } from '../telegram/chat-feed-file.js';
import { shownNameFileName, shownNameSchema } from '../telegram/shown-name-file.js';
import { threadActivityFileName, threadActivitySchema } from '../telegram/thread-activity-file.js';
import { isOwnThread, ownThreadsFileName, ownThreadsSchema } from '../telegram/own-threads-file.js';
import { readJsonFile } from '../utils/json-store.js';
import { parseSessionKey } from '../utils/session-key.js';
import type { BotStatus } from './bot-status.js';
import { entitiesToHtml, markdownToHtml } from './markdown-html.js';
import type { Question, ThreadInfo, ThreadState } from './protocol.js';

/** What of a prompt or a reply goes along to search in. */
const PREVIEW_CHARS = 400;
const SEPARATOR = ' · ';
/** A session id becomes part of a file's path. */
const SESSION_ID = /^[\w-]+$/;
/** What Haiku made of a finished thread. */
const VERDICTS: ReadonlySet<ThreadState> = new Set(['asks', 'open', 'done']);

const titlesSchema = z.object({
  threads: z.record(z.string(), z.object({
    owner: z.string(),
    name: z.string().optional(),
    prefix: z.string().optional(),
    status: z.string().optional(),
  })),
});
const deletedSchema = z.object({ threads: z.array(z.string()), at: z.record(z.string(), z.number()).optional() });
type Title = z.infer<typeof titlesSchema>['threads'][string];

/** A thread as its files have it: without what it is doing now. */
export interface StoredThread {
  info: ThreadInfo;
  /** Its id in Telegram, if it is there. */
  threadId?: number;
  chatId: number;
  conversation?: { id: string; file: string };
  /** When its last turn started or ended, as the history has it. */
  lastTurn: string;
}

const preview = (text: string | undefined) => (text ?? '').slice(0, PREVIEW_CHARS).replace(/\s+/g, ' ').trim();

/**
 * What the list calls a thread. The project has its own place there, so it
 * comes off the front of the name, and so does the ❓ of a thread that waits.
 */
export function displayName(title: Title | undefined, entry: SessionHistoryEntry): string {
  let name = title?.owner === 'implicit' ? '' : title?.name ?? '';
  if (title?.status && name.startsWith(title.status)) name = name.slice(title.status.length);
  const mark = title?.prefix && name.startsWith(title.prefix) ? title.prefix : '';
  name = name.slice(mark.length);
  if (name === entry.projectName) name = '';
  const project = entry.projectName + SEPARATOR;
  if (name.startsWith(project)) name = name.slice(project.length);
  const rest = name || entry.topic || preview(entry.lastMessagePreview).slice(0, 80) || 'New conversation';
  return `${mark}${rest}`;
}

/** By the question as the bot has it: the list is made twice a second, and a plan can be long. */
const drawn = new WeakMap<ThreadQuestion, Question>();

function questionFor(asked: ThreadQuestion): Question {
  let question = drawn.get(asked);
  if (!question) {
    const plan = asked.plan ? `<div class="plan item">${markdownToHtml(asked.plan)}</div>` : '';
    question = { id: asked.id, html: plan + entitiesToHtml(asked.text, asked.entities), rows: asked.rows };
    drawn.set(asked, question);
  }
  return question;
}

/** A bot's files, each read again only when it changed. */
class CachedFile<T> {
  /** Of the file as it was read last. */
  stamp = '';
  private value: T | undefined;

  constructor(private readonly file: string, private readonly schema: z.ZodType<T>) {}

  /** Whether it changed since the last call. */
  refresh(): boolean {
    let stamp = '';
    try {
      const stats = fs.statSync(this.file);
      stamp = `${stats.ino}:${stats.mtimeMs}:${stats.size}`;
    } catch { /* not there, which is a state like any other */ }
    if (stamp === this.stamp) return false;
    this.stamp = stamp;
    this.value = stamp ? readJsonFile(this.file, this.schema, 'Web') : undefined;
    return true;
  }

  get(): T | undefined {
    return this.value;
  }
}

interface BotFiles {
  sessions: CachedFile<z.infer<typeof sessionHistoryDataSchema>>;
  titles: CachedFile<z.infer<typeof titlesSchema>>;
  deleted: CachedFile<z.infer<typeof deletedSchema>>;
  feed: CachedFile<z.infer<typeof feedSchema>>;
  own: CachedFile<z.infer<typeof ownThreadsSchema>>;
  activity: CachedFile<z.infer<typeof threadActivitySchema>>;
  name: CachedFile<z.infer<typeof shownNameSchema>>;
  photo: CachedFile<z.infer<typeof botPhotoSchema>>;
  threads: StoredThread[];
}

export class ThreadStore {
  private readonly bots = new Map<string, BotFiles>();

  constructor(private readonly dir: string) {}

  /** Read what changed on disk. */
  refresh(): void {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch { /* no state yet */ }
    const ids = new Set(names.flatMap((name) => /^sessions-(\d+)\.json$/.exec(name)?.[1] ?? []));
    for (const id of this.bots.keys()) if (!ids.has(id)) this.bots.delete(id);
    for (const id of ids) {
      let files = this.bots.get(id);
      if (!files) {
        files = {
          sessions: new CachedFile(path.join(this.dir, `sessions-${id}.json`), sessionHistoryDataSchema),
          titles: new CachedFile(path.join(this.dir, `thread-titles-${id}.json`), titlesSchema),
          deleted: new CachedFile(path.join(this.dir, `deleted-threads-${id}.json`), deletedSchema),
          feed: new CachedFile(path.join(this.dir, feedFileName(id)), feedSchema),
          own: new CachedFile(path.join(this.dir, ownThreadsFileName(id)), ownThreadsSchema),
          activity: new CachedFile(path.join(this.dir, threadActivityFileName(id)), threadActivitySchema),
          name: new CachedFile(path.join(this.dir, shownNameFileName(id)), shownNameSchema),
          photo: new CachedFile(path.join(this.dir, botPhotoFileName(id)), botPhotoSchema),
          threads: [],
        };
        this.bots.set(id, files);
      }
      const changed = [files.sessions.refresh(), files.titles.refresh(), files.deleted.refresh(), files.own.refresh(), files.activity.refresh()];
      files.name.refresh();
      files.photo.refresh();
      if (changed.includes(true)) files.threads = threadsOf(id, files);
    }
  }

  /** Changes whenever a bot said something. */
  feedStamp(botId: string): string {
    const feed = this.bots.get(botId)?.feed;
    feed?.refresh();
    return feed?.stamp ?? '';
  }

  /** What a bot said in a thread itself, the oldest first. */
  saidIn(botId: string, sessionKey: string): FeedEntry[] {
    const feed = this.bots.get(botId)?.feed;
    feed?.refresh();
    return (feed?.get()?.entries ?? []).filter((entry) => entry.sessionKey === sessionKey && entry.kind !== 'question');
  }

  /** A file a bot sent, by the id of the copy. */
  sentFile(id: string): { name: string; path: string } | undefined {
    for (const [botId, { feed }] of this.bots) {
      feed.refresh();
      const file = feed.get()?.entries.find((entry) => entry.file?.id === id)?.file;
      if (file) return { name: file.name, path: path.join(this.dir, feedFilePath(botId, id)) };
    }
    return undefined;
  }

  /** The pictures of the bots that are for a project, by its directory. */
  icons(botHomes: Map<string, string>): Record<string, string> {
    return Object.fromEntries([...botsOfProjects(botHomes)].flatMap(([home, botId]) => {
      const photo = this.bots.get(botId)?.photo.get();
      return photo ? [[home, `data:image/jpeg;base64,${photo.jpeg}`]] : [];
    }));
  }

  /**
   * Every thread, with what the bots say each is doing. A bot goes by its name in Telegram, or else by the one in `botNames`.
   * With `only`, just the threads of those bots: a bot that was taken out, or ran once for a test, leaves its files behind.
   */
  list(statuses: Map<string, BotStatus>, botNames: Map<string, string>, botHomes = new Map<string, string>(), only?: Set<string>): Map<string, StoredThread> {
    const all = new Map<string, StoredThread>();
    const nameOf = (botId: string) => this.bots.get(botId)?.name.get()?.name ?? botNames.get(botId) ?? statuses.get(botId)?.username;
    const projectBots = botsOfProjects(botHomes);
    for (const [botId, files] of this.bots) {
      if (only && !only.has(botId)) continue;
      const status = statuses.get(botId);
      const bot = nameOf(botId) ?? `Bot ${botId}`;
      for (const thread of files.threads) {
        const now = thread.info.deleted ? undefined : status?.threads.get(thread.info.key.slice(botId.length + 1));
        const info: ThreadInfo = { ...thread.info, bot, state: now?.state ?? 'idle' };
        const itsBot = projectBots.get(info.projectPath);
        const projectBot = itsBot && nameOf(itsBot);
        if (projectBot) info.projectBot = projectBot;
        if (now?.detail) info.detail = now.detail;
        if (now?.meanwhile) info.meanwhile = now.meanwhile;
        if (now?.since) info.since = now.since;
        if (now?.quote) info.quote = now.quote;
        if (now?.questions) info.questions = now.questions.map(questionFor);
        // A verdict comes from a preview the bot keeps for good. Without the log there is nothing left to answer or go on with.
        if (VERDICTS.has(info.state) && !(thread.conversation && fs.existsSync(thread.conversation.file))) {
          info.state = info.meanwhile ? 'working' : 'idle';
          if (info.meanwhile) info.detail = info.meanwhile;
          delete info.meanwhile;
          delete info.quote;
        }
        const details = thread.info.deleted ? undefined : status?.details[thread.info.key.slice(botId.length + 1)];
        if (details) info.details = details;
        if (status && !info.deleted && !info.onlyHere && thread.chatId > 0) {
          info.link = `https://t.me/${status.username}${thread.threadId === undefined ? '' : `/${thread.threadId}`}`;
        }
        all.set(info.key, { ...thread, info });
      }
    }
    return all;
  }
}

/** By directory, the bot that is for the project there. Of two for the same one, neither is. */
function botsOfProjects(botHomes: Map<string, string>): Map<string, string> {
  const homes = [...botHomes.values()];
  return new Map([...botHomes].flatMap(([botId, home]) => (homes.filter((other) => other === home).length === 1 ? [[home, botId]] : [])));
}

function threadsOf(botId: string, files: BotFiles): StoredThread[] {
  const { threads: gone = [], at: goneAt = {} } = files.deleted.get() ?? {};
  const deleted = new Set(gone);
  const titles = files.titles.get()?.threads ?? {};
  const lastMessages = files.activity.get()?.threads ?? {};
  const threads: StoredThread[] = [];
  const sessions = Object.entries(files.sessions.get()?.sessions ?? {});
  const goOn = new Set(sessions.flatMap(([key, history]) => (deleted.has(key) ? [] : history[0]?.claudeSessionId ?? [])));
  for (const [sessionKey, history] of sessions) {
    const entry = history[0];
    if (!entry) continue;
    // The one the chat is in, or the last that got anywhere: a new one has no log until its first message.
    const started = history.find((e) => e.claudeSessionId && SESSION_ID.test(e.claudeSessionId));
    const file = started && sessionJsonlPath(started.projectPath, started.claudeSessionId!);
    // Claude Code clears out old logs. Without one, a deleted thread has nothing left to show.
    if (deleted.has(sessionKey) && !(file && fs.existsSync(file))) continue;
    // Resumed or reopened in another thread, so it is there.
    if (deleted.has(sessionKey) && goOn.has(started!.claudeSessionId!)) continue;
    const { chatId, threadId: ours } = parseSessionKey(sessionKey);
    const own = files.own.get()?.threads[sessionKey];
    const threadId = own || isOwnThread(ours) ? own?.telegram : ours;
    threads.push({
      chatId,
      lastTurn: entry.lastActivity,
      ...(threadId === undefined ? {} : { threadId }),
      ...(file ? { conversation: { id: started.claudeSessionId!, file } } : {}),
      info: {
        key: `${botId}/${sessionKey}`,
        name: displayName(titles[sessionKey], entry),
        project: entry.projectName,
        projectPath: entry.projectPath,
        botId,
        bot: botId,
        state: 'idle',
        // The history has the start and end of a turn, and what there was before messages were noted.
        lastActivity: Math.max(Date.parse(entry.lastActivity) || 0, lastMessages[sessionKey] ?? 0),
        prompt: preview(entry.lastMessagePreview),
        reply: preview(entry.lastAssistantPreview),
        ...(deleted.has(sessionKey) ? { deleted: true as const } : {}),
        ...(deleted.has(sessionKey) && goneAt[sessionKey] ? { deletedAt: goneAt[sessionKey] } : {}),
        ...(threadId === ours || threadId !== undefined ? {} : { onlyHere: true as const }),
      },
    });
  }
  return threads;
}
