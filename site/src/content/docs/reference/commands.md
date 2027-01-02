---
title: Commands
description: Every bot command TeleCoder registers.
sidebar:
  order: 1
---

Every command TeleCoder registers. `/commands` lists them in Telegram, and Telegram's own `/` menu shows the ones that apply to your setup (`/ccr` only with `CCR_ENABLED`, `/botrebuild` only in a source checkout). Related commands start alike, so typing `/bot`, `/thread`, `/loop` or `/branch` in Telegram lists the whole family. A name Claude Code uses is the bot's only where the bot's command does the same thing; any other reaches Claude Code as typed. *Admin-only* matters on a shared bot: see [Sharing a bot](../guides/sharing.md). With one user, you are the admin.

## Session
| Command | Description |
|---------|-------------|
| `/start` | Welcome message |
| `/dir` | Set this thread's working directory: a path, or a picker with your favorites. Add `new` (`/dir sjs new`) to start new threads in this chat there too; `/dir new` alone does that for the project you're in. On a bot without a home project, the first `/dir` in a thread does it by itself. Favorites are one list per chat. [Where new threads start](../guides/threads-and-branches.md#where-new-threads-start) — admin-only |
| `/newbot [project]` | Create a bot for a project (this chat's if none is given) without BotFather. Needs Bot Management Mode on the bot you send it to ([details](../guides/multiple-bots.md)) — admin-only |
| `/projectcommands` | List every slash command available here — project, built-in skills, plugins — and the ones TeleCoder shadows, which `/cc` still reaches |
| `/clear [name]` | Start a new conversation in the same project, at once, as Claude Code's `/clear` does. The previous one stays in `/resume`, with a ↩️ button back to it. A name becomes the new conversation's topic. `/reset` and `/new` are the same command, as in Claude Code |
| `/info` | Current session info: project, topic, the effort and model that served the last reply and whether you or Claude Code picked them, provider and context |
| `/resume [words\|id]` | Pick, search or open any Claude Code session, like Claude Code's own `/resume`. `/continue` is the same command, as in Claude Code |
| `/history [N]` | Re-read the last N exchanges of the current session (default 3), ending with the same status message as a normal turn |
| `/prompts [N]` | List just the last N prompts you sent, without the replies (default 15, max 25) |
| `/rewind` | Claude Code's own `/rewind`: pick an earlier prompt, then restore the conversation, the files Claude edited since, or both, or summarize from there. Both screens arrive as buttons. `/undo` and `/checkpoint` are the same command, as in Claude Code. The prompt you went back to isn't sent again, and files changed by shell commands are not undone. [Going back](../guides/threads-and-branches.md#going-back-in-the-same-thread) |
| `/cd <path>` | Claude Code's own `/cd`: move this conversation to another directory and carry on there. The bot follows: the footer, the thread's name, `/file` and `/branch` go with it. `/dir` starts a new conversation in another project instead |
| `/resend` | Resend the latest assistant reply from the session log if Telegram missed any of it |
| `/branch [prompt]` | Branch the conversation — into a new thread on a bot with threads, otherwise a new branch on this bot or a hand-off to a sibling bot. With a prompt, the branch starts on it at once, with the whole conversation as context (`/spinoff` compacts it first), and a new thread is named after it. Claude Code's own `/branch` takes a name there; here `/topic` renames a branch |
| `/spinoff <task>` | Split a task off into a new thread, with the context compacted around it and the task as its first prompt. As a reply, it branches from that message. Needs threads |
| `/threaddelete [-y]` | Delete the thread it's sent in, with all its messages, and end its session; works mid-turn. The conversation stays in `/resume`. In a group, the bot needs the right to delete messages — admin-only |
| `/threads` | List this private chat's threads by how they're doing: ❓ waiting on you (a question, permission prompt, dialog, secret request, poll or the question about a message set aside), 💤 for later (what you put off in the web app), ⏳ working, 🔸 loose ends and ✅ done (Haiku reads the end of each finished one). Each links to its thread; 🔄 Refresh and 🧹 Clean up buttons |
| `/threadcleanup [12h\|7d\|2w\|0]` | List this private chat's threads idle for 2 days or more (or the time given) to tick and delete in one go. Kept threads, busy ones and this one are left off; Haiku leaves threads with loose ends unticked. The conversations stay in `/resume` — admin-only |
| `/threadkeep [off]` | Keep the thread it's sent in out of `/threadcleanup`, with a 📌 in front of its name; `off` undoes it |
| `/tree` | Draw the conversation's branch tree; tap a point to carry on that branch or branch from it, in this chat. A branch from another chat or bot carries on as a copy |
| `/branchaccept` | Accept a pending branch from another bot |
| `/branchdecline` | Discard a pending branch without loading it |
| `/loop <interval> <prompt>` | Run a prompt in this thread now and then on an interval, as Claude Code's `/loop` does: `/loop 5m <prompt>` or `/loop <prompt> every 20m`. Also `daily 9am`, `weekdays 9:30am`, `mon,fri 17:00` or raw cron, which wait until due, and `--max-runs N` (default 50) and `--label "..."`. At least a minute apart, 10 per thread. Without an interval it is Claude Code's own `/loop`: Claude runs the prompt and picks when to run it again, and each run comes to the chat. `/proactive` is the same command, as in Claude Code |
| `/loops` | List this thread's loops, including finished ones, with a button to stop each |
| `/terminal` | The `claude --resume … --fork-session` command to carry on this session in a terminal, while the chat keeps the original — admin-only |

## Agent controls
| Command | Description |
|---------|-------------|
| `/model` | Switch Fable / Opus / Sonnet / Haiku for this thread; add `new` (new threads too), `chat` (every thread here) or `all` (every chat on every bot). [How far it reaches](../guides/threads-and-branches.md#model-and-effort) |
| `/effort` | Set reasoning effort (low / medium / high / xhigh / max / auto), with the same `new`, `chat` and `all` as `/model` |
| `/btw` | Claude Code's own `/btw`: ask a side question without interrupting the running task. It answers from the conversation, with no tools, and nothing of it goes into the conversation |
| `/steer <text>` | Stop the running turn and send the text in its place, as a correction; `⚡ Interrupt & send` on a queued message does the same |
| `/later [text]` | Set an idea aside without sending it; once Claude is done, the bot asks whether to send it, with Send and Drop. To send it sooner, its notice has `⚡ Interrupt & send` mid-turn and `📤 Send now` otherwise. Alone, lists what's set aside |
| `/collect [text]` | Gather messages to send to Claude as one prompt: forward from as many chats as you like and type in between, then tap **✅ Send** (or **🗑 Discard**) on the status message, which stays at the bottom and counts what's in. Each forward is labelled with who wrote it and when; files and voice notes come along, and an edit counts until you send. Nothing goes by itself, and a restart keeps it. Messages forwarded in one go don't need it ([Files and uploads](../guides/features.md#files-and-uploads)) |
| `/ctrlb` | Move the shell command or subagent Claude is waiting on to the background, as Ctrl+B does in Claude Code: the turn carries on at once, and the command reports back when it ends. The live status message offers it while Claude Code does |
| `/mode` | How much Claude asks before acting (manual / accept edits / plan / auto / bypass) — admin-only. Plan mode that Claude Code turns on itself (`/plan`, or Claude entering it) stays, as in a terminal, and `/mode` shows it. Approving a plan ends it: the mode the approval names holds for that turn, then the chat is back in the mode it had before plan mode. Moving into bypass or out of it restarts the chat's `claude` at the next message (the conversation carries on), since only bypass starts it with `--dangerously-skip-permissions` and that flag would let edits through in plan mode. On a bot with guests the mode stays the one an admin set |
| `/autoapprove [duration]` | Answer the permission gate's prompts in advance in this chat for a while (default `30m`, at most `4h`; a restart ends it), posting each command it lets through; `off` ends it, `status` reads it back. The most destructive commands still ask — admins and approvers |
| `/ccr` | Switch this chat between Claude and CCR. Sticky: it stays there until you send `/ccr` again (shown when `CCR_ENABLED`) — admin-only |
| `/verbosity` | Pick verbosity tier (quiet / normal / verbose / debug) |
| `!command` | Run a shell command yourself, in Claude Code's shell mode: start a message with `!` and Claude sees the output, as in the terminal. Not a slash command, so it isn't in the `/` menu. The permission gate checks it like a tool call ([Sharing a bot](../guides/sharing.md)) |

## Files and output
| Command | Description |
|---------|-------------|
| `/file <path>` | Download a file. Guests get files from the chat's project only; admins from anywhere in `WORKSPACE_DIR`. Credential and bot-state paths (`.env`, `~/.ssh`, `~/.claude`, cloud CLI configs and the like) are refused for everyone |
| `/suggestions` | Turn predicted next-prompt buttons under each reply on or off, from the next session |

## Voice notes
| Command | Description |
|---------|-------------|
| *Send voice note* | Auto-transcribed → processed by Claude |

## Utility
| Command | Description |
|---------|-------------|
| `/context` | Claude Code's own `/context`: what fills the context window, by category, plus MCP tools and skills. It goes to the chat's Claude Code like a prompt, so it waits for a running turn |
| `/usage` | Show usage limits and cost as Claude Code reports them — session/weekly limits on a subscription, dollar totals on API billing. `/cost` and `/stats` are the same command, as in Claude Code |
| `/compact [instructions]` | Compact the context window, reporting the token reduction. Text after it tells the summary what to keep, as in Claude Code |
| `/refocus <task>` | Compact the context window around a task, then start on it, in one message. It waits behind a running turn like any message, and what you send after it goes after the task. `/cancel` before the compact is done drops the task too. `/spinoff` does the same in a new thread and leaves this one as it is |
| `/cc <command>` | Run Claude Code's own command of that name, where the bot has a command called the same: `/cc model` opens Claude Code's own model picker, `/cc usage` its usage dialog. Arguments go along. `/cc clear`, `/cc resume` and `/cc branch` change session inside the running Claude Code, and the bot follows it there. Claude Code's other commands need no `/cc` |
| `/footer` | Toggle the footer that closes every reply (project, effort, model, context %). On by default (`STATUS_LINE_DEFAULT`), with the topic and a recap of what you asked lately, which takes the topic's place once it's written (`STATUS_LINE_RECAP_DEFAULT`); the recap, your last prompts and a `claude --resume` command are sub-toggles |
| `/botname [name\|reset]` | Rename the bot in Telegram. The name is kept per bot and wins over `BOT_NAME`, and so is one you give it in Telegram itself; `reset` goes back to it. Telegram throttles renames hard, so a refused one is reported and sent again when the cooldown ends. Alone, shows the name Telegram has and any pending cooldown — admin-only |
| `/topic` | Set or clear the conversation topic. A topic you set is the Claude Code session's name too, as `/rename` sets it, and `/rename` sets the topic |
| `/tasks` | List active background tasks, with details per task, a task's output so far, and Claude Code's own `/tasks` view with a button per row. `/bashes` is the same command, as in Claude Code |
| `/shells` | List and kill OS-level background shells from the PTY session |
| `/gate` | Show the permission-gate state, your role, and the patterns it enforces — admin-only |
| `/users` | Who can use this bot — admins, guests, and people seen but not let in — admin-only |
| `/allow` | Let someone in as a guest — reply to their message, or `/allow @user` — admin-only |
| `/deny` | Remove someone admitted with `/allow` — admin-only |
| `/botstatus` | Bot process status, the version it's running, and the Claude Code version beside the one TeleCoder was tested with. Answers straight away, even mid-turn, so it doubles as a health check |
| `/botversion` | The running version and whether it's the latest, against the code in the checkout and the branch it tracks |
| `/botrestart` | Restart the bot. With several bots: this one, all of them, or everything (`/botrestart full`): the launcher and every running Claude Code too, after saying which turns and background tasks that ends — admin-only |
| `/botrebuild` | Rebuild the code and restart every bot on it, each as soon as [a restart cuts nothing off](../guides/multiple-bots.md). One message says how far it is, with buttons to restart the rest now or call it off, and names a bot that doesn't come back. `/botrebuild pull` pulls the branch the checkout tracks first; without it, the message says when that branch has newer commits. The pull only fast-forwards, and runs `npm install` when the dependencies changed — admin-only, source checkouts only |
| `/botupdate` | Update the Claude Code CLI, or TeleCoder itself on an npm install (from published releases, with a 🔄 Restart now button once it's installed) — admin-only |
| `/cancel` | Stop the running turn and drop the messages and scheduled prompts waiting behind it; set-aside messages stay |
| `/commands [words]` | Show all commands, or search them by name and description: `/commands kill` finds `/shells`. Telegram's own `/` menu only matches the start of a name. A mistyped command (`/task`, `/shel`) that Claude Code doesn't know either gets the likely commands as buttons instead of going to Claude; a tap runs it with the arguments as typed, and the last button sends it to Claude Code unchanged. Claude Code's own commands and aliases always go straight through |

## Group access
| Command | Description |
|---------|-------------|
| `/members` | Who may prompt the agent in this group, and the default for everyone else |
| `/allow` | In a group, let someone prompt the agent here; in a DM, admit them everywhere — admin only |
| `/deny` | In a group, make someone a spectator here; in a DM, remove them entirely — admin only |

Name a person by replying to one of their messages with the command; `@handle`
works once the bot has seen them post, and a numeric user id always works.
