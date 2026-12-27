/**
 * What the web app and its server (`telecoder web`) say to each other.
 *
 * The app holds one `/api/events` stream open, which brings the thread list,
 * then every change to it, and new items of the thread that is open. It opens
 * a thread by posting what it has of it already, and gets back what it lacks.
 *
 * Types only: the app is compiled for the browser and shares nothing else
 * with the server.
 */

/**
 * `waiting`: stopped until the user answers. `asks`: finished its turn with a
 * question to the user. `open` and `done`: finished, with loose ends or
 * without. `idle`: finished, and nobody has looked at it.
 */
export type ThreadState = 'waiting' | 'working' | 'asks' | 'open' | 'done' | 'idle';

export interface ThreadInfo {
  /** `<bot id>/<session key>`. */
  key: string;
  name: string;
  project: string;
  projectPath: string;
  botId: string;
  bot: string;
  state: ThreadState;
  /** What it waits on or is doing: `question`, `background task`. */
  detail?: string;
  /** When the wait started, for one that waits. */
  since?: number;
  lastActivity: number;
  /** The start of what the user last sent and of Claude's last reply, to search in. */
  prompt: string;
  reply: string;
  /** Where the thread is in Telegram, when that's known. */
  link?: string;
  /** Deleted in Telegram. The conversation itself is still on disk. */
  deleted?: true;
}

export type ItemKind = 'prompt' | 'reply' | 'tools' | 'command' | 'note' | 'error';

export interface ToolCall {
  name: string;
  detail: string;
}

/** One thing in a thread, as it is drawn. */
export interface Item {
  /** Stays the same while the item grows (a run of tool calls). */
  id: string;
  kind: ItemKind;
  at?: number;
  /** Safe to put in the page as it is: made by markdown-html.ts. */
  html?: string;
  tools?: ToolCall[];
}

/**
 * Items of a thread's conversation from number `from` on. Whoever has items
 * from there on already drops them: they changed, or a /rewind took them back.
 */
export interface ItemsMessage {
  key: string;
  /** The Claude Code session. Another one than before means starting over. */
  conversation: string;
  from: number;
  items: Item[];
  /** Nothing the app had can be kept: `from` is where its copy now begins. */
  reset?: true;
  /** There is no log of the conversation on disk. */
  missing?: true;
}

export interface Shortcut {
  command: string | null;
  keys: string;
}

export interface ShortcutsMessage {
  /** The file they are set in, on the server. */
  file: string;
  shortcuts: Shortcut[];
  /** What is wrong with the file, when it can't be used. */
  error?: string;
}

export interface ThreadsMessage {
  /** The whole list; without it, `changed` and `removed` go on top of the last one. */
  all?: ThreadInfo[];
  changed?: ThreadInfo[];
  removed?: string[];
}

export interface BotsMessage {
  /** Bots whose threads show no live status, because they don't answer. */
  silent: string[];
}

export interface OpenRequest {
  key: string;
  /** The stream to send what follows to. Without it, only an answer is wanted. */
  client?: string;
  /** What the app has already. */
  conversation?: string;
  /** The number of its last item, and that item's id. */
  last?: number;
  lastId?: string;
}

/** Something the user typed. `id` stays the same when the app sends it again, so it doesn't go twice. */
export interface SendRequest {
  id: string;
  key: string;
  text: string;
  client?: string;
}

export interface SendAnswer {
  /** Something for Claude, the answer to an open question, or a command of the bot's, answered in Telegram. */
  as: 'prompt' | 'answer' | 'command';
}

/** The bot is done with a message: the turn it started is over, or it went some other way. */
export interface HandledMessage {
  id: string;
}

export interface OlderRequest {
  key: string;
  conversation: string;
  before: number;
  limit: number;
}
