import { config } from '../config.js';
import { hasGuestUsers } from '../utils/admins.js';
import { isCheckout } from '../utils/install-mode.js';
import { EntityText, type EntityMessage } from '../telegram/entities.js';
import { CLAUDE_CODE_COMMAND_NAMES } from './native-commands.js';

export interface ParsedCommand {
  command: string | null;
  args: string;
  model: string | null;
}

const CLAUDE_COMMANDS = ['model', 'commands', 'resume'] as const;
type ClaudeCommand = (typeof CLAUDE_COMMANDS)[number];

export function parseClaudeCommand(message: string): ParsedCommand {
  const trimmed = message.trim();

  // Check if message starts with a slash command
  if (!trimmed.startsWith('/')) {
    return { command: null, args: trimmed, model: null };
  }

  const firstSpace = trimmed.indexOf(' ');
  const commandPart = firstSpace === -1 ? trimmed.slice(1) : trimmed.slice(1, firstSpace);
  const args = firstSpace === -1 ? '' : trimmed.slice(firstSpace + 1).trim();

  // Check if it's a Claude command
  if (CLAUDE_COMMANDS.includes(commandPart as ClaudeCommand)) {
    return { command: commandPart, args, model: null };
  }

  // Not a recognized Claude command - return as regular message
  return { command: null, args: trimmed, model: null };
}

export function isClaudeCommand(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed.startsWith('/')) return false;

  const firstSpace = trimmed.indexOf(' ');
  const commandPart = firstSpace === -1 ? trimmed.slice(1) : trimmed.slice(1, firstSpace);

  return CLAUDE_COMMANDS.includes(commandPart as ClaudeCommand);
}

/**
 * The command a text is, to the bot or to Claude Code: `cancel` for `/cancel`,
 * `compact` for `/compact@MyBot keep the plan`, `my-plugin:a-skill`. More than that
 * starts with a slash: a path does, and in base64 one key in 64.
 */
export function commandIn(text: string): string | undefined {
  return /^\/(\w{1,32}|\w+(?:[:-]\w+)+)(?:@\w+)?(?:\s|$)/.exec(text)?.[1];
}

export function isCommand(text: string): boolean {
  return commandIn(text) !== undefined;
}

/** Whether it's one the bot has, or one that comes with Claude Code. A skill, or a command of the project's, isn't known here. */
export function isKnownCommand(text: string): boolean {
  const name = commandIn(text);
  return name !== undefined
    && (registeredBotCommands.has(name) || forwardedBotCommands.has(name) || CLAUDE_CODE_COMMAND_NAMES.has(name));
}

/**
 * Telegram appends `@BotName` to slash commands sent in group chats
 * (`/compact@MyBot`, `/compact@MyBot keep the plan`). Strip the mention off the
 * leading command token so downstream command detection — and the PTY TUI,
 * which would otherwise type `/compact@MyBot` verbatim — see a clean `/compact`.
 * Only touches a genuine `/word@word` command token; leaves ordinary messages
 * (and slash-prefixed paths like `/some/path@host`) untouched.
 */
export function stripCommandBotMention(text: string): string {
  const m = text.match(/^\/(\w+)@\w+(\s[\s\S]*)?$/);
  return m ? '/' + m[1] + (m[2] ?? '') : text;
}

/**
 * True if `text` is the native Claude Code `/compact` slash command (optionally
 * with a `@BotName` mention or trailing custom-instructions argument).
 */
export function isNativeCompactCommand(text: string): boolean {
  return /^\/compact(?:@\w+)?(?:\s|$)/.test(text.trim());
}

/**
 * The /commands list. Each line is written with `backticks` around what shows
 * as code; section titles go out bold.
 */
export function getAvailableCommands(): EntityMessage {
  // Only worth saying on a bot that actually has guests — on a solo bot every
  // user is an admin, so the tag would mark every line without narrowing
  // anything.
  const adminTag = hasGuestUsers() ? ' (admin)' : '';
  // Opening an auto-approve window sits with the people who answer prompts,
  // which is a wider set than the people who own the bot.
  const approverTag = hasGuestUsers() ? ' (admin / approver)' : '';
  const sections: Array<{ title: string; commands: string[] }> = [
    {
      title: 'Claude Commands',
      commands: [
        '• `/model [name]` - Show or set AI model',
        '• `/effort [level]` - Show or set reasoning effort',
        '• `/btw <question>` - Ask a side question without interrupting the turn',
        "• `/later [text]` - Set an idea aside, and be asked about it after Claude's turn",
        '• `/steer <text>` - Stop the running turn and send this in its place',
        '• `/collect [text]` - Gather messages, forwarded from any chat or typed, then send them to Claude as one',
        '• `/ctrlb` - Move the shell command or subagent Claude is waiting on to the background, as Ctrl+B does in Claude Code',
        ...(config.CCR_ENABLED ? [`• \`/ccr\` - Switch between Claude and CCR${adminTag}`] : []),
        '• `/commands` - Show this list',
      ],
    },
    {
      title: 'Session Commands',
      commands: [
        '• `/dir <path>` - Set working directory',
        "• `/cd <path>` - Move this conversation to another directory, as Claude Code's `/cd` does",
        '• `/newbot [project]` - Create a bot for a project, named after it and starting in it',
        '• `/resume` - Pick from recent sessions to resume (also `/continue`)',
        '• `/history [N]` - Re-read the last exchanges of this session',
        '• `/prompts [N]` - List the prompts you sent, and branch from any of them',
        '• `/resend` - Resend a reply Telegram missed, from the session log',
        '• `/terminal` - Continue this session in a terminal, as a branch',
        '• `/clear [name]` - Start a new conversation; the old one stays in `/resume` (also `/reset`, `/new`)',
        '• `/info` - Show current session info',
        '• `/branch [prompt]` - Branch this conversation into a new thread or another bot, and start on the prompt there',
        '• `/spinoff <task>` - Split a task off into a new thread, compacted around it (as a reply: from that message)',
        '• `/threaddelete` - Delete this thread and its messages, and end its session',
        '• `/threads` - See which threads wait on you, are working, or are done',
        `• \`/threadcleanup [age]\` - Delete idle threads in one go, leaving unfinished work alone${adminTag}`,
        '• `/threadkeep [off]` - Keep this thread out of `/threadcleanup`',
        '• `/tree` - Show where this conversation branched, and jump between branches',
        '• `/branchaccept` - Accept a pending branch from another bot',
        '• `/branchdecline` - Discard a pending branch',
      ],
    },
    {
      title: 'File Commands',
      commands: [
        '• `/file <path>` - Download a file from project',
      ],
    },
  ];

  sections.push({
    title: 'Background Work',
    commands: [
      '• `/loop <interval> <prompt>` - Run a prompt now and again on an interval (`5m`, `every 1h`, `daily 9am`; also `/proactive`)',
      '• `/loops` - List your loops, with a button to stop each',
      '• `/tasks` - List active background tasks (also `/bashes`)',
      '• `/shells` - List and kill background shells',
    ],
  });

  sections.push({
    title: 'Bot Commands',
    commands: [
      '• `/context` - What fills the context window, as Claude Code reports it',
      '• `/usage` - Show usage limits and cost from Claude Code (also `/cost`, `/stats`)',
      '• `/compact` - Compact the context window (reports the token reduction)',
      '• `/refocus <task>` - Compact around a task, then start on it (`/spinoff` does it in a new thread)',
      '• `/rewind` - Go back to an earlier prompt: restore the conversation, the code, or both (also `/undo`, `/checkpoint`)',
      '• `/cc <command>` - Run Claude Code\'s own command of that name, where the bot has one too (`/cc model`)',
      '• `/botstatus` - Show bot process status; answers mid-turn too',
      '• `/botversion` - Show the running version and whether it\'s the latest',
      `• \`/botrestart\` - Restart the bot process; \`/botrestart full\` restarts everything, Claude Code included${adminTag}`,
      ...(isCheckout()
        ? [`• \`/botrebuild\` - Rebuild and restart with auto-resume; \`/botrebuild pull\` pulls the tracked branch first, \`/botrebuild idle\` waits for each bot to finish first${adminTag}`]
        : []),
      `• \`/botupdate\` - ${isCheckout() ? 'Update the Claude Code CLI' : 'Update TeleCoder or the Claude Code CLI'}${adminTag}`,
      '• `/cancel` - Stop the current request and drop anything queued',
      `• \`/mode\` - How much Claude asks before acting${adminTag}`,
      `• \`/gate\` - Show the permission-gate state and guarded patterns${adminTag}`,
      `• \`/users\` - Show who can use this bot${adminTag}`,
      `• \`/autoapprove [30m|off|status]\` - Let the gate approve instead of asking, for a while${approverTag}`,
      '• `/verbosity` - Pick verbosity tier (quiet / normal / verbose / debug)',
      '• `/footer` - Toggle the footer under each reply',
      '• `/suggestions` - Toggle predicted next-prompt buttons',
      '• `/botname <name>` - Rename the bot (admins)',
      '• `/topic <text>` - Set the conversation topic',
    ],
  });

  sections.push({
    title: 'Claude Code Commands',
    commands: [
      'Claude Code\'s own slash commands pass straight through — `/code-review`,',
      '`/security-review`, `/simplify`, `/init`, `/run` and any `.claude/commands/`',
      'command all work by typing them here.',
      '',
      '⚠️ Where a bot command shares the name, the bot answers in its own way —',
      '`/model` and `/usage` are TeleCoder\'s pickers and summaries, not Claude',
      'Code\'s dialogs. `/cc` reaches the one underneath: `/cc model`, `/cc usage`.',
      'The overlap shifts with each Claude Code release, so `/projectcommands`',
      'reports the current one.',
      '',
      '• `/projectcommands` - List everything this project offers, shadowing included',
    ],
  });

  sections.push({
    title: 'Group Access',
    commands: [
      '• `/members` - Show who may prompt the agent in this group',
      '• `/allow` - Let someone prompt the agent here (reply to them, or pass @handle / id)',
      '• `/deny` - Make someone a spectator here (admin only)',
    ],
  });

  const b = new EntityText();
  sections.forEach((section, i) => {
    if (i > 0) b.newline(2);
    b.bold(`${section.title}:`).newline(2);
    section.commands.forEach((line, j) => {
      if (j > 0) b.newline();
      // Odd segments between backticks are code.
      line.split('`').forEach((segment, k) => (k % 2 === 1 ? b.code(segment) : b.add(segment)));
    });
  });
  return b.build();
}

/**
 * Command names TeleCoder registers with grammY that do NOT reach Claude Code,
 * recorded as they register (see the `cmd()` wrapper in `bot.ts`).
 *
 * A bot command wins over the native Claude Code command of the same name:
 * grammY matches it first and the text never reaches the agent. The bot takes
 * a Claude Code name only for a command that does the same thing its own way:
 * `/model` answers about the bot's state rather than the CLI's, and `/usage`
 * is a summary rather than the dialog. Keeping the list live rather than hand-maintained means
 * `/projectcommands` names the shadowed commands accurately — the overlap
 * shifts with every Claude Code release.
 *
 * `forwardsToAgent` marks the exception: a name registered only so grammY
 * routes it (and its group-chat `@BotName` form) into the normal message
 * pipeline, which hands it to Claude Code unchanged. `/compact` is one. Those
 * are not shadowed and must not be reported as such.
 */
const registeredBotCommands = new Set<string>();
const forwardedBotCommands = new Set<string>();
/** The bot commands that wait their turn as the prompt they stand for. */
const promptBotCommands = new Set<string>();

export function registerBotCommandName(
  name: string,
  { forwardsToAgent = false, isPrompt = false }: { forwardsToAgent?: boolean; isPrompt?: boolean } = {},
): void {
  if (isPrompt) promptBotCommands.add(name);
  if (forwardsToAgent) {
    registeredBotCommands.delete(name);
    forwardedBotCommands.add(name);
    return;
  }
  registeredBotCommands.add(name);
}

/**
 * What `/cc <command>` types at Claude Code: `/cc model` is `/model`, and
 * `/cc usage` is `/usage`, arguments and all. Null when no command was named.
 *
 * It is the way to a Claude Code command that a bot command of the same name
 * stands in front of. grammY matches the bot's `/model` before the text can
 * reach the agent, so the name alone can never get there; under `/cc` it is
 * an argument, and goes through as typed. The slash is optional, since
 * `/cc /model` is what half of people will write.
 */
export function nativeCommandIn(text: string): string | null {
  const match = /^\/cc(?:@\w+)?\s+\/?([\w:-]+)(\s[\s\S]*)?$/.exec(text.trim());
  return match ? `/${match[1]}${match[2] ?? ''}`.trimEnd() : null;
}

/** Names registered only to route into the agent, `/compact` among them. */
export function getForwardedCommandNames(): ReadonlySet<string> {
  return forwardedBotCommands;
}

/** Names that shadow a same-named Claude Code command. */
export function getBotCommandNames(): ReadonlySet<string> {
  return registeredBotCommands;
}

/** Whether a command that waits its turn waits for Claude: one of its own, or one of the bot's that stands for a prompt. */
export function isForClaude(name: string): boolean {
  return !registeredBotCommands.has(name) || promptBotCommands.has(name);
}
