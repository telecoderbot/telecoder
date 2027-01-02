---
title: The web app
description: The threads of all your projects in a browser, fast and keyboard-driven, with their live status, search and your own shortcuts.
---

`telecoder web` shows the threads of all your bots in a browser on your computer: your projects,
the threads in each with their live status, search, and the conversations themselves. You type
and send there as you do in Telegram, and answer what Claude asks. It's made for the keyboard, and threads open at once.

It's a prototype. Sending Claude a file is still for Telegram. It's also separate from
your bots. Nothing runs until you start it, and stopping it changes nothing for them.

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

After you rebuild TeleCoder, as with [`/botrebuild`](../reference/commands.md), the app starts
again on the new build by itself, and the page loads anew once you haven't typed for a moment.
The tunnel stays up. A new build that doesn't start is left alone. Before Node 22.15 the
terminal says to restart it by hand.

In Chrome or Chromium, install the page as an app (the menu, then *Cast, save and share*, then
*Install page as app*), or start it with `google-chrome --app=http://localhost:8722`. It then
has its own window. In a normal tab, Chrome keeps keys like Ctrl+Tab for itself. Open the link
with the key in a normal tab of the same Chrome first: the app's window has no address bar, and
it uses the key that tab kept.

## Give it an address

The app can also have an address on the internet, so it opens without a tunnel. That's off until you
set it, and worth a thought: whoever gets in can have Claude do anything your user can on the
server. So it takes a password and a code from an authenticator app, and the key from the link doesn't
work there.

You need a name that points at the server, and a web server with HTTPS on it.

1. Set the address in the [`.env`](../reference/configuration.md), and start `telecoder web`:

   ```bash
   WEB_URL=https://telecoder.example.com
   ```

2. Have your web server pass it on to the app's second socket. In a `Caddyfile`:

   ```text
   telecoder.example.com {
       reverse_proxy unix//home/you/.telecoder/web-public/web.sock
   }
   ```

3. Run `telecoder web set-login` on the server, and open the link it prints within 10 minutes. There you
   choose a password and scan a QR code with an authenticator app, such as Aegis, Google Authenticator or
   the one in your password manager. The link works once.

Only your own user can enter the directory of that socket. If your web server runs as a user of its
own, as Caddy does when you install it with `apt`, put the socket where both can get to it:

```bash
sudo install -d -o "$USER" -g caddy -m 2750 /srv/telecoder-web
```

and set `WEB_PUBLIC_SOCKET=/srv/telecoder-web/web.sock`. In Docker, mount the directory and not the
socket itself, as each start makes a new one.

The app has to keep running for this, so start it under what keeps your other programs running, such as
systemd or pm2.

Have your web server add the visitor's address to `X-Forwarded-For`, as Caddy does by itself. The app goes by the
last one there to stop who guesses passwords.

### Signing in

A browser stays signed in for as long as you use the app, and has to sign in again after 30 days without.
Password managers can fill in the password, and some of them the code too. Each code works once.

- **Lost your password or your phone?** Run `telecoder web set-login` on the server again. The new login replaces
  the old one, and signs every browser out.
- **Who is signed in:** **Devices** at the bottom left (Ctrl+Alt+D) lists the browsers. Sign out one
  you lost, and it's out at once and drops its copy of your threads the next time it connects. On the server,
  `telecoder web devices` lists them and `telecoder web remove-device 2` signs out the second.
- **Wrong tries:** five from one address, and it has to wait 15 minutes. After ten wrong codes with the *right*
  password nobody can sign in for a day, because then somebody else has your password. The output of
  `telecoder web` says so, and `set-login` gives you a new one right away. Browsers that are signed in stay in.

The name of the address is public: every HTTPS certificate is listed in public logs. Strangers who
find it see the sign-in page.

## Projects

Down the left side are your projects, each with an icon and its name. A project is a
directory, so two checkouts of the same repository are two projects, and the name then says
which is which (`old/shop`, `dev/shop`). A project with [a bot of its own](multiple-bots.md) goes by
that bot's name in Telegram instead, with its profile picture as the icon. A new picture shows
within ten minutes. Going to a project opens the thread you last had
open there.

With [several bots](multiple-bots.md), you see the threads of the ones in your `instances.json` and of the one in
your `.env`. A bot you take out of both disappears from the app. Its threads come back when you add it again.

- A number on a project says how many of its threads want something from you. It's filled in
  when Claude is stopped until you answer.
- A ring around the icon means Claude is working there.

The project with the latest activity is on top. Claude stopping to ask you something counts too.
When they don't all fit, the column stays scrolled up as far as it goes with the project you're in
still in view. Scroll down to look for another one, and it goes back up when your mouse leaves it.

Where several bots work in one project, a thread says which bot it's with, by the bot's name in
Telegram. A name you change in Telegram shows within ten minutes, and the bot keeps it after a restart.

## Threads and their status

Next to the projects are the threads of the one you're in, each with how it's doing:

| Status | Meaning |
|---|---|
| Waits on you | Claude stopped halfway for a question, a permission prompt or another dialog |
| Asked you something | Its turn is over, and it ended with a question or something only you can do |
| Working | A turn or a background task is running |
| Unfinished | Its turn is over, with loose ends |
| Finished | Its turn is over, and the work looks done |

In a thread that asked you something, the words that ask it have an amber line beside them and are
lightly highlighted, so you don't have to look for them in a long reply. In one that is unfinished or
finished, what is left for you to do is marked the same way in teal, like a command to run. Many
replies leave you nothing to do, and have no mark. Haiku picks the words too, so now and then it marks another sentence than you would, or none.

A question you can answer shows right away, also when something is still going on. The status then
says both, like *Asked you something · background task*, and the dot gets a turning ring
around it. *Still working* means nobody answered in time and Claude went on without the answer.

Don't want to answer now? Press **Not now** at the top of the thread, or Alt+L. The thread then says
*For later*, and no longer counts in the number on its project, stays on top or comes up with Alt+W.
The question stays open: you can still answer it, and if Claude stopped for it, Claude stays stopped.
**Bring back** undoes it. When the thread asks something else, that counts again. This goes for every browser
you use, and for Telegram: the ❓ comes off the thread's name, and [`/threads`](threads-and-branches.md#which-threads-need-you)
has the thread under *For later*. A question at the end of a reply never had a ❓, and stays under *Loose ends* there.

Threads that wait on you are on top, the longest wait first. The rest are in the order
Telegram has them in: the one with the latest message first, whether it's yours, Claude's or the
bot's. So a thread where Claude is working moves up each time it says something.

*Asked you something*, *Unfinished* and *Finished* are Haiku's guess from the end of the
conversation, as in [`/threads`](threads-and-branches.md), so it can be wrong. While the app
is open, each bot has Haiku read the threads that changed, which takes a little of your Claude
usage. A bot's 40 most recently used threads get a verdict.

Claude Code deletes the log of a conversation that hasn't been used for 30 days, unless you set
[`cleanupPeriodDays`](https://code.claude.com/docs/en/settings-reference#cleanupperioddays) higher. Such a thread stays in the list
without one of those three, and says that its conversation is gone when you open it.

The status comes from the bots, so it needs `PTY_WATCH` on (the
[default](../reference/configuration.md)) and bots that run this version.

## Sending messages

The message box is ready whenever a thread is open, so you can switch threads and type. Enter
sends and Shift+Enter starts a new line. Nothing that comes in takes the focus away, and typing
goes to the box wherever you clicked last. Each thread keeps what you were typing in it, over a
reload too, and says *Draft* in the list once you're in another one. Drafts stay in the browser you typed them in.

A message goes to the bot, which treats it like one from Telegram:

- While Claude works, it gets there at Claude's next step, or as the next prompt.
- While a question is open, it's the answer in your own words, if the question takes one.
- Commands work too, and the answer shows in the thread, from Claude Code as well as from TeleCoder.

When Claude is done, the empty box shows the next prompt Claude Code suggests, if it has one. **Tab**, **→** or the **Use**
button puts it in the box, to send or change first. Enter alone doesn't send it. It's the same
suggestion as in Claude Code's own terminal, so it takes no extra usage. It's there whether or not you have the
buttons in Telegram on (`/suggestions`), and as long as the thread's Claude Code is running. To have none at all, set
`"promptSuggestionEnabled": false` in Claude Code's settings and leave `/suggestions` off.

Type `/` and the commands that fit show above the box, with what each one does: TeleCoder's,
Claude Code's own, and the skills, plugins and [project commands](../reference/commands.md) of the project you're in.

- **Enter**, **Tab** or a click fills in the marked one, so you can type what goes after it. Enter again sends it.
  If you typed the whole name yourself, Enter sends it right away.
- **↑** and **↓** go through the list, and so do **Ctrl+P** and **Ctrl+N**. **Esc** closes it.
  In a normal Chrome tab, Ctrl+N opens a new window instead, as Chrome keeps that key for itself.
- From three letters on it also looks at what commands do: `/kill` finds `/shells`. Such a command isn't
  marked until you go to it with those keys, so Enter sends what you typed.

The first time in a project, Claude Code's commands can take a second to show.

The bot also posts what you send in the Telegram thread, with 💻 in front, so the conversation is
whole there too. When Telegram takes no messages for a while, Claude still gets yours.

It shows in the thread as soon as you press Enter, and says how it's going until the conversation
has it. If the bot is restarting, the app keeps trying for a minute and a half. One that couldn't be
sent stays there, to try again or edit. Threads in a group take messages in Telegram only.

What you sent has the time in its corner, with the day in front when that wasn't today.

To scroll with the mouse alone, click the middle button in a thread or a list and move the mouse up or down. The
further from where you clicked, the faster it goes. A click, a key or the wheel stops it. You can also hold the button
while you move, and let go to stop. This is for browsers that don't
do it themselves, like Chrome on Linux. If yours does, you get its own.

The thread follows what comes in while you're at its end. Scroll up and it stays where you are.

The buttons at the bottom right of the thread take you around in it:

- **⤒** goes to the start. After a `/clear` that is where the new conversation starts, as the app shows the one
  the thread is in now. A `/compact` doesn't change where the start is.
- **↑** goes to the previous message of yours. After a long answer, it takes you to where the answer starts.
- **↓** goes to the next message of yours. It's there when you've scrolled up.
- **⤓** goes to the end. It's there when you've scrolled up, and is filled in when something new arrived.

Between them is where you are: **12 / 34** is the answer to the 12th of the 34 messages you sent since the
conversation started. In a narrow window it's there when you've scrolled up.

## Starting a thread

Press Ctrl+Alt+N, or the **+** above the threads, and type. The thread starts with your first message,
in the project you're in and with the bot of the thread you were in, or else the bot you used last there.
For another project, send [`/dir`](../reference/commands.md) in it.

Until you send that message, the new thread is in the list as a draft, named after what you typed. It's above the other
threads, but below the ones that wait on you. You can leave it, and start several next to each other. One with
nothing in it goes away when you leave it, and the **×** drops one with what you typed. Esc takes you back to
the thread you were in, and keeps what you typed. If a thread can't
start, it stays in the list with your message, to try again or edit.

Such a thread is only in the app, and Telegram gets nothing of it. The rest works as in any
thread: questions, commands, the queue, tasks in the background. It also works for a bot that has threads
turned off in Telegram, and while Telegram refuses the bot's messages. A thread you
[branch](threads-and-branches.md) from it is only in the app too.

**Open in Telegram** (Alt+O) gives it a thread there, with the last prompt and reply and any question
that's open. From then on it's in both, and you can go on in either one, also while Claude is working.
What was said before that stays in the app. If you then delete the thread in Telegram, it's
deleted in the app as well.

One thing doesn't work in a thread that isn't in Telegram: Claude can't send you a poll, so it asks an ordinary question
instead.

## Deleting a thread

Send [`/threaddelete`](../reference/commands.md) in it, also in one that isn't in Telegram. The app then goes on to the
next thread in the list, the one that was below it when you sent the command, or the one above if it was the last.
A thread you delete in Telegram while it's open in the app stays open, so you can read on.

## Restoring a deleted thread

Under the threads of a project is **Deleted**, with how many there are. Click it, or press Alt+D, to see them, the one
deleted last on top. That also shows the projects that have only deleted threads left. You can open one to read it, and
**Restore** brings it back: in the list when you point at it, or at the top of the thread when it's open (Alt+R).

Claude goes on in the same conversation, with all it knew. It doesn't matter where you deleted the thread, or how long
ago, as long as Claude Code still has the conversation. It keeps those for
[30 days after their last use](#threads-and-their-status), unless you set that higher.

Telegram can't bring back a thread, so a restored one is only in the app. **Open in Telegram** gives it a new thread there,
without the old messages. The name you gave the thread and what you set for it alone, like its model, are gone.

A thread can't be restored when:

- the folder it worked in is gone. Put the folder back first
- its conversation goes on in another thread, as after `/resume`. It isn't under **Deleted** then either
- its conversation is open in another Claude Code, like one in your terminal
- it was in a group

## What TeleCoder says

What TeleCoder itself says in a thread stands between the messages, in a frame: the answers to its
commands, notices such as *⏳ Queued behind the running turn*, and errors. The buttons work as they do
in Telegram, so `/model` and then a click changes the model. When TeleCoder asks you to reply, as `/dir`
does for a path, your next message is that reply.

The app gets this directly and not through Telegram, and the same goes for what Claude asks. So when
Telegram takes nothing from the bot for a while, you can go on in the app: answer questions,
give commands and read the replies. What Telegram missed follows there once it takes messages again,
except for questions you have answered by then and most answers to commands.

How a turn is going (the live
message, the action log, the footer) has its own place in the app, and isn't repeated.

## Files you get

A file Claude or the bot sends you is in the thread, a picture as itself. Click it to open it in a tab of its
own: pictures, PDFs, web pages, video, sound, Markdown and anything else that is text. **Download** saves it, and so
does a click on a file the browser can't show.

A web page can run its scripts there, but can't get at the app or your conversations.

The app shows the file as it was when it was sent, from a copy on the server. Each bot keeps up to 500 MB of
them, for as long as the message they came with is in the app. Past that the oldest go, and only their names stay. Of files
from before TeleCoder kept copies there is only the name too.

## Answering questions

When Claude stops for you, what it asks shows above the message box, with the same buttons as in
Telegram: its questions, forms of several questions, permission prompts, plans to approve and
Claude Code's other dialogs. Click one, or press Ctrl+Alt+1 to Ctrl+Alt+9. The button shows its
keys. Where a question takes your own words, type them in the message box.

The answer goes to the bot as a tap in Telegram does, so the question closes there as well, and
one you answer in Telegram goes away in the app. What you answered shows in the conversation.

A message you set aside with [`/later`](working-while-claude-works.md#set-an-idea-aside-later)
shows here too once Claude is done, with **📤 Send** and **🗑 Drop**.

A poll and a question in a group are still answered in Telegram. The app says so, with a link to
the thread.

## The status bar

Under the message box is what the footer in Telegram says about the thread, and it changes while
Claude works:

- the model that gave the last reply
- the effort: the one you picked for the thread, or else what that reply ran at
- how full the context is. The bar turns yellow, orange and red as it grows past 100k, 200k and
  300k tokens, or 50%, 70% and 80%: a good moment for `/compact` or `/refocus`
- the background tasks, monitors and processes that are running

## Search

Search looks in every project, at a thread's name, project and bot, and at the start of your
last message and Claude's last reply. It doesn't look through whole conversations.

It finds threads you deleted too, as long as Claude Code still has the
conversation, and you can [restore them](#restoring-a-deleted-thread) from there.

## Keyboard shortcuts

Press Ctrl+/ for every command and its keys. These are the ones to start with:

| Keys | What it does |
|---|---|
| Ctrl+Tab, Ctrl+Shift+Tab | Next and previous project. Also Alt+PgDn and Alt+PgUp |
| Ctrl+Alt+Tab, Ctrl+Alt+Shift+Tab | Next and previous thread in the project. Also Alt+↓ and Alt+↑ |
| Ctrl+1 to Ctrl+9 | That project |
| Alt+1 to Alt+9 | That thread in the list |
| Alt+W | Next thread that wants something from you, in any project |
| Alt+L | Put off what the thread asks you, or bring it back |
| Alt+Q | Back to the thread before this one |
| Ctrl+Alt+1 to Ctrl+Alt+9 | That button of the question Claude asks |
| Enter, Shift+Enter | Send, and a new line |
| Tab, → | Take the suggested prompt, while the box is empty |
| Ctrl+K | Search |
| Ctrl+Shift+P or F1 | Command palette |
| PgUp, PgDn | Scroll the thread. ↑ and ↓ do too while the box is empty |
| Alt+N, Alt+P | Next and previous prompt of yours in the thread |
| Alt+Shift+N, Alt+Shift+P | The end and the start of the thread. Also Alt+End and Alt+Home, and End and Home while the box is empty |
| Alt+T | Show or hide what the tool calls were |
| Ctrl+Alt+N | New thread in this project. Also Ctrl+N in the app's own window |
| Esc | Close the new thread. What you typed stays in the list as a draft |
| Ctrl+Alt+D | Devices that are signed in, and signing out |
| Alt+O | Open the thread in Telegram, and put it there if it isn't yet |
| Alt+D | Show or hide the deleted threads |
| Alt+R | Restore the deleted thread that's open |

Change them in `~/.telecoder/web-shortcuts.json` on the server. It works like Telegram
Desktop's `shortcuts-custom.json`, on top of the defaults, and a change works as soon as you
save it:

```json
[
  { "command": "next_waiting", "keys": "ctrl+j" },
  { "command": null, "keys": "ctrl+b" }
]
```

`null` takes a key away. With the Ctrl+/ screen open, press any key to see what it's called. A key
that does nothing there is one your browser or desktop keeps for itself.

## Who can see it

Whoever can open the app can read all your conversations and have Claude do things on the server, so it never listens on a network
port. On the server only your own user can open the socket. If you [gave it an address](#give-it-an-address),
who signs in with your password and a code gets in there.

On your computer the tunnel is a port. `localhost:` in the command keeps it to that computer,
and with `ExitOnForwardFailure` ssh stops when something else has the port already. Websites
can't get at it. Other programs and users of your computer can reach the port, but every
request for data needs the key, which only the link has and the browser you opened it in.

The key is in `~/.telecoder/web-token` on the server and stays the same between runs. For a
new one, delete that file and start `telecoder web` again. The app then says it has an old key,
until you open the new link.

Your browser keeps the key, and a copy of the thread list and the end of recent threads, which
is why they open at once. Clear the site data of `localhost:8722` to remove them.
