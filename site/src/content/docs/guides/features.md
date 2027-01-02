---
title: Features
description: Everything TeleCoder does, from threads and branches to voice and background tasks.
sidebar:
  order: 1
---

Everything TeleCoder does, by area. Commands are listed in full in [Commands](../reference/commands.md).

## The agent

- The real Claude Code agent with its tools (Bash, Read, Write, Edit, Glob, Grep, web search
  and the rest), running on your machine as your user
- The real `claude` CLI, driven in a pseudo-terminal: a project's `CLAUDE.md`, settings,
  skills, slash commands and `.mcp.json` servers work as in your terminal, and its
  permission dialogs arrive as buttons
- Your own Claude Code setup comes along: `~/.claude` (`CLAUDE.md`, skills, commands, agents,
  settings), your MCP servers, your plugins and your claude.ai connectors. On a bot with
  guests it stays out ([Sharing a bot](sharing.md#your-own-claude-code-setup))
- Streaming replies: the answer shows while Claude writes it, and so do the short progress
  notes Claude Code shows during a long turn
- `!command` runs a shell command yourself, in Claude Code's shell mode: start a message
  with `!` and Claude sees the output, as in the terminal
- Model and effort pickers (`/model`, `/effort`) for one thread, new threads, every thread
  in a chat, or everywhere ([how](threads-and-branches.md#model-and-effort))
- `/mode` sets how much Claude asks before acting, from manual to bypass. It follows Claude
  Code into plan mode (`/plan`), and an approved plan puts the chat back in the mode it had
  before. Plan mode asks before an edit, as in a terminal: only a chat in bypass gets a
  `claude` started with `--dangerously-skip-permissions`, so moving into bypass or out of
  it restarts the chat's `claude` at the next message, and the conversation carries on
- `/compact`, `/context` and `/usage`, as in the CLI, and `/projectcommands` lists every slash
  command a project has
- `/cc <command>` runs Claude Code's own command where the bot has one of the same name:
  `/cc model`, `/cc usage`. When that command moves Claude Code to another session
  (`/cc clear`, `/cc resume`, `/cc branch`), the bot follows it there
- `/rewind`, as in the CLI: go back to an earlier prompt and restore the conversation, the
  files Claude edited since, or both
  ([Going back](threads-and-branches.md#going-back-in-the-same-thread))
- A dialog that takes text takes a message: a path for `/add-dir`, a file name for
  `/export`, a search in `/config`. At a permission prompt, a message saying what Claude
  should do instead answers No with that note
  ([how](working-while-claude-works.md#answering-claude-codes-dialogs))
- Dialogs with tabs get a button per tab: the allow, ask and deny rules in Claude Code's
  `/permissions`, and the Status, Config and Usage tabs of its settings
- `/commands <words>` searches the bot's commands by name and description, where Telegram's
  own `/` menu only matches the start of a name, and a mistyped command gets the likely ones
  as buttons instead of reaching Claude, with one more that sends it to Claude Code as typed.
  Claude Code's own commands, interactive-only ones like `/export` and `/hooks` included,
  always go straight through
- `CLAUDE_PLUGINS` and `EXTRA_MCP_CONFIG` add plugins and MCP servers for the bot alone
- A provider router that switches to Claude Code Router when Max throttles (`/ccr`)
  ([Providers](providers.md))

## Threads and sessions

- Each thread is its own session: forum topics in groups, and threads in private chats on a
  bot with Threaded Mode. A new thread is a new session, named after what it's about
- Session resume across messages, and `/resume` and `/history` to get back to earlier
  work, including sessions started in your terminal
- `/prompts` lists the prompts you sent, and branches from any of them
- `/rewind` goes back to one of them in the same thread, and can put the files back too
- `/terminal` continues a session in your terminal
- Messages waiting for Claude survive a restart or a crash of the bot, and go out once it's
  back, together with those you sent meanwhile
- When Telegram refuses the bot for a while because it sent too much, Claude goes on
  working. Its answers are kept, also over a restart, and go out in order as soon as
  Telegram takes them. `/botrebuild` goes ahead too, and so does a restart as long as you say
  which bots (`/botrestart one`), since the menu can't get through either. In a long or busy turn the live message is updated less often, so that it rarely comes to that
- Chats carry on by themselves after a restart, and with several bots (or one in an
  `instances.json`) Claude Code [keeps running through it](multiple-bots.md): the turn it is
  on goes on in the same live message, and so do its background tasks
- Project-based working directories, picked with `/dir` per thread, with a chat-wide
  start for new threads (`/dir <path> new`) and one favorites list per chat
- [Threads and branches](threads-and-branches.md)

## Branches

- `/branch` copies the conversation into a new thread on a bot with threads, or a new branch on
  this one, or hands it to a sibling bot; `/branch <prompt>` starts the branch on that prompt
- `/spinoff <task>` splits a task off into a new thread, with the context compacted around it
  and the task as its first prompt
- `/refocus <task>` does the same in this chat: compacts around the task, then starts on it
- `/tree` draws the conversation's branch tree; tap a point to carry on that branch or branch
  from it
- `/threaddelete` deletes a thread and ends its session. A thread deleted by hand in a private
  chat is noticed within a minute or so, by a check that posts nothing; in a group, the first
  time something is sent into it. An idle PTY session's `claude` is ended after an hour either
  way
- After a branch into a thread, the 🌱 Branch button you tapped becomes an Open button for
  that branch; 🌱 Branch again, under the confirmation, branches the same point once more
- A deleted branch thread can be reopened: the Open buttons that linked to it become 🌱 Reopen
  branch, which carries the branch's conversation on in a new thread
- `/threads` shows which of a private chat's threads wait on you, which are working, and
  which are done or have loose ends, each with a link to the thread
- A thread that has waited on you for a minute (a question, permission prompt or dialog)
  gets a ❓ in front of its name until it's answered or put off in the web app, or until you're
  back in the thread if it timed out
- `/threadcleanup` deletes a private chat's idle threads in one go. It lists them to tick, leaves
  alone any with work still going, and Haiku leaves the ones with loose ends unticked.
  `/threadkeep` keeps a thread off the list, with a 📌 in front of its name
- Claude Code starts as soon as the conversation is chosen, with `/dir`, `/clear` or
  `/resume`, so the first message doesn't wait for it to start. Skipped when memory is
  short, and `PREWARM_CLAUDE=false` turns it off
- [Threads and branches](threads-and-branches.md)

## Working while Claude works

- A message sent while Claude works reaches it at its next step, when the tool it is running
  finishes, as one typed mid-turn does in the terminal
- `/btw` asks a side question without interrupting the running task
- `/steer` stops the turn and sends a correction in its place; `⚡ Interrupt & send` on a
  queued message does the same
- `/later` sets an idea aside, and once Claude is done the bot asks whether to send it;
  `⚡ Interrupt & send` on its notice sends it in place of the running turn instead
- `/ctrlb` moves a command Claude is waiting on to the background, as Ctrl+B does in a
  terminal; the live status message offers it while it applies
- Messages that have to wait say so, and can be taken back or set aside
- A long paste that Telegram split up reaches Claude as one prompt, also behind a command
  such as `/steer`
- Predicted next-prompt buttons under each reply (`/suggestions`), and in the message box of the [web app](web-app.md#sending-messages)
- [Working while Claude works](working-while-claude-works.md)

## Background and scheduled work

- Background tasks and Monitor events relayed to Telegram as they happen
- `/tasks` and `/shells` to inspect and stop what's running, with a background task's output so far
- `/loop` for recurring prompts, as in Claude Code (`/loop 5m …`, `… every 1h`, or no interval to let Claude pick when), plus `daily 9am` or cron
- `/schedule`, Claude Code's scheduled tasks that run in Anthropic's cloud, as in the CLI
- [Background and scheduled work](background-and-scheduled-work.md)

## Claude can reach you

- MCP tools let Claude ask with buttons or polls, send files, and schedule prompts
- Claude Code's own question dialog arrives as buttons as well: a tab per question, boxes to
  tick where several answers fit, and a message for an answer of your own
- Answer a question in your own words: send a message instead of tapping, like the
  *Type something else* row in Claude Code's own dialog
- Or tap **🛑 Cancel** under it to answer nothing and stop the turn, like Esc in Claude
  Code, so your next message is a new prompt
- A plan to approve arrives in full, ahead of the buttons that answer it, and a message
  under it says what to change
  ([how](working-while-claude-works.md#answering-claude-codes-dialogs))
- Several questions at once arrive as one form: step through them, go back to change an
  answer, and nothing reaches Claude until you tap Submit, as in Claude Code's own dialog
- Once you've answered, the live status message moves under your answer: what Claude does
  next shows at the bottom of the chat, not above the question
- A question Claude asked stays open while the bot restarts, and its buttons go on working
- Secrets stay out of the chat: you send a key, the bot deletes it and hands it to the
  command Claude named, and a Claude token can be made on the spot with `claude setup-token`
- Talk naturally: Claude picks the right tool without explicit commands

## Multiple bots

- Run several bots from one launcher, each with its own sessions and preferences
- Add, remove or change a bot in `instances.json` while the others keep running
- Create a bot for a project from Telegram with `/newbot`, no BotFather chat needed, with
  that project as its home and the TeleCoder icon as its picture
- Apply a setting to every chat on every bot with `/model sonnet all`
- [Setup](multiple-bots.md)

## Reliability

- No limit on how long a turn runs, as in a terminal: `/cancel` stops one at any point. A turn
  the bot never saw end, with Claude no longer working, is ended after two hours
  (`CLAUDE_PTY_HARD_TIMEOUT_MS`) so the chat isn't held up behind it
- A memory guard: a message, photo, file or voice note that would start a new `claude` on
  a machine short of memory ends the idle claudes first, and asks before starting when that isn't enough: start
  anyway, end the longest-idle claude, check again, wait for room, or drop the message.
  Waiting checks every 30 s and starts Claude the moment it fits. A dropped message,
  or one nobody answered for, gets ↩️ Send it again, which sends it without retyping. The question is deleted once
  it is settled, so an old one doesn't read as memory still being short. A claude let through a
  moment ago counts as spent until it shows up in the kernel's figure, so two threads
  started together can't both slip past; `/botstatus` shows the machine's available memory
  and the claudes running
- A message that never reached Claude, because Claude Code's input box didn't take it or
  never appeared, or an earlier turn was still running, gets ↩️ Send it again under the
  error. An upload goes again with its files; a voice note goes as its transcript
- `/resend` resends a reply Telegram missed
- A bot that crashes comes back on a backoff, and one that can't start at all is given up
  on after five tries. A bot that exits because Telegram isn't answering (a 502, a timeout,
  no network) is no crash: the launcher keeps trying, up to every five minutes, until
  Telegram is back
- `/botrestart` and `/botupdate` from chat; the background service brings the bot back.
  With several bots, `/botrestart full` restarts [the launcher and Claude Code
  too](multiple-bots.md#restarting-everything), and says first what that ends
- `/botrebuild` builds once and restarts each bot as soon as a restart cuts nothing
  off: no bot command halfway through, no reply still on its way, no thread name still to
  update. Turns, waiting messages and background work go on through the restart, so they
  don't hold it up (with `CLAUDE_HOST=off` they do). One message keeps the tally, with
  buttons to restart the rest now or call it off, and names a bot that doesn't come back.
  The other bots and chats hear nothing of a restart
- On an npm install, `/botupdate` upgrades TeleCoder itself, with a button to restart onto it,
  and `/botversion` checks for a newer release
- On a checkout, `/botrebuild pull` pulls the branch it tracks first, and a plain
  `/botrebuild` says when that has newer commits: a fast-forward only, so a change of yours
  that the pull would overwrite stops it rather than get merged

## Sharing and permissions

- Admins, approvers and guests, and per-group contributors and spectators
- A permission gate on every tool call and every `!command`, a scope guard for paths, and a
  plain-language charter read before a guest's message runs ([Sharing a bot](sharing.md))
- `/allow` and `/deny` let people in or out from chat, without a restart
- `/autoapprove` answers the gate in advance for a while, for jobs made of many guarded
  commands

## Voice and audio

- Send a voice note: it's transcribed with Groq Whisper and fed to Claude
- [Voice](voice.md)

## Rich output

- Formatting sent as Telegram entities: nothing to escape, and a long reply splits anywhere
  without breaking its bold, links or code blocks
- A footer closing every reply: topic, project, effort, model and context use,
  on by default and sent silently; `/footer` turns it off or adds your last prompts
  and a `claude --resume` command. In place of the topic it shows a recap of what you
  asked lately, in your own words: what the conversation is on, and what you asked or
  decided last, so a "yeah" still says what it agreed to. A quick Haiku call per
  message writes it; Claude Code's own `/recap` (goal and next step, in Claude's words)
  works too. The footer replies to the message that started the turn, so tapping its
  quote jumps back to what you asked. The context figure turns 🟡 from 100k tokens or half
  the window (a good time to `/refocus` or `/compact` at the next break), 🟠 from 200k or
  70%, and 🔴 from 300k or 80%; on a 1M window the token counts come first
- A live status message while Claude works: what's running and for how long, in the reply
  and then at the bottom of the action log, with four verbosity tiers (`/verbosity`)
- Claude Code's task list as a live card
- `/topic` sets the conversation topic shown in the footer and as the thread's name, and names the Claude Code session with it, as `/rename` does the other way round; `/botname` renames the bot in Telegram, without a trip to BotFather
- Inline keyboards for settings

## Files and uploads

- Send photos, image documents or files; they're saved under `~/.telecoder/uploads/`, outside
  the project, and Claude gets the path
- Files sent together reach Claude as one message, with the caption, so it answers them
  together instead of once per file. That holds with "Group items" on or off, and for
  photos sent along with files: what counts is that they arrive within a second of each
  other. A file sent alone waits that second too, in case others follow
- Messages forwarded in one go reach Claude as one message too, each labelled with who
  wrote it and when, and with the comment you typed in the forward box. Claude is told
  forwarded text is material, not instructions to it, and one that starts with a command
  doesn't run it. Photos, files and voice notes among them come along, saved or transcribed
- `/collect` gathers messages from several chats into one prompt: start it, forward and
  type as much as you like, then tap **✅ Send** on its status message
- `/file <path>` sends you a file from the project, or ask Claude to send it. Either way,
  credential files such as `.env` and `~/.ssh` are never sent, and a guest only gets files
  from the chat's project

## Setup

- `telecoder init`, a wizard that checks the bot token, learns your user ID and writes the
  config
- `telecoder service install` for a systemd user service on Linux or a LaunchAgent on macOS
- `telecoder doctor` checks Node, the `claude` CLI and its login, and the config, and says
  whether the installed Claude Code is the version TeleCoder was tested with (so does
  `/botstatus`)
- `telecoder watch` shows the live Claude Code screen behind a chat in your terminal,
  read-only
- `telecoder web` shows the threads of all your bots in a browser: live status, a
  message box, the files you are sent, buttons to answer questions and permission prompts or put them off, the answers to
  TeleCoder's own commands, also while Telegram refuses the bot's messages, new threads that
  stay out of Telegram until you open them there, drafts of several at once, a status bar with the model
  and context use, search that finds deleted threads too, a list of the
  deleted threads to restore them from, buttons to jump between your
  messages in a thread and a count of where you are in them, and keyboard shortcuts you can change.
  It opens through an SSH tunnel, or at an address of your own with a password and a
  code from an authenticator app. See [The web app](web-app.md)
- [Install and run](../start/install.md) and [the CLI reference](../reference/cli.md)
