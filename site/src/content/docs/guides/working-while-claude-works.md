---
title: Working while Claude works
description: Ask a side question, correct the turn, or set an idea aside, without waiting for Claude to finish.
sidebar:
  order: 3
---

Claude often works for minutes at a time. You don't have to wait for it.

## Ask on the side: `/btw`

```
/btw which file has the retry logic?
```

`/btw` is Claude Code's own `/btw`: it answers a question alongside the running task, without
interrupting it. It answers from the conversation so far, with no tools, so it reads no
files and changes none, and the question and answer don't become part of the conversation.
It works whenever the thread has a conversation, whether or not a turn is running. The
answer arrives whole, in Markdown, however long it is. One that a restart of the bot cuts
off is asked again by itself.

## Correct the turn: `/steer`

```
/steer use the existing date helper instead
```

`/steer` stops the running turn and sends your text in its place. Claude keeps what it had
already done, so the text can be a correction to it. With nothing running, it's an ordinary
message.

## Set an idea aside: `/later`

```
/later also add a test for the empty case
```

`/later` keeps the idea without sending it. When Claude is done, the bot asks
*"You set this aside. Still want to send it?"* with **📤 Send** and **🗑 Drop**. Edit your
message first to change what goes out. `/later` on its own lists what's set aside.
Set-aside messages survive `/cancel` and restarts.

To send it before the question comes, use the buttons on its *🔔 Set aside* notice. While
a turn is running, **⚡ Interrupt & send** stops the turn and sends it now, as `/steer` does.
While nothing is running, **📤 Send now** just sends it. A message set aside with **🔔 Ask me
after** gets the same buttons.

## Don't wait for a command: `/ctrlb`

Claude sometimes waits on a command that takes a while, like a test run or a build. In a
terminal, Ctrl+B moves that command to the background. Here `/ctrlb` does it. The command
keeps running, Claude carries on with the rest of the turn at once, and it is told the
result when the command ends.

While that's possible, the live status message says so under the running command:

```
⏳ 💻 Running [42s]
npm test
  ⎿ /ctrlb to run in background
```

Tap the command there, or type it. The line is there for as long as Claude Code shows its
own *ctrl+b to run in background*, which is a few seconds into a command, and for a
subagent Claude is waiting on as well. Sent at any other moment, `/ctrlb` presses nothing.

The command then counts as a background task: [`/tasks`](background-and-scheduled-work.md#background-tasks)
shows its output so far and can stop it. To stop it instead of keeping it, `/cancel` stops
the turn and the command with it.

## When Claude asks you something

When Claude asks you a question with buttons, you can also answer it in your own words,
like the *Type something else* row in Claude Code: send your answer as a message. It goes to
Claude as your answer, not as a new prompt, and the bot reacts to it with 👌. In a form
of several questions, it answers the question on screen and moves on to the next. With
several questions open, reply to the one you mean. In a group, reply to the question
rather than @mentioning the bot. Commands such as `/cancel` still work, and a path like
`/etc/hosts` counts as an answer.

To leave the question unanswered instead, tap **🛑 Cancel** under it. That works like Esc
at Claude Code's own question dialog: the question closes, Claude's turn stops, and your
next message is a new prompt. Messages already waiting behind the turn still go through
afterwards, unlike with `/cancel`, which drops them. Claude Code's own question dialog
gets an **Esc — cancel** button that does the same.

Claude can also ask while no message of yours is being worked on, for instance when a
background command has ended.

A question stays open while the bot restarts, if [Claude Code keeps running through
that](multiple-bots.md): its buttons still work, and an answer you give in the meantime
counts. The same goes for a poll, a permission prompt, a request for a secret and Claude
Code's own dialogs.

## Answering Claude Code's dialogs

Claude Code's own dialogs arrive as buttons too: a permission prompt, a menu like `/mcp`
or `/config`, a question Claude asks, a plan to approve. Some also take a message.

A dialog too tall for Claude Code's screen arrives without its top. The message then starts
with how many lines are missing.

When a dialog opens partway through a turn, what Claude has written so far is posted above
it, and the rest of the reply arrives under it as a new message once you have answered.

A dialog nobody answers within the question timeout
([`QUESTION_TIMEOUT_MINUTES`](../reference/configuration.md), ten minutes unless set) stays
open in Claude Code, and the bot stops waiting on the turn, so the chat is free again. The
dialog's message loses its buttons and ends on a ⏱️ line saying so; nothing has failed. Your
next message brings the dialog's buttons back. Answer them and Claude carries on with the
turn it was in: any further dialog it opens arrives as well, what it goes on to write is
posted when that turn ends, and your message is delivered after it.

A restart of the bot doesn't count as nobody answering. The dialog keeps its buttons and the
time it had left, and an answer from while the bot was away is pressed once it is back. If
the dialog was gone by then, its message says so.

At a permission prompt, send what Claude should do instead:

```
don't drop the table, rename it
```

That answers **No** with your note, like *No, and tell Claude what to do differently* in
the terminal, and Claude carries on with it. A message never answers Yes. To approve and
add something, tap Yes and send the rest as a message.

A dialog with a text field (`/add-dir`'s path, `/export`'s file name, the search in
`/config`) takes a message as what to type there, in place of what the field holds. The
dialog then comes back as it stands, with the path's completions or the settings that
matched, and nothing is added or saved until you tap.

A question Claude asks you comes with its choices as buttons. Send a message instead to
answer in your own words, as *Type something else* does in the terminal. Several questions at
once are a tab each, with a **Submit** tab to review and send them. Where a question takes
more than one answer, each tap ticks a box, a message adds an answer of your own, and
**Submit** moves on.

A plan to approve comes in two messages: the plan itself, in full, then the question with
its buttons. Claude Code's screen holds only the end of a long plan, so the bot reads the
plan from the file Claude Code keeps it in. A very long one arrives as that file. A message
says what to change: it goes back to Claude as *Tell Claude what to change* does, plan mode
stays on, and the changed plan is posted when Claude asks again. A tap on *Tell Claude what
to change* asks for that message. Under the request, *Send it back with no note* turns the
plan down as it stands, which ends the turn, and *Back to the choices* shows the plan's
buttons again.

A dialog with tabs shows them under its heading, the open one in brackets, and has a
button for each of the others. `/config` opens Claude Code's settings on its Config tab,
with Status and Usage one tap away. Its permission rules are a dialog of this kind too:

```
/permissions
```

That is Claude Code's `/permissions`, with a tab each for the rules that allow, ask and
deny. Tap **↓ — select** to move from the tabs into the list, then a rule to delete it, or
*Add a new rule…* and send the rule as a message.

`/cc` runs Claude Code's command where the bot answers to the same name: `/cc model` is
Claude Code's own model picker, `/cc usage` its usage dialog. The bot's own permission
gate is `/gate`.

Three of those change session inside the Claude Code that is already running: `/cc clear`,
`/cc resume` and `/cc branch`. The bot follows the chat into the session Claude Code moved
to, and the conversation you left stays in `/resume`. The difference from the bot's own
`/clear` is what keeps running: the bot's starts a fresh Claude Code, and `/cc clear`
keeps the one you have, so a background task carries on and reports in the new
conversation.

## Messages that have to wait

A message you send while Claude is busy, and not waiting on an answer from you, is queued,
and the bot says so: *⏳ Queued behind the running turn.*

A plain text message doesn't have to wait for the turn to end. As in the terminal, Claude
reads it at its next step: when the tool it is running finishes, the message goes to it
along with that tool's result, and the reply you get is the turn's own. The notice then
reads *📨 Passed to Claude, in the turn that was running.* and stays under your message. A
turn that runs no further tool leaves the message queued, and it goes as the next prompt.

A voice note, a file, forwarded messages, a slash command, a `!` line, a text of more than
about 10,000 characters and a tap on a 💡 suggestion wait for the turn's end, and so does
everything behind one of them, so messages never overtake each other. On a bot with guests,
only the person whose turn it is, and the admins, can add to a running turn.

Until Claude has the message, the notice has these buttons:

- **🗑 Take back**: withdraw it.
- **🔔 Ask me after**: set it aside, as `/later` does.
- **💬 Ask as /btw**: ask it on the side instead, when it's nothing but text.
- **🌱 Ask in a branch**: ask it in a branch of the conversation as it was before this turn,
  in a new thread. ([Threads and branches](threads-and-branches.md))
- **⚡ Interrupt & send**: stop the turn and send it now, as `/steer` does.

Editing a waiting message changes what gets sent, also when it waits together with others,
as a comment on forwarded messages does.

A restart of the bot doesn't lose what's waiting, and neither does a crash. The turn they
wait for goes on, if [Claude Code keeps running through it](multiple-bots.md), and then the
messages go to Claude in the order you sent them, followed by what you sent while the bot was
away. When that was more than an hour ago, or the bot kept crashing, it asks about each one
first, with **📤 Send** and **🗑 Drop**.

## Stopping

`/cancel` stops the turn and drops the messages waiting behind it. It works from the moment
you send a message, so also on a voice note that is still being transcribed. Set-aside
messages stay. `/botstatus` answers straight away even mid-turn, so you can
tell a busy bot from a stuck one: it shows how many `claude` processes the bot has running
and how many are working on a reply.

## Smaller things

- **Long pastes**: Telegram splits a long message into parts. The bot glues them back into
  one prompt, also behind a command such as `/steer`.
- **Suggested next prompts**: the prompt Claude Code predicts you'll send next
  can appear as a `💡` button under the reply. Turn it on with `/suggestions`. The
  [web app](web-app.md#sending-messages) shows it in the message box by itself.
- **Voice notes**: talk instead of typing. See [Voice](voice.md).
