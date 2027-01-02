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

export interface QuestionButton {
  text: string;
  /** What to send back when it is pressed. */
  data: string;
}

/** Something Claude asks, or Claude Code does, and waits for. */
export interface Question {
  id: number;
  /** Safe to put in the page as it is, like an item's. */
  html: string;
  rows: QuestionButton[][];
}

/** What a thread is on that its log doesn't say. Only known of a thread somebody has open. */
export interface ThreadDetails {
  /** What the user picked for it, if anything. */
  effort?: string;
  model?: string;
  /** It goes through Claude Code Router. */
  ccr?: true;
  tasks?: number;
  monitors?: number;
  shells?: number;
  /** The next prompt Claude Code suggests. */
  suggestion?: string;
}

export interface ThreadInfo {
  /** `<bot id>/<session key>`. */
  key: string;
  name: string;
  project: string;
  projectPath: string;
  /** The name of the bot that is for this project, if there is one such bot. */
  projectBot?: string;
  botId: string;
  bot: string;
  state: ThreadState;
  /** What it waits on or is doing: `question`, `background task`. */
  detail?: string;
  /** What still goes on while it is your turn, for `waiting` and `asks`. */
  meanwhile?: 'working' | 'background task';
  /** You put off what it waits for or asks: it no longer counts as something for you to do. */
  putOff?: true;
  /** When the wait started, for one that waits. */
  since?: number;
  /** For `asks`, `open` and `done`: the words of the last reply to act on, if any. Quoted by Haiku, so they may not be there to the letter. */
  quote?: string;
  questions?: Question[];
  details?: ThreadDetails;
  /** When it last got a message, or a turn in it started or ended. */
  lastActivity: number;
  /** The start of what the user last sent and of Claude's last reply, to search in. */
  prompt: string;
  reply: string;
  /** Where the thread is in Telegram, when that's known. */
  link?: string;
  /** It started in the app, and Telegram doesn't have it. */
  onlyHere?: true;
  /** The conversation itself is still on disk. */
  deleted?: true;
  /** When that was, if it is known. */
  deletedAt?: number;
}

/** `said`: by the bot itself, and not by Claude. */
export type ItemKind = 'prompt' | 'reply' | 'tools' | 'command' | 'answer' | 'note' | 'error' | 'said';

/** A button of something the bot said: what to send back when it is pressed, or the link it opens. */
export interface ItemButton {
  text: string;
  data?: string;
  url?: string;
}

export interface ToolCall {
  name: string;
  detail: string;
}

/** A file the bot sent. */
export interface ItemFile {
  name: string;
  /** In bytes. */
  size?: number;
  /** Where it opens. Without it the server has no copy, or no longer. */
  url?: string;
  /** A browser can draw it. */
  picture?: true;
}

/** One thing in a thread, as it is drawn. */
export interface Item {
  /** Stays the same while the item grows (a run of tool calls). */
  id: string;
  kind: ItemKind;
  at?: number;
  /** Safe to put in the page as it is: made by markdown-html.ts. */
  html?: string;
  file?: ItemFile;
  tools?: ToolCall[];
  rows?: ItemButton[][];
  /** What to call it when a button of it is pressed. */
  message?: number;
}

/** What Claude's last reply ran on, and how full the conversation is. */
export interface Usage {
  model?: string;
  effort?: string;
  /** Tokens. */
  used: number;
  window: number;
  /** How large that is for a conversation: from `high` on it's time to compact. */
  health: 'fine' | 'grown' | 'large' | 'high';
}

/**
 * Items of a thread's conversation from number `from` on: what is in Claude Code's
 * log, with what the bot said itself in between. Whoever has items
 * from there on already drops them: they changed, or a /rewind took them back.
 */
export interface ItemsMessage {
  key: string;
  /** The Claude Code session. Another one than before means starting over. */
  conversation: string;
  from: number;
  items: Item[];
  /** How many prompts there are ahead of `from`. */
  promptsBefore: number;
  usage?: Usage;
  /** Nothing the app had can be kept: `from` is where its copy now begins. */
  reset?: true;
  /** The log of the conversation is gone from disk: all there is, is what the bot said itself. */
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

/** The first thing the app hears. When it's another build than before, the page has to be loaded again. */
export interface HelloMessage {
  build?: string;
}

export interface BotsMessage {
  /** Bots whose threads show no live status, because they don't answer. */
  silent: string[];
}

/** By a project's directory: the picture of the bot that is for it, as a data URL. All of them each time. */
export type IconsMessage = Record<string, string>;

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
  /** Something for Claude, the answer to an open question, or a command of the bot's. */
  as: 'prompt' | 'answer' | 'command';
}

/** The answer to the first message of a thread that starts with it. In the request `key` is a thread to start one like. */
export interface StartAnswer extends SendAnswer {
  thread: ThreadInfo;
}

/** Put off what a thread asks you, or bring it back. */
export interface PutOffRequest {
  key: string;
  putOff: boolean;
}

export interface TelegramRequest {
  key: string;
}

export interface RestoreRequest {
  key: string;
}

export interface TelegramAnswer {
  /** Where the thread is in Telegram. */
  link: string;
}

/** The slash commands that work in a thread. */
export interface CommandsRequest {
  key: string;
}

export interface CommandInfo {
  /** Without the slash. */
  name: string;
  description?: string;
  /** What can follow it: `[name]`. */
  hint?: string;
  aliases?: string[];
}

export interface CommandsAnswer {
  commands: CommandInfo[];
  /** Claude Code's own aren't all there yet. */
  partial?: true;
}

/** Where the app has an address on the internet, a browser signs in there. Every answer has this header then. */
export type LoginHeader = 'X-Login';

export interface LoginRequest {
  password: string;
  /** From the authenticator app. */
  digits: string;
  /** What to call this browser in the list. */
  name: string;
}

/** What an authenticator app needs to show codes. */
export interface NewLoginAnswer {
  secret: string;
  /** The same as a link, which opens the app on a phone. */
  uri: string;
  /** And as a QR code: a string for each row, with a # for each dark square. */
  qr: string[];
}

export interface SetLoginRequest extends LoginRequest {
  /** From the set-login link. */
  code: string;
  secret: string;
}

export interface DeviceInfo {
  id: string;
  name: string;
  signedInAt: number;
  /** Within the hour. */
  usedAt: number;
  /** The one that asks. */
  here?: true;
}

export interface DevicesAnswer {
  /** Where the app is on the internet. Without it nobody signs in. */
  address?: string;
  devices: DeviceInfo[];
}

/** A button that the user pressed. */
export interface TapRequest {
  key: string;
  /** The question, or the item's `message`. */
  question: number;
  data: string;
}

export interface TapAnswer {
  /** What the bot says to it, if anything. */
  text?: string;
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
