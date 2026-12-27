---
title: The web app
description: The threads of all your bots in a browser, fast and keyboard-driven, with their live status, search and your own shortcuts.
---

`telecoder web` shows the threads of all your bots in a browser on your computer: a list with
their live status, search, and the conversations themselves. It's made for the keyboard, and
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

## The list

- Threads that wait on you are on top, the longest wait first. The rest follow by when they
  were last used.
- A dot marks a thread that waits on you, a ring one that is working, and the line below its
  name says on what.
- Search looks at a thread's name, project and bot, and at the start of your last message and
  Claude's last reply. It doesn't look through whole conversations.
- Search finds threads you deleted in Telegram too, as long as Claude Code still has the
  conversation. Alt+D lists them all.

The live status comes from the bots, so it needs `PTY_WATCH` on (the
[default](../reference/configuration.md)) and bots that run this version.

## Keyboard shortcuts

Press `?` for every command and its keys. These are the ones to start with:

| Keys | What it does |
|---|---|
| Alt+↓, Alt+↑ | Next and previous thread. Also Ctrl+Alt+Tab, with Shift for the previous one |
| Alt+W | Next thread that waits on you |
| Alt+Q | Back to the thread before this one |
| Alt+1 to Alt+9 | That thread in the list |
| Ctrl+Tab, Ctrl+Shift+Tab | Only the threads of the next or previous bot. Also Alt+PgDn and Alt+PgUp |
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
