---
title: Background and scheduled work
description: Follow background tasks and monitors from Telegram, and run prompts on a schedule.
sidebar:
  order: 8
---

## Background tasks

When Claude starts something in the background (a long build, a subagent, a monitor that
watches a log), you see it in the chat: one card, **📡 Background
activity**, that updates in place: what just happened, and under it, marked ⏳, what's
still running and for how long. It moves to the bottom of the chat, so your phone notifies
you, when a monitor fires, something fails, or a long task finishes. If nothing was posted
below it, the card moves whole and the old one goes, so you keep one card; if something
was, the old card stays where it is, saying the tasks still running go on below. In the
turn's own log, a shell command Claude
sends to the background shows **Running in the background** where its output would be, the
line Claude Code's terminal shows under the call.

- **`/tasks`** lists the background tasks, with details per task. **📄 Output**
  on a task shows what it has printed so far, the way Enter on a task in Claude Code's own
  `/tasks` does, and **🔎 Ask claude** shows Claude Code's own list, with a button per row
  that opens that row's output (for a background agent, its progress and prompt). That
  list also covers work the bot never saw start, such as a shell Claude backgrounded on its
  own or anything from before the bot's last restart.
- **`/shells`** lists the background processes and stops them.

When a background task reports back, Claude can pick it up by itself, and its answer
arrives like any other reply.

Under the launcher ([several bots](multiple-bots.md), or one bot in an `instances.json`),
background tasks keep running while the bot restarts. A bot that runs on its own takes
them down with it.

## Scheduled prompts

```
/loop 30m is the deploy finished? Tell me when it is
/loop check the overnight CI runs and summarise failures every 1h
/loop daily 9am check the overnight CI runs and summarise failures
/loop mon,fri 17:00 -- update the changelog --label "changelog"
```

`/loop` is Claude Code's own command, read the same way: an interval first, or an
`every` clause at the end. Each run puts the prompt into the thread's current
conversation, under a **🔔 Scheduled** header, and the reply streams in as usual. An
interval runs it once straight away, as Claude Code does; a time of day waits until due.

- **When**: `<N>m` or `every <N>m` (or `s`, `h`, `d`) first, `every 20m` or
  `every 5 minutes` last, or `daily`, `weekdays`, `weekends` or days like `mon,wed,fri`
  followed by a time, or a five-field cron expression. Times are the machine's local time.
- **No interval**: `/loop check the deploy` goes to Claude Code's own `/loop`, which
  runs the prompt and lets Claude pick when to run it again: soon while something is
  moving, later when it's quiet, and not at all once it's done. Each run comes to the
  chat as a reply headed *⏰ Claude resuming /loop wakeup*; a run with nothing to say
  posts nothing. The wake-up lives in this thread's `claude`, so the bot keeps that
  running until it fires. It survives a restart of the bot under the launcher
  ([Multiple bots](multiple-bots.md)); a bot that runs on its own loses it. Such a loop
  isn't in `/loops`: tell Claude to stop it.
- **Options**: `--max-runs N` (default 50, at most 500) and `--label "..."`.
- **Limits**: at least a minute apart, and 10 per thread. A schedule turns itself off
  after three failures in a row.
- **`/loops`** lists them, with a button to stop each.

Schedules survive restarts, but fires missed while the bot was down aren't made up. A fire
that comes due while Claude is busy waits its turn.

Claude can schedule prompts too: ask it to *"check this every hour"*, and the
loop shows up in `/loops` like your own.

### Cloud scheduled tasks

`/schedule` is Claude Code's own command for scheduled tasks that run in Anthropic's
cloud, which it used to call routines. It works here as in the terminal: Claude creates,
lists, changes and runs them for you. Such a task runs on Anthropic's servers whether or
not the bot is up, and its runs don't report to the chat; you find them on claude.ai. For
a prompt that runs in this thread's conversation, use `/loop`.

## Unattended jobs

A command that needs your approval still asks, even in a scheduled turn, and the turn waits
for your tap. For a job made of many guarded commands, `/autoapprove 2h` answers those
questions in advance for up to four hours. Destructive commands, such as wiping a disk or
dropping a database, ask regardless.
