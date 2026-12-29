---
title: Multiple bots
description: Run a bot per project from one process with instances.json, /newbot and a home project per bot.
sidebar:
  order: 4
---

One launcher can run several bots, each in its own worker with its own sessions and
preferences. That lets you keep separate conversations going, and hand one from bot to bot
with `/branch`.

List the bots in an `instances.json` next to your `.env`: `~/.telecoder/instances.json`
for an npm install, or the checkout's root when running from source. Each bot gets its token
and any settings that differ from the shared `.env`; the annotated
[`instances.json.example`](https://github.com/telecoderbot/telecoder/blob/main/instances.json.example) (also in the npm package) shows the
format, including a list of tokens that becomes numbered bots.

```bash
# npm install
cp "$(npm root -g)/telecoder/instances.json.example" ~/.telecoder/instances.json
telecoder start            # runs every bot in instances.json when there is one
                           # (--single or --multi to choose); the service does the same

# source checkout
cp instances.json.example instances.json   # gitignored
npm run dev:multi                          # or, after a build: npm run start:multi
```

The launcher keeps watching `instances.json` while it runs. Add a token and that bot
starts; take one out and it stops; change a bot's token or settings and only that bot
restarts, picking its sessions back up. The rest carry on. A file that doesn't parse, or
lists no bots, is ignored until it's fixed, so a half-saved edit takes nothing down.

A bot that crashes is started again after 1, 5, 15 and 60 seconds; after a fifth crash in
a row the launcher gives up on it until its entry changes or the launcher restarts. A bot
that exits because Telegram didn't answer isn't counted as crashing: it is started again
after 5, 15 and 60 seconds and then every five minutes, for as long as the outage lasts.

Restarting a bot, or all of them, leaves Claude Code running. Each thread's `claude` runs
in a process of its own beside the bots, the Claude host, and the restarted bot goes on
with it. A turn that is running carries on in the same live message, and its reply arrives
as usual, also when Claude finished in the seconds without a bot. Background tasks keep
running, a self-paced `/loop` keeps its next wake-up, and [a question Claude
asked](working-while-claude-works.md#when-claude-asks-you-something) stays open.
[Messages waiting behind the turn](working-while-claude-works.md#messages-that-have-to-wait)
keep their place in line. The same goes for a bot that crashed. So there is no need to
wait for a quiet moment: `/botrebuild` restarts every bot, and waits only for the little a
restart would still cut off, such as a bot command halfway through.

You hear of a restart only in the chat you asked for it in: the message that says it's
under way ends up saying that the bots are back, on which version, and names any that
isn't. After an update or a change of settings that
alters how `claude` is started, a thread gets a new `claude` with its next message, in the
same conversation, once it has no background work.

Two things do end every `claude`: [restarting everything](#restarting-everything), and a
crash of the Claude host, after which bots use it again from their next restart.
`CLAUDE_HOST=off` runs each `claude` inside its bot, as for a bot that runs on its own:
those end when the bot restarts, and conversations carry on with the next message. A turn
that was running then is cut off, and the chat says so, with the prompt it was on.

A bot can also create bots, so a new one for a project costs a tap rather than a
BotFather chat. Turn on Bot Management Mode for one bot in [@BotFather](https://t.me/BotFather)'s
Mini App, then send it `/newbot <project>`, or ask Claude for a bot for a project in
a private chat with it. It offers a button that opens Telegram's
create-a-bot screen with a name and username filled in; once you confirm, it fetches the
new bot's token, restricts the bot to you, gives it the TeleCoder icon as its profile
picture, and adds it to `instances.json` with
`HOME_PROJECT` set, which the launcher picks up. A bot with a `HOME_PROJECT` starts
conversations there without a `/dir` first, and leaves that project out of its thread
names and its display name. Telegram has no API to turn on threads for a bot, so for a
bot with threads, turn on Threaded Mode for it in the same Mini App: the new bot sends
you the steps with your first message, and says so once they're on. `/newbot` rewrites
`instances.json`, so it refuses a file with `//` comments rather than lose them.

### Restarting everything

`/botrestart full` restarts the launcher itself, with the Claude host and every bot. You
need it when an update changed the launcher or the host (`/botversion` and `/botstatus` say
so), for a setting the launcher reads only when it starts, such as `CLAUDE_HOST`, or when
restarting the bots didn't help. It ends every `claude`, so it first lists the bots with a
turn running, background tasks or a `/loop` waiting to run again, and asks. Conversations
carry on with the next message.

TeleCoder exits for this and counts on whatever runs it to start it again: pm2, systemd or
launchd. In a terminal, or under a unit that wouldn't, it says so and stays up. When it
can't tell, the question says that too. `pm2 restart telecoder` on the server does the
same without asking.

## A home project per bot

`HOME_PROJECT` ties a bot to one project, which suits a bot per project. Set it in that
bot's entry in `instances.json` (`/newbot` does), as an absolute path or one relative to
`WORKSPACE_DIR`. See [Configuration](../reference/configuration.md#core).
