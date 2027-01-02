---
title: Threads and branches
description: A Claude session per thread, branches to try another approach, and the tree that keeps track of the branches.
sidebar:
  order: 2
---

## A session per thread

Every thread is its own Claude session, with its own project, model and settings. Run
several tasks side by side and switch between them like chats; they don't wait for each
other. The main chat, outside any thread, is a session of its own too.

Two ways to get threads:

- **A private chat with Threaded Mode.** Turn it on for your bot in
  [@BotFather](https://t.me/BotFather)'s Mini App, then send `/botrestart`.
  ([Get started](../start/get-started.md#5-turn-on-threads) has the steps.)
- **A group with topics.** Each topic is a session. Handy for
  [sharing a bot](sharing.md).

A new thread starts a new conversation. `/dir` moves only the thread you're in, since
each thread is its own conversation in its own project.

### Where new threads start

- **The chat's choice.** `/dir <path> new` moves this thread and starts every new thread in
  this chat there too; `/dir new` alone does that for the project you're in. The
  confirmation of a `/dir` in a thread also offers 📌 **Start new threads here**. Threads
  you already have stay where they are. On a bot without a home project, the first `/dir`
  in a thread makes the choice by itself, since new threads would otherwise have nowhere to
  start; later ones leave it alone.
- **Otherwise the bot's home project** (`HOME_PROJECT`, set on every bot made with
  `/newbot`). Choosing the home project with `new` takes the chat's choice away again.
- **With neither**, pick one with `/dir` first.

The favorites `/dir` shows are one list per chat, the same in every thread and on every
bot.

### Thread names

In private chats the bot names each thread after what it's about, as
`project · topic`, and renames it as the topic changes (at most once a minute). A name you
type yourself is never overwritten. Group topics keep the names you give them.

A thread that has waited on you for a minute, on a question, a permission prompt or one of
Claude Code's dialogs such as plan approval, gets a ❓ in front of its name, so the thread
list shows where you're needed. It comes off once you answer, or when you put the question off in
[the web app](web-app.md#threads-and-their-status). A question that times out
unanswered keeps it until you next send something or tap a button in that thread. A
question you answer within the minute doesn't rename the thread at all, since each rename
leaves a notice in it.

The topic comes from a quick Haiku call on each message. Turn that off with
`AUTO_TOPIC_HAIKU=false`, or set the topic yourself with `/topic`.

A topic you set with `/topic` is also the name of the Claude Code session, the one
`claude --resume` and `/resume` list it under, as if you had typed `/rename` with it. And
`/rename` sets the topic, so the thread and the status line follow. A topic the bot picks
on its own does not rename the session.

## Model and effort

`/model` and `/effort` reach as far as you ask. Picking from the menu, or a bare
`/model opus`, sets the thread you're in. A word at the end reaches further:

| Command | Sets |
|---|---|
| `/model opus` | This thread only |
| `/model opus new` | This thread and every new thread in this chat. Threads that picked their own keep it. |
| `/model opus chat` | Every thread in this chat, including ones that picked their own |
| `/model opus all` | Every chat and thread on every bot (admins only) |

The confirmation has buttons for each wider level, so you can try a model in one thread
and then tap **All threads here** or **Everywhere** to keep it. `/effort` works the same
way: `/effort high new`.

A wider level clears the narrower choices under it. After `/model opus all` every thread
is on Opus, whatever it or its branches picked before. Branches and spinoffs carry over a model
picked in their thread, and otherwise follow the chat's.

To start one thread on another model, type `/model fable` in the **All** view. Telegram
opens a new thread for anything typed there, and the command sets just that thread; new
threads after it keep the default. `/model opus new` typed there sets the default instead,
and the confirmation offers to delete the thread it opened.

Threads with a conversation open switch on their next message, keeping the conversation.
A thread in the middle of a reply finishes it on the old model and switches afterwards.
`/model` with no argument and `/info` say where the current model comes from: this
thread, the chat's default, the default everywhere, or Claude Code's own default.

## Branches

A branch copies the conversation up to some point into a new session. The original carries
on unchanged.

- **`🌱 Branch` under a reply** branches from that reply. Every reply ends with one, including
  a reply to a background task that reported back between your messages.
- **`/branch`** branches from where the conversation is now. `/branch <prompt>` also starts the
  branch on that prompt, so you don't have to go there and send it. Sent while Claude is busy, it
  waits for the reply and branches after it.

With threads on, the branch opens straight away in a new thread named `🌱 project · topic`,
starting with a banner that recaps where it picks up. The `🌱 Branch` button you tapped
then becomes **Open 🌱 …**, so tapping it again opens the branch you made and doesn't make
another. The "Branched into" reply under it has the same Open button, and a
**🌱 Branch again** button for a second branch from the same point. Without threads, you choose between
a **new branch here** (your current conversation goes to `/resume`) or handing the branch
to one of your [other bots](multiple-bots.md), which gets an offer to accept it. A prompt sent
with `/branch` goes in once you've chosen, or once the other bot's offer is accepted.

A message you send while Claude is busy gets a **`🌱 Ask in a branch`** button: it asks in
a branch of the conversation as it was before the running turn, so you don't have to wait.

## Spinoffs

```
/spinoff write the migration for the new settings table
```

`/spinoff` splits a task off into a new thread. The new thread compacts the conversation
around that task, then starts on it, while this thread carries on. Send it as a reply to
one of the bot's messages to spin off from that earlier point. Spinoffs need threads. To start
on a task with the whole conversation instead, use `/branch <prompt>`.

When you don't need the full conversation any more, `/refocus <task>` does the same in this
chat: it compacts the conversation around the task, then starts on it. That differs from a
plain `/compact` followed by the task, because the summary is written for that task, so it keeps
what the task needs and drops the rest. The task can be a short reply to the last message,
like `/refocus yes, make it` after Claude asked whether to: the summary keeps that question,
so the reply still makes sense. `/spinoff` does the same. What you send while the
conversation is being compacted goes to Claude after the task.

## The tree

`/tree` draws the conversation's branches:

```
🌳 webapp — 3 branches
A Add a dark mode toggle ·4
├ B Use CSS variables ·2 ▸
└ C Use a theme provider ·3
  └ D Persist the choice ·1 📍
```

Tap a letter to open that point, then:

- **▶️ Carry on this branch**, at a branch end. If the branch lives in another chat or
  bot, you carry on a copy and the original stays as it is.
- **🌱 New branch from here**, at any point.

These load in the current chat, replacing its conversation (which goes to `/resume`).
Only `🌱 Branch`, `/branch` and `/spinoff` open new threads.

## Getting back to earlier work

- **`/resume`** lists every Claude Code session for the project, including ones you
  started in a terminal. Add words to search, or `🌐 All projects` to look wider.
- **`/history`** re-sends the last few exchanges in full.
- **`/prompts`** lists your prompts, and branches from any of them.
- **`/terminal`** gives you the line to carry on in a terminal. It branches the session, so
  the chat keeps going too.
- **`/clear`** starts fresh in the same project, at once. The old conversation stays in `/resume`, and `/clear <name>` gives the new one a topic.

## Going back in the same thread

`/rewind` is Claude Code's own command, and the only one here that can undo file changes.
It lists your prompts, each with what going back to it would do to the code. Tap one, and
choose what to restore:

- **Restore code and conversation**: the thread carries on from before that prompt, and
  the files Claude edited since are put back as they were.
- **Restore conversation**: the same, with the files left alone.
- **Restore code**: only the files go back.
- **Summarize from here** or **up to here**: keep a summary in place of those turns.

The bot then says what was restored. In a terminal the prompt you went back to is put in
the input box to edit and send again. Here it isn't sent: send it yourself, changed or not.

Only edits Claude made with its file tools are restored. Files changed by a shell command
(`sed`, `git`, a build) stay as they are, and a restored file goes back whole, so anything
else that changed it since is lost. The turns taken back stay in the session log, but
`/history` and `/prompts` no longer show them. `/tree` still counts them in the stretch they
were in.

To try another direction and keep this one, use `/prompts` or `/tree` instead: they branch
into a copy and never touch files.

## Deleting a thread

`/threaddelete`, sent inside a thread, deletes it with all its messages and ends its
session, stopping a turn that's still running. The conversation stays on disk, so
`/resume` in any chat can still pick it up, and the [web app](web-app.md#restoring-a-deleted-thread) can restore
the thread. `/threaddelete -y` skips the confirmation.

### Reopening a deleted branch

When the deleted thread was a branch, the messages that link to it in the thread it came
from (the reply you branched from and its "Branched into" reply, the `/spinoff`
confirmation or the "Asked in a branch" note) get a **🌱 Reopen branch** button in place
of their Open button. Tapping it opens a new
thread that carries on the branch's conversation where it was when the thread went, with
the settings of the thread you tap it in, and the button links to the new thread from
then on. Telegram doesn't let a button like this take you there, so tap the button once
more, now an Open button, to go to the new thread. This works for threads deleted with `/threaddelete` or
`/threadcleanup` straight away, and for threads deleted by hand within a minute or so, once
TeleCoder has noticed (see below).

## Which threads need you

`/threads` lists the chat's threads in groups, each linked to its thread. One that you started in
[the web app](web-app.md#starting-a-thread) and isn't in Telegram says *web app only*:

- **❓ Waiting on you**: a question, permission prompt, Claude Code dialog, secret request or
  poll is open, or timed out and you haven't been back to the thread since, or a message set
  aside with `/later` asks whether to send it. Before it asks, a message set aside doesn't
  count. The longest wait comes first.
- **💤 For later**: it waits on you too, but you put that off in the web app.
- **⏳ Working**: a turn is running, messages wait for one, or a background task runs.
- **🔸 Loose ends** and **✅ Done**: the thread has finished. Haiku reads the end of each, as
  for `/threadcleanup`, to tell finished work from a question you didn't answer or a next
  step you didn't take up. It keeps its verdicts until a thread moves on, so another
  `/threads` only asks about threads that changed. Only the 40 most recently used are read;
  older ones are listed as not checked.

**🔄 Refresh** updates the list, and **🧹 Clean up** opens `/threadcleanup`'s list for every
idle thread. `/threads` works in private chats only.

## Spring cleaning

Threads pile up. `/threadcleanup` deletes the ones you're done with in one go: it lists the
chat's threads that have been idle for two days or more, oldest first, as buttons to tick,
and deletes the ticked ones when you tap **🗑️ Delete**. `/threadcleanup 12h`, `/threadcleanup 7d` or
`/threadcleanup 2w` set the idle time, and `/threadcleanup 0` lists every idle thread.

Some threads are left off the list, since deleting them could lose something:

- the thread you send `/threadcleanup` in
- threads marked with `/threadkeep`
- a thread with a turn running, messages waiting or a message set aside with `/later`
- a thread with a background task running or a schedule
- a thread used more recently than the idle time

Haiku reads the end of each listed thread and guesses whether the work in it is finished.
A thread where it sees loose ends, like a question you didn't answer or a next step you
didn't take up, starts unticked and marked ⚠️. It's only a guess, so look the list over
before you tap **🗑️ Delete**. Every thread is checked again just before it goes, and one
that has been used since the list went up is kept. Each one is deleted the way
`/threaddelete` does it, so the conversations stay on disk for `/resume`.

`/threadkeep`, sent inside a thread, keeps it off the list for good and puts a 📌 in front of its
name. A name you gave the thread yourself stays as it is. `/threadkeep off` undoes it.

`/threadcleanup` works in private chats only. A group's topics are everyone's, so delete those
one at a time with `/threaddelete`.

## Threads deleted by hand

Deleting a thread from Telegram's own menu works too, but Telegram doesn't tell the bot.
So in a private chat TeleCoder checks for itself: about once a minute it asks Telegram about
each thread it knows, in a way that posts nothing, and ends the session of any thread that
is gone. A branch's link then offers to reopen it, as above. Until that check comes round, a
link to the thread just doesn't open it.

In a group, TeleCoder notices the first time it tries to send something into the deleted
topic, and ends the session then. A topic deleted while idle sends nothing, so its `claude`
process is ended once it has been idle for an hour (`CLAUDE_PTY_IDLE_TIMEOUT_MS`), as is
any other idle session's. That costs the next message there a few seconds while the
conversation resumes, and nothing else. A session with a turn, a background task or a
background shell still running is left alone.
