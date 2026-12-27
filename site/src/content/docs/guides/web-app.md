---
title: The web app
description: The threads of all your projects in a browser, fast and keyboard-driven, with their live status, search and your own shortcuts.
---

`telecoder web` shows the threads of all your bots in a browser on your computer: your projects,
the threads in each with their live status, search, and the conversations themselves. It's made for the keyboard, and
threads open at once.

It's a prototype and **read-only**: you still send messages and answer questions in Telegram.
It's also separate from your bots. Nothing runs until you start it, and stopping it changes
nothing for them.

## Open it

The app listens on a socket on the server that only your user can open. SSH takes your
browser there. On the computer your browser is on, run:

```bash
ssh -t -C -o ExitOnForwardFailure=yes -L localhost:8722:/home/you/.telecoder/web.sock you@server telecoder web
```

and open the link it prints, `http://localhost:8722/#…`. What follows the `#` is the key to the
app. Your browser keeps it, so after the first time <http://localhost:8722> is enough. Ctrl+C
stops both the app and the tunnel. `telecoder web` on the server prints the exact path of the
socket.

In Chrome or Chromium, install the page as an app (the menu, then *Cast, save and share*, then
*Install page as app*), or start it with `google-chrome --app=http://localhost:8722`. It then
has its own window. In a normal tab, Chrome keeps keys like Ctrl+Tab for itself. Open the link
with the key in a normal tab of the same Chrome first: the app's window has no address bar, and
it uses the key that tab kept.

## Projects

Down the left side are your projects, each with an icon and its name. A project is a
directory, so two checkouts of the same repository are two projects, and the name then says
which is which (`old/shop`, `dev/shop`). Going to a project opens the thread you last had
open there.

- A number on a project says how many of its threads want something from you. It's filled in
  when Claude is stopped until you answer.
- A ring around the icon means Claude is working there.
- *All* at the top lists the threads of every project together.

Projects are in order of their names. Alt+Shift+↑ and Alt+Shift+↓ move the one you're in, and
your browser remembers the order.

## Threads and their status

Next to the projects are the threads of the one you're in, each with how it's doing:

| Status | Meaning |
|---|---|
| Waits on you | Claude stopped halfway for a question, a permission prompt or another dialog |
| Asked you something | Its turn is over, and it ended with a question or something only you can do |
| Working | A turn or a background task is running |
| Unfinished | Its turn is over, with loose ends |
| Finished | Its turn is over, and the work looks done |

Threads that wait on you are on top, the longest wait first. The rest follow by when they were
last used.

*Asked you something*, *Unfinished* and *Finished* are Haiku's guess from the end of the
conversation, as in [`/threads`](threads-and-branches.md), so it can be wrong. While the app
is open, each bot has Haiku read the threads that changed, which takes a little of your Claude
usage. A bot's 40 most recently used threads get a verdict.

The status comes from the bots, so it needs `PTY_WATCH` on (the
[default](../reference/configuration.md)) and bots that run this version.

## Search

Search looks in every project, at a thread's name, project and bot, and at the start of your
last message and Claude's last reply. It doesn't look through whole conversations.

It finds threads you deleted in Telegram too, as long as Claude Code still has the
conversation. Alt+D lists them all.

## Keyboard shortcuts

Press `?` for every command and its keys. These are the ones to start with:

| Keys | What it does |
|---|---|
| Ctrl+Tab, Ctrl+Shift+Tab | Next and previous project. Also Alt+PgDn and Alt+PgUp |
| Ctrl+Alt+Tab, Ctrl+Alt+Shift+Tab | Next and previous thread in the project. Also Alt+↓ and Alt+↑ |
| Ctrl+1 to Ctrl+9 | That project. Alt+0 is all of them |
| Alt+1 to Alt+9 | That thread in the list |
| Alt+W | Next thread that wants something from you, in any project |
| Alt+Q | Back to the thread before this one |
| Ctrl+K or `/` | Search |
| Ctrl+Shift+P or F1 | Command palette |
| `n`, `p` | Next and previous prompt of yours in the thread |
| `t` | Show or hide what the tool calls were |
| `o` | Open the thread in Telegram |

Change them in `~/.telecoder/web-shortcuts.json` on the server. It works like Telegram
Desktop's `shortcuts-custom.json`, on top of the defaults, and a change works as soon as you
save it:

```json
[
  { "command": "next_waiting", "keys": "ctrl+j" },
  { "command": null, "keys": "ctrl+b" }
]
```

`null` takes a key away. With the `?` screen open, press any key to see what it's called. A key
that does nothing there is one your browser or desktop keeps for itself.

## Who can see it

Whoever can open the app can read all your conversations, so it never listens on a network
port. On the server only your own user can open the socket.

On your computer the tunnel is a port. `localhost:` in the command keeps it to that computer,
and with `ExitOnForwardFailure` ssh stops when something else has the port already. Websites
can't get at it. Other programs and users of your computer can reach the port, but every
request for data needs the key, which only the link has and the browser you opened it in.

The key is in `~/.telecoder/web-token` on the server and stays the same between runs. For a
new one, delete that file and start `telecoder web` again. The app then says it has an old key,
until you open the new link.

Your browser keeps the key, and a copy of the thread list and the end of recent threads, which
is why they open at once. Clear the site data of `localhost:8722` to remove them.
