# Changelog

Notable changes per release. Each entry links the commit that carries the full
reasoning — the commit bodies are the long form, this is the index.

## [Unreleased]

### Added

- **Claude Code keeps running while a bot restarts.** Under the launcher
  (`instances.json`), each `claude` now runs in a process beside the bots, the
  Claude host. A restarted bot goes on with the ones that are running:
  background tasks, shell commands and a self-paced `/loop` survive it, and
  what Claude reports in between arrives once the bot is back. It takes one
  restart of the launcher to start using it. `CLAUDE_HOST=off` keeps each `claude`
  inside its bot.
- **A running turn survives a restart**, where Claude Code does. The restarted
  bot goes on in the same live message, action log and task list, and the reply
  arrives as it would have, also when Claude finished while the bot was away. A
  crash in the middle of a long turn is now a short pause. A turn is only cut off
  when its Claude Code ended too, as after a reboot, and the chat then says so,
  with the prompt it was on. So `/botrebuild` waits for neither turns nor
  background work any more, and `/botrestart` and `/botrebuild` no longer offer to
  restore the session.
- **A `/btw` survives a restart**, where Claude Code does: one the restart cuts off
  is asked again by itself. A `/topic` or a `/tasks` in the very moment of a
  restart no longer ends the chat's Claude Code either.
- **`/botrestart full` restarts everything from Telegram**, the launcher and the
  Claude host included, where that took `pm2 restart` or `systemctl` on the
  server. It ends every running `claude`, so it first says which bots have
  turns, background tasks or a waiting `/loop` that this cuts off, and asks.
  It's in the `/botrestart` menu too, and `/botversion` and `/botstatus` name it
  when an update changed the launcher. The launcher has to be restarted by hand
  once to learn it.
- **Waiting messages survive a restart.** A message queued behind a turn, or
  still being gathered with the ones sent along with it, was lost when the bot
  restarted or crashed, with *⏳ Queued* still standing under it. Messages are now
  kept on disk until they have been dealt with, and go to Claude once the bot is
  back, in the order they were sent and ahead of anything new. After more than
  an hour without a bot, or a few crashes in a row, it asks about each first. A
  bot command or a button tap that was waiting its turn is carried out too.
- **What you send while the bot is away gets to Claude too.** A message sent more
  than half a minute before the bot was back was dropped without a word. Now it
  goes to Claude, after what was waiting already. One sent more than an hour
  before is asked about first.
- **A question Claude asked survives a restart**, where Claude Code does. The
  restart used to leave it in the chat with buttons that did nothing. Now it stays
  the same question: its buttons, a typed answer and the answers already given in
  a form all count, also those given while the bot was away. Polls, permission
  prompts, Claude Code's own dialogs (a plan to approve, a menu like `/mcp`) and
  requests for a secret stay open too. A secret itself is never written to disk,
  so one that arrives in the very moment the bot stops is asked for again.

- **The log says when things happened, and what became of every turn.** Each entry
  starts with the time, in UTC like the times in Claude Code's own logs, except in a
  terminal and in systemd's journal, which has its own. A turn that is over leaves
  a line with how it ended and how long it took, also one Claude started by itself,
  and nothing of what was said in it.
- **A web app, as a prototype.** `telecoder web` shows the threads of all your bots in a
  browser: your projects, the threads in each, and whether a thread waits on
  you, asked you something, is working, or is finished or unfinished. It has a search
  that finds deleted threads too, and the conversations themselves. You can send
  messages from it, which the bot treats like ones from Telegram and posts there too, and
  answer questions, forms, permission prompts and plans with their buttons. A status bar has the
  model, the effort and how full the context is, also while Claude works. What the bot
  says itself, like the answer to `/model`, shows there with its buttons. That and Claude's
  questions don't go through Telegram, so they work while Telegram refuses the bot's messages.
  Slash commands complete as you type, with what each one does: the bot's, Claude Code's, and
  the skills and commands of the project.
  A thread you start in the app stays out of Telegram until you choose **Open in Telegram**,
  and is in both from then on. After a rebuild it
  starts again by itself.
  The threads you deleted are in a section under the others, and **Restore** brings one back with its conversation.
  It's made to be fast and for the keyboard, with shortcuts you can change. It only runs when you start it, on a socket only your
  user can open, which you reach over SSH. The link it prints holds a key, so nothing
  else on your computer reads along through the tunnel. With `WEB_URL` it can have an
  address on the internet too, where you sign in with a password and a code from an
  authenticator app.
- **The web app shows the files you are sent**: pictures in the thread, and PDFs, web
  pages, Markdown, video and text in a tab of their own, each with a download. It used to
  have their names only.

### Changed

- **The open thread stands out in the web app's list**: it is the only solid block and
  the only bold name there, and the list has more room around each thread.
- **`/botrebuild` always restarts every bot, without a menu.** It does what
  `/botrebuild idle` did: each bot restarts as soon as that cuts nothing off, which
  is within seconds now that Claude Code keeps running. A bot left out would have
  been on the old code all the same. `/botrebuild pull` still pulls first, and a
  plain one says when there is something to pull.
- **A restart is told of in one message, where you asked for it.** It used to end in
  a message from every bot, and a recap in every chat used in the last hour with
  `AUTO_RESTORE_SESSION`. Now the message that says the restart is under way ends up
  saying the bots are back, with the version. The recap only comes after a restart
  that ended Claude Code.
- **`/branch <prompt>` starts the branch on that prompt.** What came after
  `/branch` was taken as the branch's name, as in Claude Code, so a prompt sent
  along ended up as the thread's name and never reached Claude. It's now the first
  message in the new thread, or in the branch on this bot or another one, with the
  whole conversation as context. The thread is named after the prompt; `/topic`
  gives it another name.
- **`/cancel` while a spinoff is still compacting drops its task as well**, as it
  does for `/refocus`. The task used to start all the same, in a conversation
  that hadn't been compacted.
- **A permission prompt or a poll closes when Claude stops waiting for it**, as a
  question did already. It used to stay open after `/cancel`, with buttons that
  did nothing.
- **A turn started by an upload looks like any other.** While Claude worked on a
  photo, an album or a file, the live message didn't name the tool it was running,
  and the reply came without a 💡 suggestion.

### Fixed

- **A conversation stays in its folder when that folder is gone.** Once a project
  folder was renamed or deleted, the next restart moved its threads to the home
  directory, where their history couldn't be found and the next message started an
  empty conversation. They now keep their place and say that the folder is gone.
- **The web app shows only the bots you have set up**, and no longer one that was
  taken out or that ran for a test.
- **Tokens in your `EXTRA_MCP_CONFIG` file stay out of the process list.** Its
  contents were in the arguments of each `claude`, which every user of the machine
  can read. Now only the file's path is. On a machine with other users,
  replace the tokens that were in it.
- **A rebuild says when a bot doesn't come back.** A bot counted as restarted from
  the moment it was asked to restart. It now counts once it's up, and one that takes
  over a minute, or that the launcher gives up on, is named.
- **Text fields of Claude Code 2.1.358 take your message again.** It no longer draws a
  box round them, so a file name for `/export`, a path for `/add-dir` and a search in
  `/config` or `/permissions` weren't picked up. The screens of 2.1.358 are now the
  ones TeleCoder is tested with, and those four are among them.
- **A long turn no longer gets the bot blocked by Telegram, and an answer it refuses
  isn't lost.** The bot kept editing the live message at the same pace however often
  Telegram asked it to slow down. After ten hours of one turn Telegram refused
  everything it sent for sixteen hours, and Claude's answers in that time were
  dropped. The live message, action log and background card now share one pace per
  chat, which slows down with what the chat had in the past hour and day and with each
  refusal. An answer that is refused is kept on disk and sent when Telegram takes it.
  A prompt sent meanwhile still reaches Claude.
- **A restart or rebuild goes ahead when Telegram refuses the bot's messages**, when it
  says which bots, as `/botrestart one` does. The bot first says what it is
  about to do, and when Telegram refused that, it did nothing, or it built and then
  restarted nothing. What it says afterwards, such as why a build failed, is now kept and
  sent when Telegram takes it.
- **The question about a message set aside comes after all.** When Telegram refused it
  because the bot had sent too much, or was down for a moment, the bot didn't ask again
  until its next restart. Now it asks as soon as Telegram takes it, below the answer.
- **A vote in Claude's poll reaches Claude.** Every vote was turned away as coming
  from nobody, since Telegram doesn't say in which chat it was given, so each poll
  ran out of time. In a private chat your vote counts, in a group that of anyone
  who can prompt the bot there. Claude's answer now comes below the poll, as it
  does for a question with buttons.
- **The 💡 suggestion and ↩️ Send it again buttons work after a restart.** They used
  to be forgotten with it.
- **A turn cancelled before Claude wrote anything ends as *🛑 Cancelled*.** Its live
  message was left as just `…`.
- **A long answer of your own in a question that takes several.** Once it filled more
  than a line of Claude's screen, the question came back without its `Submit` button,
  and another answer after it was added to that first line instead of replacing it.
- **Only what you send after a question counts as its answer.** A message that
  crossed one, as when Claude asked while the bot was restarting, answered a
  permission prompt nobody had seen, or was taken for the secret Claude had asked
  for. It now waits for Claude like any other.
- **`/cancel` and `/steer` work from the moment you send a message.** While a voice
  note was being transcribed or a photo fetched, while the bot asked what to do about
  low memory or waited for an admin to approve a message, and in the first moment of
  any turn, they stopped nothing, and the message went to Claude all the same.
- **Whatever waits behind a turn says so, and can be stopped.** A 💡 suggestion or
  ↩️ *Send it again* tapped during a turn, and messages forwarded with a video or a
  sticker as the first, waited without a word. `/cancel` didn't drop them, and what
  you sent after them could get to Claude first. A 💡 that ran out while it waited for
  a long turn was dropped. It now counts when it was tapped in time, and one tapped too
  late is turned down at once.
- **A message taken back while its branch is being opened stays back.** It was asked
  there all the same. The thread opened for it now goes again. *Ask as /btw* is no
  longer offered for a comment on forwarded messages, since only the comment was asked.
- **In a group, one mention of the bot is for all you send together.** Forwards with
  the bot named only in the comment typed after them were ignored.
- **What you send stays in the order you sent it.** Of three or more messages in the
  same moment, as when the bot comes back after a restart, the third could go ahead
  of the second. A photo, a voice note or a tap right behind a long paste went ahead
  of it, while the paste was still waiting for its other parts. And what you sent
  behind a photo could reach Claude first, while the photo was still being fetched.
- **A long paste behind a command stays whole.** Telegram splits what is longer than
  4096 characters, and the rest of a long `/steer` or `/later` went to Claude as a
  message of its own. A long URL or key no longer gets a line break where it was cut.
- **A secret Claude asks for stays out of the conversation, however you send it.** One
  you forwarded went to Claude as a message, and so did a key that starts with a slash,
  and one sent in the very moment its request came up. One that could be a command the
  bot doesn't know, like `/hunter2`, is taken out of the chat too, and used once you send
  it again. Of a key too long for one message only the first part was used, and of two
  messages in the same moment the second could be taken for it. After a `/cancel`, what
  you sent while the command still ran was deleted from the chat. It goes to Claude now,
  and a cancelled request says so when it had deleted something you sent.
- **`/collect` has what you send, in order.** A message right behind the command went to
  Claude instead, and one right behind a tap on **✅ Send** or **🗑 Discard** was collected
  after all, and lost with it. After an edit to what you typed with the command, Send
  started a new collection and the rest was gone. A tap on **✅ Send** just as the buttons
  moved down was told that the collection was over.
- **A forwarded message is never run as a command.** Forwarding one that starts with
  `/clear` cleared the conversation.
- **A path isn't taken for a command.** `/etc/hosts` can be the answer to a question,
  where it waited for the turn that was waiting for that answer. And a message like
  `/users/42 gives a 500` was taken for the bot's own `/users`, so it couldn't be set
  aside while Claude worked.
- **What the bot sends on for you gets to Claude.** With `/collect` open, a message you
  had set aside, or one that waited out a restart, went into the collection. The text
  of a `/steer` could be taken for the secret Claude had asked for, and so could
  what you sent right behind a `/cancel`.
- **A very long message sent while Claude works arrives whole.** Of more than about
  10,000 characters Claude was only shown the start, though the notice said that the
  message was passed on. It now goes once the turn is over.
- **`/steer` and `/refocus` keep their place.** A message sent right behind a `/steer`
  could go to Claude first, or be dropped along with what the `/steer` replaced. One
  sent while a `/refocus` or a `/spinoff` was compacting went ahead of its task.
- **Two groups no longer get in each other's way.** Telegram numbers the messages of
  each group from one. When two with the same number came in within a minute, the
  second was taken for a repeat and dropped.
- **Editing a queued message keeps what was sent with it.** An edit to the comment
  on forwarded messages, or to the caption of an album, sent Claude that one alone.
  An edit made at once, before the message was queued, was ignored, and so was one to
  a comment typed after the forwards or on a later file of the album. They all count
  now. An edited `/steer` went to Claude with the command still in front.
- **The log leaves out secrets.** A failed request to Telegram could be logged with
  its URL, which has the bot's token in it.
- **A dialog closes when its Claude Code dies.** With a permission prompt or a menu
  in the chat, the next message still counted as the answer to it, and went
  nowhere.
- **A thread's last use is recorded again.** Since the SDK transport was removed
  in 1.3.0, only starting a conversation counted as using it. `/threadcleanup`
  could offer a thread in daily use as idle, `/threads` and `/resume` showed and
  sorted by the wrong times, and the recap after a restart left threads out.
  Every message counts again, and the last prompt and reply are kept with it. A
  thread not used since then keeps its old time until its next message.
- **A subagent's own background command no longer stays "running" for good.**
  When a subagent ran a command in the background, or one of its commands was
  moved there for taking too long, the status line and `/tasks` kept counting it
  after it had ended, and the thread's `claude` was never closed for being idle.
- **"Restarted and is ready" arrives when the last used thread was deleted.** It
  was sent to that thread all the same, and lost. It now goes to the most
  recently used thread that still exists.
- **A restart treats people let in with `/allow` like those in `.env`.** Their
  conversations weren't picked up at startup, and they got no recap.
- **A button does what it says, also when the answer to the tap doesn't get to
  Telegram.** It refuses that answer after a while, and the bot then stopped there:
  a tap that waited behind a long turn did nothing. So did one just before the
  connection to Telegram was lost for a few minutes, and *🌱 Ask in a branch* then
  left that message waiting for good, with all that was sent after it.
- **A thread keeps its topic over a restart.** The next message named the thread
  as if it were the first one in it.
- **A restart no longer counts as using a thread.** The recap after `/botrestart`
  and `/botrebuild` marked every thread it was posted in as just used, so with
  frequent restarts the same threads kept getting it.

## [1.5.0] — 2026-12-20

Upgrading from 1.3.0: 1.4.0 was tagged but never published to npm, so on npm
this release comes straight after 1.3.0. Read [1.4.0](#140--2026-12-12)'s
notes too: plan mode now asks before an edit, and `CLAUDE_USE_BUNDLED_EXECUTABLE`
can go. Favorites in a chat with threads were kept per thread; they are now one
list per chat, and the lists already saved are merged into it, so none are lost.
TeleCoder is tested with Claude Code 2.1.352.

### Added

- **`/dir` sets where new threads start.** In a chat with threads, `/dir`
  moves only the thread it's sent in, and new threads could start nowhere
  but the bot's `HOME_PROJECT`. `/dir sjs new` now also makes that project
  where new threads in the chat start, `/dir new` alone does so for the
  project you're in, and the confirmation of a `/dir` in a thread offers
  📌 *Start new threads here*. On a bot without a home project the first
  `/dir` in a thread does it by itself, since new threads would otherwise
  have nowhere to start; later ones leave it alone. Threads you already have
  keep their projects. The choice is per bot; choosing the home project
  drops it again.

- **`/botrebuild` can pull first.** On a git checkout, when the branch it
  tracks has commits the checkout doesn't, the menu gains ⬇️ *Pull
  origin/main first*, and `/botrebuild pull` (with `one`, `all` or `idle` if
  you like) pulls straight away. It lists what came in, runs `npm install`
  when the dependencies changed, and only fast-forwards: a pull that needs a
  merge, or would overwrite an uncommitted change, stops with git's message
  and builds nothing.

- **`/botupdate` offers the restart.** On an npm install, the reply after
  updating TeleCoder carries 🔄 *Restart now* (all instances, in a
  multi-instance setup), instead of leaving it to a separate `/botrestart`.

- **The background card moves instead of stacking.** Something worth a
  notification on a card with nothing posted below it posts the card again
  and deletes the old one, so the phone still buzzes but the chat keeps one
  card. Running tasks are listed last, marked ⏳.

- **Context health gets an orange step.** Yellow now comes at 100k tokens or
  half the window, when a `/refocus` or `/compact` at the next clean break
  pays off; orange at 200k or 70%; red stays at 300k or 80%.

- **🛑 Cancel under Claude's questions.** A message sent while a
  `telecoder_ask_user` question or form is open answers it, so the only way
  out of one was `/cancel`. Tapping 🛑 *Cancel* now leaves it unanswered and
  stops the turn, as Esc does at Claude Code's own question dialog, and your
  next message is a new prompt. Unlike `/cancel`, messages already waiting
  behind the turn still go through.

- **`/refocus` and `/spinoff` keep the question a short reply answers.** A
  task like "yes make it" only makes sense next to what it answers, so the
  summary keeps that question or proposal in full.

- **The footer recaps what you asked lately, in your own words.** In place
  of the topic it shows what the conversation is on and what you asked or
  decided last (`💬 Checkout redesign` / `↳ You agreed to drop the coupon
  field`), so a reply to a "yeah" still says what the "yeah" agreed to.
  A Haiku call per message reads your last ten prompts, with the question
  before each short one, and writes it in 2–3 s; a reply that closes first
  gets it by an edit. The subject line stays the same until you move on to
  something else. The footer is sent as a reply to the message that started
  the turn, so tapping its quote jumps back to it: Telegram has no links to
  a message in a private chat. On by default (`STATUS_LINE_RECAP_DEFAULT`), with
  *Show recap* in `/footer`.

- **`/threads` shows which threads need you.** Every thread of a private
  chat, grouped: ❓ waiting on you (a question, permission prompt, Claude
  Code dialog, secret request, poll or a message set aside), ⏳ working,
  🔸 loose ends and ✅ done, each linked to its thread. Haiku tells the
  finished ones apart, as for `/threadcleanup`, and keeps its verdicts until
  a thread moves on. A thread that has waited on you for a minute also gets
  a ❓ in front of its name until it's answered (one that timed out keeps it
  until you're back in the thread); renames now go out one at a
  time per thread, so a late one can't put back a mark already taken off,
  and a mark left behind by a restart comes off at startup.

- **The bot's screen readers are tested against a real Claude Code.**
  TeleCoder reads Claude Code's terminal, and its tests built those screens
  by hand, so a CLI release that moved a dialog showed up as odd behaviour in
  a chat rather than as a failing test. `npm run tui:capture` now drives the
  installed `claude` through the screens the bot reads (the input box, each
  mode, a permission prompt, a running command's ctrl+b hint, plan approval,
  `AskUserQuestion`, `/model`, `/btw` and `/tasks`) and records them; a test
  replays each one and runs the bot's own readers on it. The first capture
  is from 2.1.332.

- **`telecoder doctor`, `/botstatus` and `/botupdate` say how the installed
  Claude Code compares with the one TeleCoder was tested with.** A newer one
  is usual and fine, and is named so a chat that misbehaves after an update
  has a lead; an older one gets a warning in `telecoder doctor`.
  Troubleshooting says how to point `CLAUDE_BIN` at an earlier version while
  a fix is on its way.

### Fixed

- **Favorites are one list per chat.** They were meant to be, but in a chat
  with threads each thread had its own, so a favorite saved in one thread
  wasn't there in the next.

- **Haiku's side calls get no tools.** A thread was once named "I'll search
  for information about…": the topic call could set about the task in the
  message instead of naming it, since the option it ran with lists the tools
  that run without asking rather than taking any away. The side calls (topic,
  charter and thread judges) now run without tools, and only their final
  answer counts.

- **A long message drawn over many rows is seen in the input box.** Claude
  Code draws a paste of up to 800 characters as text, and with eight rows of
  it the box's top border fell outside the rows the bot looked in, so the
  message was reported as not taken, every time it was sent again.

- **A typed answer to Claude Code's question works again on 2.1.345.** The
  question's last row became "Type something else", which the bot didn't
  know as the row for a typed answer: it pressed it as a button and the
  dialog stayed open.

- **A message's topic no longer gets lost to a slow Haiku call.** The topic
  call ran with thinking on, which took 4–12 s and pushed about one call in
  three past its 10 s limit, leaving the topic and the thread name as they
  were. With thinking off it answers in about 2 s.

- **A new project's trust dialog reaches the chat again.** Claude Code
  2.1.345 writes the dialog's footer in lower case (`enter to confirm · esc
  to cancel`), which the bot didn't read as key hints. The dialog then read
  as no dialog at all, so a bot's first message in a folder Claude Code
  hadn't been trusted with failed with "Claude Code's input box never
  appeared" instead of offering *Yes, I trust this folder*.

- **Plan approval and `/btw` work with Claude Code 2.1.345.** The plan
  dialog now asks a bare "Would you like to proceed?" and names its file cut
  short from the left (`…name.md`), so the bot no longer knew it as a plan:
  the plan wasn't posted with the buttons, and a Yes wasn't seen as
  approving it. The `/btw` panel's footer went lower case (`esc to close`),
  which hid the side answer. Both are read again, and the TUI fixtures are
  recaptured on 2.1.345. A turn in auto mode can now end on Claude Code
  offering to learn your environment; that reaches the chat as a dialog
  like any other.

- **Claude's plan is posted again on Claude Code 2.1.352.** 2.1.352 cuts the
  plan's path in the middle instead (`~…/name.md`), which the bot took for a
  path in the project, so the approval buttons came with "I couldn't read
  Claude's plan". The end of the name after the `…` now finds the plan in
  Claude Code's plans folder, and the TUI fixtures are recaptured on 2.1.352.

- **A subagent Claude waited on no longer stays "running" for good.** The
  background card counted every subagent as a background task and waited
  for the notice Claude writes when one finishes. A subagent Claude waits on
  finishes inside its call and gets no such notice, so it read "running"
  forever, kept the thread out of `/threadcleanup`, showed it as working in
  `/threads`, and held up `/botrebuild idle`. It's now taken off when its call
  returns, and so is any background task whose call failed.

- **A Monitor that times out stops counting as running.** Claude Code tells
  it expired with a notice that names the Monitor only by its own task id,
  without the tool-use id or status the bot matched completions on, so the
  Monitor stayed "running" for good: in the footer and /tasks, as a reason
  for the idle reaper to keep the claude, and as work `/botrebuild idle`
  waited on, which left one bot never restarting. Monitors now keep that
  task id, the expiry retires them ("Monitor expired" on the background
  card), and TaskStop on a Monitor retires it too.

- **Files sent without "Group items" reach Claude as one message too.** Only
  files sharing a `media_group_id` were gathered, and Telegram gives them one
  only when they go as a single album. With "Group items" off, Telegram
  Desktop sends each file as a message of its own with the comment on the
  last, so the first started a turn alone and the rest, comment included,
  queued behind it; photos picked along with documents, or more than ten
  files, went as several albums and several turns. Files a sender sends in a
  thread less than a second apart are now one lot, grouped or not; a file
  sent alone waits that second for others, and anything else the sender sends
  lets the held files go first.

## [1.4.0] — 2026-12-12

Upgrading from 1.3.0: plan mode now asks before an edit, as it does in a
terminal. Only a chat in bypass starts `claude` with
`--dangerously-skip-permissions`, so a chat moving into bypass or out of it
gets a new `claude` at its next message, which resumes the conversation.
`/btw` is Claude Code's own and answers without running tools. The quick
Haiku calls run `CLAUDE_BIN` like the chats, so `CLAUDE_USE_BUNDLED_EXECUTABLE`
can go; startup says so if it is still set.

### Added

- **`/loop` without an interval.** In Claude Code, `/loop check the deploy`
  lets Claude pick when to run the prompt again, with its `ScheduleWakeup`
  tool. The bot blocked that tool, since a wake-up fires inside `claude` and
  nothing brought the turn it starts to the chat, so `/loop` asked for an
  interval instead. It now goes to Claude Code's own `/loop`. Each run comes
  to the chat as a reply headed *⏰ Claude resuming /loop wakeup*, and a run
  with nothing to say posts nothing. The idle reaper, the memory guard and
  `/botrebuild`'s "when idle" leave a `claude` with a wake-up pending alone;
  a restart of the bot still ends the loop. `CronCreate` stays blocked:
  `/loop` with an interval runs on the bot's scheduler, which outlives a
  restart.

- **Forwarded messages go to Claude as one.** Forwarding several messages
  sent each as a prompt of its own, with nothing saying they were forwarded
  or by whom, and the comment typed in the forward box went first, alone.
  Messages forwarded in one go now reach Claude as one prompt with the
  comment, each labelled with who wrote it and when, and photos, files and
  voice notes among them saved or transcribed. A plain text message waits
  `FORWARD_COMMENT_WAIT_MS` (700 ms) for forwards behind it to catch the
  comment; `0` turns that off. For messages from several chats, `/collect`
  gathers everything sent until **✅ Send** is tapped on its status message.

- **Claude Code's own question dialog.** `AskUserQuestion` was switched off
  in the bot's sessions, from when a dialog had nobody to answer it, and
  Claude was pointed at the bot's `telecoder_ask_user` in its place. Dialogs
  reach the chat as buttons now, so it is back on: a tab for each question,
  boxes to tick where a question takes several answers, the review screen
  before anything is sent, and *Chat about this*. A message answers in your
  own words, as the *Type something* row does. `telecoder_ask_user` stays,
  for questions with more than four options.

- **A message sent mid-turn reaches Claude at its next step.** In a
  terminal, a message typed while Claude works is read as soon as the tool it
  is running finishes. Through the bot it waited for the end of the turn,
  however long that was. A plain text message now goes to Claude with the
  next tool result of the running turn, a turn Claude started itself
  included, and its notice changes to *📨 Passed to Claude, in the turn that
  was running.* A turn that runs no further tool leaves it queued as the next
  prompt, as before, and until Claude has it the notice's buttons (take back,
  ask me after, `/btw`, branch, interrupt) work as they did. Voice notes,
  files and commands still wait for the turn's end, and nothing overtakes a
  message ahead of it in line. On a bot with guests, only the person whose
  turn it is and the admins can add to it.

- **`/rename` and `/topic` name the same thing.** `/rename` named the
  Claude Code session and left the chat's topic and the thread's name as they
  were, and `/topic` did the reverse. `/rename <name>` now sets the topic to
  the name Claude Code gave the session, a bare `/rename` included, and
  `/topic <name>` types `/rename <name>` at Claude Code: at once when it is
  idle, otherwise ahead of the next message. A topic the bot or Claude sets
  on its own does not rename the session.

- **A message under a plan says what to change.** It is typed into the
  plan's *Tell Claude what to change* row and sent, and plan mode stays on.
  A tap on that row asks for the message. In a terminal the row is a line to
  type on, and the tap used to press Enter on it empty, so the plan went back
  with no note and the note arrived after it as a new prompt. Under the
  request, *Send it back with no note* still does that, and *Back to the
  choices* shows the plan's buttons again.

### Fixed

- **A turn Claude is still working on outlives the two-hour cap.**
  `CLAUDE_PTY_HARD_TIMEOUT_MS` failed any turn still open after two hours
  without stopping `claude`, so a long task kept working while the bot had
  stopped listening, and its closing answer had nowhere to go. The cap is a
  backstop for a turn end the bot missed, not a limit on how long Claude may
  work. Past it, a turn whose screen shows Claude still working is checked
  again every 5 minutes, and only one where Claude has stopped is failed.
  ([e43d210](https://github.com/telecoderbot/telecoder/commit/e43d210))

- **Plan mode stops edits, as in a terminal.** Every chat's `claude` was
  started with `--dangerously-skip-permissions`, so that `/mode bypass` was a
  keypress away. A session started that way keeps bypass's rules in plan
  mode: Claude Code says so itself, and a Write Claude was pushed into went
  through unasked. Only a chat in bypass gets the flag now. In any other mode
  plan mode asks before an edit, and the question comes to the chat as
  buttons. A chat that moves into bypass or out of it gets a new `claude` at
  its next message, which resumes the conversation, and `/mode` says so. A
  `claude` with background work running is kept until that work is done.
  `--allow-dangerously-skip-permissions`, which only adds bypass to the
  cycle, counts as started with bypass too.

- **`/btw` is Claude Code's own.** It ran the question on a fork of the
  session, `claude -p` with permissions bypassed and only the file-editing
  tools blocked, so a side question could run any shell command, outside
  the permission gate, from anyone allowed to use the bot. Claude Code's
  `/btw` runs alongside a turn without interrupting it and answers with no
  tools, so the bot now types it into the chat's claude, as at a terminal,
  and takes the whole answer, in Markdown, from Claude Code's copy of it.

- **One `claude` for everything.** The quick Haiku calls (topic names, the
  charter judge, `/threadcleanup`'s check) ran the copy of Claude Code
  bundled with the Agent SDK, often an older release than your chats', and
  `/update` updated the `claude` named by `CLAUDE_EXECUTABLE_PATH`, which
  could be neither. All of them now run `CLAUDE_BIN`, else the `claude` on
  PATH, as the chats do. `CLAUDE_EXECUTABLE_PATH` still works as the old name
  of `CLAUDE_BIN`, and `CLAUDE_USE_BUNDLED_EXECUTABLE` is gone.

- **`/newbot` right after Bot Management Mode is turned on.** The bot asked
  Telegram's `getMe` whether it may create bots before offering the button,
  and `getMe` went on saying no for hours after the switch was on in
  BotFather, while Telegram already accepted the button. `/newbot` (and
  asking Claude for a bot) now sends the button straight away, and says to
  turn Bot Management Mode on only when Telegram refuses it. The whole flow is
  now covered by an end-to-end test, up to the launcher starting the new bot
  and it answering its first message from its project.

- **The launcher no longer reports its own shutdown as crashes.** Stopping
  it (Ctrl-C, or the service manager) logged every bot as *exited
  unexpectedly — respawning*, though none was respawned, and the launcher
  then waited out its 5-second fallback before exiting. It now exits as soon
  as the last bot has stopped, without the false alarm.

- **📄 Output and 🔎 Ask claude in `/tasks` work on Claude Code 2.1.332.**
  Its `/tasks` overlay titles a task's detail with the task's own description
  now, where it used to say *Shell details*, so every detail read as *Couldn't
  read the /tasks overlay*. The detail is now told apart by its *← to go back*
  hint. A background agent's row, which carries its model after the status,
  matches its task again, and an agent's detail shows its progress and prompt,
  which is what Claude Code draws there in place of output. Found by the new
  end-to-end scenario for `/tasks`.

- **A message the memory guard dropped can be sent again with a tap.** When
  memory was tight and the message was dropped, or nobody answered the
  question in time, the notice said to send it again, which from a phone
  meant retyping it. The notice now has ↩️ *Send it again*: it sends the same
  text through the same check, so a machine still short of memory asks again,
  now with someone there. Only the sender or an admin can tap it, and it is
  kept for a day.

- **A message that never reached Claude can be sent again with a tap too.**
  When Claude Code's input box didn't take the prompt or never appeared, or
  an earlier turn was still running, the error said *please send it again*;
  it now has the same ↩️ button. So does a dialog that was up before the
  prompt went in. Left out: a bot shutting down, since the restart forgets
  what the button would send.

- **Photos, files, albums, forwards and voice notes go past the memory guard
  no longer.** Only typed messages were checked, so a photo could start a new
  `claude` however little memory was left. They are checked like text now,
  and a dropped upload's ↩️ button sends it again with its files. A voice note
  now runs as its transcript does as text, so its turn also gets the tool-call
  lines and the completion notice it was missing, and the upload paths stopped
  answering a superseded message with *❌ Image error: Queue cleared*.

- **A mistyped command in a new thread gets "did you mean" too.** The check
  that answers `/comands` with the commands it probably meant only ran in a
  conversation already under way, so the first message of a new thread, or
  of any chat since the bot restarted, went to Claude as a prompt. It now
  goes by the project the thread opens in. `/projectcommands` and `/file`
  had the same gap and answered *No project set* there; they work from the
  first message too.

- **A dialog nobody answered is no longer reported as an error.** When one of
  Claude Code's dialogs ran past the question timeout, the chat was told
  twice: a ⏱️ line on the dialog's message, and a separate *❌ Error: Nobody
  answered Claude Code's dialog…* that made a pause look like a breakage.
  The ⏱️ line now says all of it (the dialog was left alone, Claude Code is
  paused on it, and the next message brings its buttons back), and no error
  follows. Only when that line can't be written on the dialog's message does
  the same text go out as a message of its own, marked ⏸️.

- **A permission prompt for a read or a search reaches the chat.** Claude
  Code folds reads and searches into one row (`● Reading 1 file…`), and that
  row's bullet goes on blinking under the permission prompt the call opened,
  about every 0.6 seconds. The bot looked for a dialog only on a screen that
  had stood still for 1.2 seconds, so it found this one by luck. A message
  sent while it was open came back after a minute as *Claude Code's input
  box never appeared*, and inside a turn the buttons could take most of a
  minute to arrive (41 seconds when measured, 3 now). The blinking bullet no
  longer counts as the screen changing, and a running turn looks for a
  dialog on a still screen, not only on a silent terminal.

- **A message held behind a turn that asks twice is delivered.** A message
  that arrives while Claude Code is still in a turn of its own waits for
  that turn, and relays a dialog that is in the way. It relayed one: a
  second was refused with *Claude Code opened another dialog straight after
  the last one*, and the message was dropped. Every dialog is now relayed as
  it opens, as each would be answered in a terminal.

- **A turn picked up after an unanswered dialog reports back.** A dialog
  nobody answers in time is left open and the chat is freed; the next
  message brings its buttons back, and Claude Code then carries on with the
  turn it was in. Nothing was watching that turn any more, so what Claude
  wrote after the dialog reached nobody: a plan approved late was carried
  out in silence. The rest of that turn's reply is now posted when it ends,
  ahead of the message that was waiting.

- **Claude's progress notes are shown.** Newer models can have what Claude
  says before a tool call arrive as a short note, which Claude Code draws in
  a terminal like any other text and files in the session's log as a
  thinking block. The bot read text blocks only, so these never reached the
  chat: not in the live message, not above a plan or a question, not in the
  reply. An intro written ahead of a plan was simply missing. They are now
  read as the text a terminal shows them as.

- **The reply lands under a dialog, not above it.** A dialog Claude Code
  opens partway through a turn (a plan to approve, a question, a permission
  prompt) is posted under the turn's live message. What Claude wrote to set
  it up stayed in that message, and so did the turn's final answer, edited in
  above the dialog where a Telegram edit neither notifies nor moves. After
  the last tap the chat looked as if nothing had come back. What Claude has
  written so far is now posted above the dialog, and the answer is posted
  under it as a new message, as it was for the bot's own `telecoder_ask_user`
  questions.

- **What Claude wrote above a question isn't posted twice.** A turn that
  stops to ask something posts what it has written so far above the
  question. The check that runs after each turn, which recovers a reply the
  chat didn't get, compared the session's log with the final answer alone,
  took the earlier part for lost, and posted the whole turn again under
  *📨 Catch-up*. It now counts what went out above the question.

- **A stopped turn keeps what Claude had written.** When a turn is stopped
  (a plan turned down, a permission refused, `/cancel`) Claude Code leaves a
  note in the user's place, and the bot read the note as a new prompt. The
  turn then had no text at all: its live message ended as *Done.* in place
  of what Claude had written, and each one wrote a warning and a copy of the
  screen to the bot's log.

- **A plan to approve arrives with the plan.** Claude Code asks "Would you
  like to proceed?" under the plan it has written, and only the question and
  its rows reached the chat, so a plan was approved there without being
  read. The plan is now posted in full ahead of the buttons, read from the
  file Claude Code keeps it in, since its screen holds only the end of a
  long one. A very long plan is sent as that file, and a plan sent back for
  changes is posted again when Claude asks a second time.

- **A plan longer than the screen can be approved.** Claude Code notes
  under such a plan's choices that part of it has scrolled away (`↑ 25 more
  lines`), and the bot read that note as a fourth choice it could make
  nothing of. The dialog then never reached the chat, and the turn sat
  waiting until the two-hour ceiling or `/cancel`.

- **A chat's mode is the one it is put in, on a busy machine too.** The bot
  cycles Claude Code to a chat's mode with Shift+Tab before each message, and
  pressed again when the screen had not redrawn in time, which took the
  session one mode past the one asked for: a chat on auto ran a turn in
  manual. Each press is now waited on until it shows.

- **A turn ends when its dialog is answered No.** Refusing a permission
  prompt, or leaving any dialog a tool had opened with Esc, ends the turn in
  Claude Code. The bot kept waiting for the refused tool to finish, which it
  never does, so the chat showed a turn still running until the two-hour
  ceiling or `/cancel`.

- **A mode Claude Code moves to itself stays.** `/plan` turns plan mode on,
  and Claude can enter it with a tool of its own. In a terminal that lasts.
  The bot put the session back in the chat's `/mode` before every message, so
  plan mode ended with the next one. A mode Claude Code moved to is now the
  chat's mode, shown and changed by `/mode`, and kept across restarts. A bot
  with guests is left as it was: there the mode an admin set is the one every
  turn starts in.

- **Approving a plan puts the chat back in the mode it had before plan
  mode.** A terminal offers "Yes, and use auto mode" under a plan. A session
  the bot starts is offered "Yes, and switch to bypass permissions" in its
  place, so a chat in auto mode could not approve a plan and stay in auto.
  The mode the approval names holds for the turn that carries the plan out,
  and the next message runs in the mode the chat had before `/plan`.

- **A chat whose session has a name takes messages again.** Claude Code
  draws a session's name into the top border of its input box, and the bot
  then no longer saw an input box there: every later message was refused with
  "Claude Code's input box never appeared". `/rename` names a session, and so
  does approving a plan, so a chat stopped working after either.

- **`/passes` and `/restart` reach Claude Code.** The list that tells a
  command of Claude Code's from a typo of the bot's was read from 2.1.326, and
  missed eleven commands 2.1.330 has. Two were within a typo of a bot command:
  `/passes` got "did you mean /bashes" and `/restart` got "/start".

- **`/commands` lists every command.** It had fallen behind the menu by
  sixteen, `/loop`, `/btw`, `/tasks` and `/effort` among them, and named
  `/cost` as the only other name for `/usage`. A test now holds it to the menu.
  The menu's line for `/clear` no longer says it clears the history: it starts
  a new conversation, and the old one stays in `/resume`.

## [1.3.0] — 2026-12-01

Upgrading from 1.2.0: several commands have new names, listed under *Changed*,
and the old names are gone. Every chat now runs Claude Code in a terminal, so
the SDK settings no longer do anything. A `.env` that still sets a removed
setting gets a line at startup saying it can go.

### Added

- **`/ctrlb` is Claude Code's Ctrl+B.** In a terminal, Ctrl+B moves the shell
  command or subagent a turn is waiting on to the background, so the turn
  carries on while it runs. A chat had no such key: a slow test run held the
  turn until it ended or ran into the ten-minute cap. `/ctrlb` presses the
  key. The status line offers it for as long as Claude Code's own screen
  shows *ctrl+b to run in background*, and the bot presses only then, and the
  key the screen names. The command then shows in `/tasks` like any other
  background task, dated from when it started.

- **Dialogs with tabs can be used.** Claude Code's `/permissions` keeps its
  allow, ask and deny rules on a tab each, and `/status`, `/config` and
  `/usage` are tabs of one settings dialog. The relay had no way along the
  tabs, and `/permissions` opened with a single button, Esc. Each tab now has
  a button. Which tab is open is drawn in colour only, so the bot reads how
  the screen is drawn as well as what it says. The footer's `↓ to select`,
  the way from the tabs into the list, is a button too. A tab that names no
  keys at all, like Stats, is read as a dialog by its tabs, which are the way
  back out of it.

- **`/cc <command>` runs Claude Code's own command** where the bot has one of
  the same name. The bot's `/model` and `/usage` answer first, and nothing
  could reach Claude Code's: `/cc model`, `/cc usage`. `/projectcommands`
  points to it under the names it shadows.

- **`/rewind` works from the chat.** Claude Code's own command to go back to
  an earlier prompt and restore the conversation, the files Claude edited
  since, or both. Its dialog reached the chat before, but could not be used:
  each prompt in its list takes two lines and was read as two rows, so the
  walk to a prompt ended on another one and was refused, and its fifth choice
  was never offered. Both screens are read as drawn now. The bot says what was
  restored, since the command prints nothing, and takes the prompt Claude Code
  hands back out of the input box, where the next message would have been
  typed onto the end of it. Turns taken back no longer show in `/recap` and
  `/prompts`. `/rewind` is in the `/` menu.

- **A dialog that takes text takes a message.** The relay only had buttons,
  so `/add-dir` without a path, `/export`'s file name and the search in
  `/config` could be opened and not used. A message sent while such a dialog
  is open is typed into its field, in place of what the field holds, and the
  dialog comes back as it then stands for a tap to commit. At a permission
  prompt a message is the note that goes with No, Claude Code's *No, and tell
  Claude what to do differently*. It never goes to Yes.

- **A list that shows a window of its rows can be scrolled.** `/rewind` draws
  five of its six choices and marks the edge with a bare arrow. Such a list
  now gets its edge row and a scroll button that brings in the next one.

- **Files sent together reach Claude as one message.** Telegram delivers
  files picked together one message each, with the caption on just one, so
  each became a turn of its own: an answer per file, none knowing about the
  others, and all but one without the caption. The bot now gathers the parts
  of an album and sends them as one prompt, images attached and the rest named
  for Read. A part it can't take, such as a video, is listed and the rest
  still go.

- **`telecoder watch` shows the live Claude Code screen behind a chat.** Each
  chat has a real `claude` in a pty, whose screen existed only inside the
  bot. Now the bot serves it read-only on an owner-only socket in
  `~/.telecoder/watch`, and `telecoder watch` shows it in your terminal as it
  changes. `--list` lists the sessions; `PTY_WATCH=false` turns it off.

- **Claude Code starts when the conversation is chosen, not on the first
  message.** The first message after `/project`, `/clear` or `/resume` used to
  wait for Claude Code to start, a few seconds and more for a long resumed
  conversation. The bot now starts it as those commands finish, and the
  message finds it ready or waits out only what is left. When memory is under
  the guard's floor the early start is skipped: nothing is ended for it and
  nobody is asked. A new session id is recorded with the first message, as
  before, so an early start nobody uses leaves nothing behind and is ended by
  the idle timeout. `PREWARM_CLAUDE=false` turns it off.

- **A new bot gets the TeleCoder icon.** `telecoder init` gives it to a bot
  that has no profile picture yet, without asking, and a bot made with
  `/newbot` starts with it. A plain letter on a coloured disc is hard to tell
  from the next bot's. `--icon` replaces a picture the bot has; `--no-icon`
  leaves it alone. A picture that's already there is never replaced unasked.

- **Your own Claude Code setup comes along on a bot without guests.** Claude
  in Telegram knew the project and what the bot handed it, and nothing of the
  account it runs as: no `~/.claude` (`CLAUDE.md`, skills, commands, agents,
  `settings.json`), none of your MCP servers or a project's `.mcp.json`, no
  plugin servers and no claude.ai connectors. `CLAUDE_PLUGINS` and
  `EXTRA_MCP_CONFIG` brought single pieces back. Now the Claude of your
  terminal is the one in Telegram. On a bot with guests the setup stays out
  as before, since a guest would otherwise work with your instructions and
  with connectors signed in as you; admitting a first guest takes it out from
  each conversation's next message. `CLAUDE_USER_SETUP` is `auto` by default,
  and `on` or `off` force it. `CLAUDE_PLUGINS` and `EXTRA_MCP_CONFIG` stay,
  for a bot where the setup stays out or for something only the bot should
  have.

- **`/model` and `/effort` reach one thread, new threads, a whole chat, or
  everywhere.** A `/model` in a thread pinned only that thread, and "apply to
  all bots" set a chat-wide value that every thread with a pin of its own kept
  shadowing, so switching back meant `/model opus` in each of them. A choice
  now has four levels, as a word at the end or a button on the confirmation:
  nothing for this thread only, `new` for this thread and new threads in the
  chat, `chat` for every thread in the chat, and `all` for every chat on every
  bot (admins only). A wider level clears the narrower choices under it. A
  thread with a conversation open switches on its next message, and one in
  the middle of a reply when the reply is done. A bare `/model fable` sets
  only the thread it is typed in, in the All view too, where Telegram opens a
  new thread for it. The picker and `/status` say where the value comes from.

- **A set-aside message can be sent sooner.** The notice under a message set
  aside with `/later`, or with Ask me after, had only Take back, so changing
  your mind before the question came meant taking it back and typing it again.
  It now has ⚡ Interrupt & send while a turn runs, which stops the turn and
  sends the message in its place as `/steer` does, and 📤 Send now while
  nothing runs.

- **A memory guard before a message starts a new `claude`.** Every chat keeps
  its own `claude`, a few hundred MB each, and on a machine already in swap
  the one that starts next can take it down. A message that would start a new
  one now reads the kernel's available memory first. Under the floor
  (`MEMORY_GUARD_MIN_AVAILABLE_MB`), claudes idle for five minutes
  (`MEMORY_GUARD_REAP_IDLE_MS`) are ended, which costs their chats a few
  seconds of resume. Only when that still leaves too little is the chat
  asked: start anyway, end the longest-idle claude first, or drop the
  message. A message to a running claude never asks, and `0` turns the guard
  off. `/botstatus` shows the machine's available memory and swap, and how
  many claudes are running.

- **`/commands <words>` searches the commands, and a mistyped command gets
  "did you mean" buttons.** Telegram's `/` menu only matches the start of a
  name, so `/kill` found nothing and neither did `/task`. `/commands kill`
  searches names and descriptions. A slash command the bot doesn't have used
  to go to Claude as a prompt; now, when it is a typo or a prefix of a bot
  command and Claude Code's own command list doesn't know it either, the
  likely commands come back as buttons, and a tap runs the one you meant with
  the arguments as typed.

- **`/tasks` shows a background task's output.** Claude Code's `/tasks` lets
  you open a task and read what it has printed so far; TeleCoder's showed
  only its details. A task now has 📄 Output, which opens that view in the
  chat's Claude Code and relays its status, runtime, command and output. The
  🔎 Ask claude list has a button per row that does the same, so work the bot
  never saw start (a shell Claude backgrounded itself, anything from before a
  restart) can be read too.

- **Several questions arrive as one form.** Each question Claude asked through
  `telecoder_ask_user` was a message of its own, and a tap on it was final.
  Related questions (two to four) now come as one message, as Claude Code's
  own question dialog does it: a tap records the answer and moves to the next
  question, a numbered row goes back to any of them to change it, and nothing
  reaches Claude until you tap Submit.

- **`/deletethread`, and threads deleted by hand are let go.** Telegram tells
  a bot nothing when a thread is deleted, so a deleted thread's session lived
  on: its `claude` ran until the next restart, and a turn still working sent
  its replies nowhere. `/deletethread` deletes the thread it's sent in with
  all its messages and ends its session, mid-turn too; the conversation stays
  in `/resume`. A thread deleted from Telegram's own menu is let go the first
  time a send into it fails. One deleted while idle sends nothing, so an idle
  `claude` is now ended after an hour (`CLAUDE_PTY_IDLE_TIMEOUT_MS`) and
  resumes on the next message, never while a turn, background task or
  background shell runs.

### Changed

- **Claude Code's interactive-only commands get past the typo fallback.**
  The fallback took a name for a typo when Claude Code's headless command list
  lacked it, and that list leaves out interactive-only commands and every
  alias: `/export` got "did you mean /effort", `/hooks` `/loops`, `/theme`
  `/tree`, `/skills` `/shells`, `/rc` `/cc`. The bot now knows Claude Code's
  own command names and lets them through, and the "did you mean" reply has a
  last button that sends the command to Claude Code as typed, for a name it
  doesn't know yet.

- **Claude Code's `/cd` works from the chat, and the bot follows it.** `/cd`
  moves the conversation to another directory, transcript and all. The bot
  kept the old one: the typo fallback took `/cd` for `/cc`, and after a move
  `/branch`, `/history`, `/tree` and `/resend` read the transcript where it
  no longer was, and the next restart of Claude resumed in the old directory.
  Now `/cd` reaches Claude Code, and its CwdChanged hook moves the bot's
  record of the conversation, the live Claude's, the background relay's and
  the thread's name with it, once the transcript is in its new place.

- **`/schedule` is `/loop`, Claude Code's name for it**, and reads its input the
  way Claude Code's `/loop` does: `/loop 5m <prompt>` or `/loop <prompt> every
  20m`, run once at once and then on the interval. Times of day and raw cron
  still work and wait until due. `/loops` lists the loops with a button to
  stop each, in place of `/schedules` and `/unschedule`; `/proactive` is
  Claude Code's alias. A `/loop` without an interval, where Claude Code lets
  Claude pick when to run again, says how to give one: that runs on a tool
  the bot blocks, since its runs fire inside `claude` and never reach the
  chat.

- **`/clear` starts the new conversation at once**, as Claude Code's does,
  instead of asking first and warning that it can't be undone: the previous
  conversation stays in `/resume`, and the ↩️ button under the reply goes back
  to it. `/clear <name>` starts it under that topic, as Claude Code's
  `/clear <name>` names the new session, and `/branch <name>` names a branch
  the same way. `-y` is accepted and ignored.

- **Claude Code's aliases reach the bot's command too**, as `/cost` already
  did for `/usage`: `/stats` is `/usage`, `/reset` and `/new` are `/clear`,
  `/continue` is `/resume`, `/undo` and `/checkpoint` are `/rewind`, and
  `/bashes` is `/tasks`. Before, they went to Claude Code past the bot, so
  `/new` skipped what the bot's `/clear` does: the topic, the thread's name
  and the ↩️ button back.

- **The line under each reply is the footer**, in the bot's words as in its
  command: its `/footer` menu, the agent's topic tool and the docs no longer
  call it the status line, which is Claude Code's name for something else.
  The live message during a turn is the live status message.

- **Commands were renamed, so that a Claude Code name means in the chat what
  it means in Claude Code.** Ten bot commands had a name Claude Code uses for
  something else, which kept Claude Code's own out of reach except through
  `/cc`. They have new names: `/status` is `/info`, `/permissions` is `/gate`,
  `/fork` is `/branch`, `/schedule` is `/loop`, `/project` is `/dir`, `/recap`
  is `/history`, `/statusline` is `/footer`, `/version` is `/botversion`,
  `/update` is `/botupdate`, and `/stop` is gone as an alias of `/cancel`. The
  bot keeps a Claude Code name only where its command does the same thing, as
  `/model`, `/clear`, `/resume` and `/tasks` do. `/usage` is one of those now,
  beside `/cost`, which is Claude Code's alias for it. The old names are
  Claude Code's now: `/status` opens its settings dialog, and a habitual
  `/fork` or `/schedule` starts an agent there.

- **Related commands start alike**, so that Telegram's `/` menu, which filters
  on the start of a name, lists a family at once: `/botrestart`, `/botrebuild`,
  `/botversion` and `/botupdate` join `/botstatus` and `/botname`;
  `/threaddelete`, `/threadcleanup` and `/threadkeep`; `/loop` and `/loops`;
  `/branch`, `/branchaccept` and `/branchdecline`. `/sync`
  is `/resend`, and `/ping` is no longer an alias of `/botstatus`. The old
  names are gone: `/restartbot`, `/rebuildbot`, `/deletethread`, `/cleanup`,
  `/keep`, `/accept`, `/decline`, `/schedules`, `/unschedule`, `/sync` and
  `/ping`. Entries below this one use the names of their time.

- **A copy of a conversation is a branch, not a fork.** Claude Code calls it
  that, and its `/fork` now starts a background agent. The button under every
  reply is `🌱 Branch`, a waiting message has `🌱 Ask in a branch`, and the
  bot's messages, the docs and the guide (now *Threads and branches*) say
  branch throughout. New branch threads are named with 🌱 in front; threads
  made before keep their 🍴.

- **Buttons from before the renaming no longer work.** What a button sends
  back was still named after the old commands (`fork:`, `statusline:`,
  `restartbot:`…), so that buttons already in a chat kept working. It follows
  the commands now, and so do the code and its file names. A button on a
  message from before this build that belongs to a renamed command (Branch
  under an old reply, Ask in a branch, an open `/footer`, `/dir`,
  `/botrestart`, `/botrebuild`, `/botupdate`, `/threaddelete` or
  `/threadcleanup` menu) answers *This button is from before an update and no
  longer works*, as does any button nothing recognises, which used to leave
  the tap spinning. A branch sent to another bot and not accepted yet has to
  be sent again. Two paths kept only for older buttons went with it: the
  thread choice of branch pickers from before threads were the default, and
  the single *apply to all bots* button of early model and effort messages.

- **`/teleport` is `/terminal` now.** Claude Code has a `/teleport` of its
  own (alias `/tp`): send the session to the cloud, or resume one from
  claude.ai. The bot's command of that name is older, a Claudegram one, and
  does something else: it gives the `claude --resume … --fork-session` line
  to carry on in a terminal. A bot command wins over Claude Code's of the
  same name, so Claude Code's could not be reached from a chat. The bot's is
  now `/terminal`, still admin-only, and `/teleport` goes to Claude Code like
  any other of its commands.

- **`/context` is Claude Code's own.** It used to be a report the bot built
  itself, a Claudegram feature: token counts and dollars from the last reply,
  or, with none cached, a second `claude -p /context` on a fork of the
  session, without the chat's MCP tools or settings, whose output the bot no
  longer parsed. Now `/context` goes to the chat's Claude Code like `/compact`
  does, and the reply is the report it gives in a terminal: what fills the
  context window by category (system prompt, tools, MCP, memory files,
  skills, messages, free space), then the MCP tools and skills, each table
  one line per row. Like any prompt it waits for a running turn; the status
  line under every reply still shows how full the context is.

- **`TERMINAL_UI_VERBOSE` is now `FULL_TOOL_INPUTS`.** The old name dates from
  `/terminalui`, which is gone; what the setting still does is show a tool's
  full input (the whole Bash command, the full path) in the live status
  message. The old name keeps working, and a startup line says to rename it.
  `.env.example` no longer claims it lengthens session-restore previews, which
  it hasn't done for a while.

- **`/ping` is `/botstatus` now.** Claudegram's `/ping` answered "🏓 Pong!" and
  an uptime, which `/botstatus` already shows next to the version, memory and
  Claude processes, and both answer mid-turn.

- **On macOS the screen can sleep while the bot runs.** The bot ran
  `caffeinate -di` from its first day, a habit from running Claudegram on a
  laptop: `-i` keeps the Mac from idle-sleeping, which the bot needs, and
  `-d` kept the display lit as well for as long as the bot ran, which it
  doesn't. It now runs `caffeinate -i -w <pid>`, so caffeinate also ends with
  the bot rather than outliving a crash.

- **The wizard says what the background service will be before asking.** The
  question at the end of `telecoder init` used to name only the command. It now
  says what `telecoder service install` would set up on this machine first: a
  systemd user service, and that it will ask about lingering (or that lingering
  is already on), or a LaunchAgent on macOS. Where it can't install one, on a
  platform without systemd or launchd or where `systemctl --user` can't be
  reached, it says why instead of asking a question that would end in an error.

- **A voice note without a Groq key says how to turn transcription on.**
  Declining voice in `telecoder init` is the common answer. A voice note or
  `/transcribe` then got a "Transcribing..." ack followed by a raw
  "GROQ_API_KEY not configured" error. Now it says where to get a key and
  how to add it: run `telecoder init` again, which keeps the other answers,
  or put it in the .env file and `/restartbot`. The wizard's voice question
  is worded as optional and says it can be turned on later.

- **Files you send are saved under `~/.telecoder/uploads/`, not in the project.**
  A photo sent in a chat used to land in `<project>/.telecoder/uploads/`, leaving
  a folder in every project someone had sent a picture to, with a `.gitignore`
  of its own to keep the pictures out of commits. They now go to
  `~/.telecoder/uploads/<project name>/`, and Claude gets the path as before.
  It is the one part of `~/.telecoder` the scope guard lets Claude read without
  asking, since what's in it is yours, not the bot's. Nothing is written to a
  project any more.

- **The memory guard's question can wait for room.** When memory is tight and
  reaping the idle claudes isn't enough, the chat used to have three answers:
  start anyway, end the longest-idle claude, or drop the message — and letting
  it sit dropped it. Two more now: **Check again** reaps and reads the machine
  again, and re-asks over the same message with the fresh numbers when it still
  doesn't fit; **Wait for room** does that every 30 s and starts Claude the
  moment it fits, with start anyway and drop still under the message meanwhile.
  What a wait is really waiting for is the other claudes to cross the reap
  window, so a claude that was busy when the question went up is ended as soon
  as it has sat idle long enough. A wait that runs out asks again instead of
  dropping: the chat said it wanted that message.

- **The memory guard counts the claude it just let through.** A new `claude`
  takes its memory over its first seconds, and MemAvailable doesn't move until
  it does, so two threads started together both read the same figure and both
  passed. Every spawn the guard lets through now counts as a few hundred MB
  spent for half a minute. The floor is `auto` by default, a quarter of RAM
  with a 1 GB minimum: with 1 GB left, an 8 GB box is usually deep in swap
  already. `MEMORY_GUARD_MAX_SWAP_USED_MB` can make heavy swap use a trigger
  too; it's off by default because swap stays full long after the squeeze.

- **CCR runs in the pty.** A chat on Claude Code Router took the Agent SDK
  path whatever its `/method`, so the PTY-only features stayed behind on it.
  The pty now spawns CCR's wrapper around the same `claude`, so everything
  carries over. A session still never crosses backends: the pty refuses to
  resume one the other backend minted and starts fresh.

- **The status line is on by default**, with its topic line. Project, effort,
  model, context and cost show nowhere else in Telegram, and a new user
  doesn't know `/statusline`. It's sent silently now: the reply above it
  already rang the phone. `STATUS_LINE_DEFAULT=false` restores the old
  default; the last-prompts and `claude --resume` lines stay opt-in.

- **`/status` shows what a Telegram user acts on**: bot, project, topic,
  effort, model, provider, context, cost and last activity. The
  session id is one tap away under `/statusline`'s "Show session", and the
  bot's uptime is `/botstatus`'s. Created, Working Directory and Uptime are
  gone from it.

- **`/status` names the effort and model that served the last reply, and who
  picked them.** "Effort: Default" and "Model: Claude Code default" said only
  that the chat had set neither, not what the reply ran with. Both are now
  read from the session log, so `/status` says "High (Claude Code's default)"
  or credits `/effort` and `/model` when the chat chose. Before the first
  reply it says the pair is known after it. The model no longer shows as a
  placeholder after a bot restart, and the status line under each reply shows
  the logged effort in place of "Auto".

- **`/botname` renames the bot, and the name no longer follows the project.**
  The display name used to be rebuilt as "name — project" on every project
  switch, resume and topic reset. Telegram throttles renames so hard that one
  could be refused and dropped, leaving the wrong project showing for hours,
  and the project is in the status line and the thread names anyway.
  `/botname <name>` (admins only) now sets a fixed name, kept per bot, that
  wins over `BOT_NAME`. A rename Telegram refuses is reported with the
  cooldown left and sent again when it ends. `/botname reset` goes back to
  `BOT_NAME`, and `/botname` alone shows the name Telegram has.
  `DYNAMIC_BOT_NAME` is gone.

- **The turn log says a backgrounded shell is running.** A command Claude
  started in the background returns at once with no output, and the live log
  drops an empty result, so it looked like a command that finished with
  nothing to say. One moved to the background at the foreground time limit
  looked finished with whatever it had printed so far. Both now get the line
  Claude Code's own tool row shows, "Running in the background", pointing at
  `/tasks` for the output so far.

- **`/rebuildbot idle` also waits for background shells, topic naming and
  thread renames.** Its idea of "nothing left to finish" was turns, queued
  messages, self-started turns and background tasks. A shell command Claude
  left running, the Haiku call naming a turn's topic and a thread rename
  waiting out Telegram's cooldown slipped past it, and a restart over the
  last two left the thread under its old name. Each now holds the restart and
  is named in the tally.

- **An answer to a ForceReply prompt is routed by the prompt's id**, not by
  phrases in its text ("Set Project Directory", "Download File", "Transcribe
  Audio") that had to stay in step with the handlers. The tracker that already
  knew which messages were prompts, for the group mention gate, now also knows
  which flow each opened. An answer to a prompt from before a restart goes to
  Claude as a message; re-open the prompt.

### Removed

- **`/provider`.** It opened a picker of backends, from Claudegram's days of
  several. Two are left, Claude and CCR, and `/ccr` already switches a chat
  between them in one tap, with the same confirmation before a live session is
  left behind and the same summary carried over. `/ccr` is now the one switch,
  and `/status` shows which backend a chat is on. Without `CCR_ENABLED` a typed
  `/provider` used to be dropped without a reply; it now goes to Claude Code
  like any other command the bot doesn't own.

- **`CANCEL_ON_NEW_MESSAGE`.** Claudegram's switch to have every new message
  stop the running turn. In Claude Code a message sent mid-turn waits its
  turn, and TeleCoder already has the per-message choice: `/steer`, or
  ⚡ Interrupt & send on a waiting message. A `.env` that still turns it on
  gets a line at startup.

- **Settings that did nothing.** `AGENT_WATCHDOG_ENABLED`,
  `AGENT_WATCHDOG_WARN_SECONDS`, `AGENT_WATCHDOG_LOG_SECONDS`,
  `AGENT_QUERY_TIMEOUT_MS`, `AGENT_SILENCE_TIMEOUT_MS`,
  `AGENT_STALE_TOOL_TIMEOUT_MS` and `CLAUDE_REASONING_SUMMARY` were read only
  by the SDK transport, and `STREAMING_DEBOUNCE_MS` by nothing since February,
  yet all of them were still parsed and still in `.env.example`. A startup
  line names any that are still set. Gone with them is the step that cut a
  trailing "Reasoning Summary" off every reply: only Claudegram's SDK prompt
  asked for one, so all it could still do was cut a reply that really ended
  with that heading.

- **Spoken replies (`/tts`) and `/transcribe`.** Both came from Claudegram
  and stand in for nothing Claude Code does: `/tts` read each reply aloud
  through Groq Orpheus or OpenAI, and `/transcribe` turned audio into text
  without Claude ever seeing it. Voice notes still become prompts, which is
  the phone's way of typing. An audio file now gets a reply saying to record
  a voice note instead. Gone with them: the `openai` dependency, `ffmpeg` on
  the service's `PATH`, `TTS_ENABLED` and the other `TTS_*` settings,
  `OPENAI_API_KEY` and `TRANSCRIBE_FILE_THRESHOLD_CHARS` (a startup line says
  so while they are still in `.env`).

- **`/handoff`.** It wrote the conversation to a markdown file in the project and
  sent it as a document. Claude Code's own `/export` does the same from the pty,
  `/terminal` carries a session to a terminal, and `/fork` and `/spinoff` carry
  it to another chat. It was also the last thing that wrote to a project's
  `.telecoder/` folder.

- **The SDK transport.** Every chat runs Claude Code in a pty now: the real
  `claude` CLI, on your own login, with your `CLAUDE.md`, skills, plugins and
  slash commands. The Agent SDK path was Claudegram's custom agent with a
  system prompt of its own, it lagged the pty on every feature (`/shells`,
  task output, `/btw` without a running turn, scheduled prompts, the live
  screen), and Anthropic's SDK terms do not allow third-party products to
  offer claude.ai login on it. The SDK stays only for the one-shot Haiku
  side calls. Gone with it: `/method`, `telecoder init`'s transport question
  and `--transport`, `CLAUDE_METHOD_DEFAULT`, `CLAUDE_SDK_LOG_LEVEL` and
  `CLAUDE_SDK_LOAD_USER_SETTINGS` (a startup line says so while they are
  still in `.env`), `/cost`'s per-turn tally (the live session's totals
  replace it), and the one-tap "switch to CCR and retry" offer on a Max
  throttle with `CCR_AUTO_PROMPT_ON_THROTTLE` — it read the error off the
  SDK's result, which the pty never sees; `/ccr` is the switch. `/mode`'s
  default is `auto` everywhere, Claude Code's own.

- **The `/file` prompt.** Sent bare, `/file` posted a "Download File" card
  with eight guessed-at files and waited for a reply. Nobody browses a project
  that way when Claude can send the file by name; `/file <path>` stays, for a
  file you know while Claude is busy, and bare `/file` says how to use it.

- **`/terminalui` and `TERMINAL_UI_DEFAULT`.** The "classic" mode it switched
  to was Claudegram's: a bare "Thinking…" bubble and Telegram's "typing…"
  indicator, with no sign of what Claude was doing. Every turn now has the
  live status line, and `/verbosity` sets how much it shows. The typing
  indicator, which Telegram Desktop animates on the CPU for the whole turn, is
  gone with it. `TERMINAL_UI_VERBOSE` stays: it is a verbosity override.

- **`/newproject`.** Making a folder under the workspace is file management,
  not Claude Code: ask Claude to create the project, or `mkdir` it, and open it
  with `/project`. `/newbot` says so too for a project folder that isn't there.

- **Claudegram's agent modes, session list and process controls.** TeleCoder
  is for the real Claude Code experience in Telegram, and these came over from
  the fork it started as, each standing in for something Claude Code now does
  itself. `/plan`, `/explore` and `/loop` wrapped the prompt — a pasted
  "PLAN MODE — STRICT" directive, an "Explore the codebase and answer:"
  prefix, a re-prompt until Claude said "DONE" (`MAX_LOOP_ITERATIONS`) — where
  `/mode plan` is Claude Code's own plan mode and Claude Code works until a
  task is done; its `/loop` skill reaches it now that the bot no longer
  shadows the name. `/sessions` and `/continue` listed and resumed the bot's
  own session history, which `/resume` covers with Claude Code's real list; the
  ▶️ Continue button under a restart notice still works. `/streaming` and
  `STREAMING_MODE=wait` held a whole reply back until the turn ended, which the
  status line and the action log were never written for: replies stream.
  `DANGEROUS_MODE`, Claudegram's auto-approve-all, only ever moved the SDK
  transport's default; `/mode` and `/autoapprove` are the controls, and
  `/status` and `/botstatus` lose the rows that reported these. `BOT_MODE` and
  `scripts/telecoder-botctl.sh` were its dev/prod process control: a checkout
  runs under pm2 or systemd, which restart the bot when it exits, and
  `/restartbot` in a terminal says so instead. A `.env` that still sets one
  of the settings gets one line at startup.

- **Telegraph.** With `TELEGRAPH_ENABLED=true`, every reply over 2,500
  characters, every `/handoff` note and every closed action log was also
  published to telegra.ph as a public, undeletable Instant View page, and
  Claude was told to write for Telegraph's renderer. The idea came over from
  Claudegram; it was off by default since 1.2.0, and the reply it duplicated
  already arrives in the chat in full. The `/telegraph` command and its
  per-chat toggle, `/telegraph <path>`, the `telecoder_publish_telegraph`
  agent tool, the `--telegraph` init flags and the setting are gone. The
  action log stays in the chat, drawn one last time when the turn ends. A
  `.env` that still sets `TELEGRAPH_ENABLED` gets one line at startup saying
  so.

### Fixed

- **A row past the first in `/config` can be tapped.** The dialog opens with
  its keys in the search box and the list's cursor resting, drawn grey, and
  the first ↓ moves to the list without moving down it. The walk to a row was
  counted from the cursor and stopped one short, so every row but the first
  was refused. The bot now sees that the list is resting and gives it the keys
  first.

- **A search typed into `/config` after a row was picked is typed into the
  search box.** Picking a row leaves the keys on the list, where Space means
  "change this setting". The bot presses `/` first, as the footer says to.

- **`/memory` offers all four of its rows.** It draws a cursor on its
  Auto-memory switch and another on its list, one of them grey, and read as
  text that was two cursors: one row was offered.

- **A command sent by its alias goes through.** `/allowed-tools`, `/undo`,
  `/routines` and the like were refused with "Claude Code's input box didn't
  take your message". The menu under the box shows the command's own name,
  `/permissions (allowed-tools)`, and its marked row was read as the box.

- **`/config` can be sent again, and so can any command with a long menu of
  matches.** While a slash command is typed, Claude Code draws the commands it
  could mean under the input box, in the footer's place. With plugins that
  add commands of similar names the menu ran to ten rows, which put the box
  above the rows the bot reads to check its text arrived. Every attempt was
  reported as "Claude Code's input box didn't take your message". The box is
  now found above a menu of that shape, and above nothing else.

- **A turn Claude seemed to have started itself no longer holds a bot up for
  good.** Such a turn opens on a record in the session log and only a record
  closes it, so one opened by mistake stayed open until the bot restarted:
  `/rebuildbot idle` waited on it ("answering a background task"), the idle
  reaper kept its claude running, and a message could wait behind it. Once
  Claude has sat at its prompt for two minutes, doing nothing and with its
  log still, the turn now counts as over, and anything it wrote goes out.

- **A bot starting up during a Telegram outage is no longer killed over and
  over.** Under the launcher, a bot only began telling it "still alive" once
  it had finished starting, and on Telegram errors startup can take longer
  than the 90 seconds the launcher waits. The launcher then took the bot for
  stuck and force-stopped it, every two minutes until Telegram recovered,
  each time cutting off its Claude sessions. Bots now send that signal from
  their first second, and a restart asked for during startup is a clean exit.

- **A pause in the middle of a reply no longer ends the turn.** Claude can
  stop for a second or two while writing an answer, with no spinner on
  screen, and the bot took that for the end. It sent an empty "Done" a
  moment before Claude finished, and the answer never reached the chat.
  Without Claude's Stop signal, a turn now ends only once the session log
  shows it over, or after 15 seconds of quiet when that signal was lost.

- **A task's details in `/tasks` no longer say "Status: running" and
  "Backgrounded: yes".** The list holds the tasks still running in the
  background and nothing else, so both lines said the same for every task.
  The view starts with when the task began.

- **`telecoder init` and `telecoder doctor --live` reach Telegram through the
  proxy.** Both asked Telegram about the bot token directly, whatever
  `TELEGRAM_PROXY_URL` or `HTTPS_PROXY` said. On a network that blocks
  Telegram, which is what the proxy is for, the wizard stopped at the token
  and the check reported Telegram as unreachable. Both now go through the
  proxy the bot would use, and say so. A proxy the wizard finds in your
  shell's environment is written to the `.env` as `TELEGRAM_PROXY_URL`,
  because a service starts the bot without that environment. Without a proxy,
  a failure to reach Telegram now names the setting.

- **Files sent to the bot come through the proxy too.** With
  `TELEGRAM_PROXY_URL` set, or `HTTPS_PROXY` in the environment, the bot
  reached Telegram's API through the proxy but downloaded a photo, a document
  or a voice note directly. On a network that blocks Telegram, which is what
  the proxy is for, every upload failed. The download now goes through the
  same proxy.

- **The `/` menu and `/verbosity` no longer speak of a second transport.**
  `/shells` was listed as "(PTY mode)" and the debug tier as reserved for
  "SDK internals", from when a chat could run on the Agent SDK instead of in
  a pty. Every chat runs in a pty now, so both are gone. So are "the terminal
  mode" in what `telecoder doctor` says when node-pty doesn't load, and "PTY
  chat" in the configuration reference and `.env.example`.

- **The "Context Compacted" notice no longer suggests `/handoff`.** The
  command was removed, but the notice sent when Claude Code compacts a
  conversation by itself still ended with a tip to run it first.

- **The proxy hint no longer suggests a SOCKS proxy.** When the bot can't
  reach Telegram at startup it suggests `TELEGRAM_PROXY_URL`, and gave
  `socks5://127.0.0.1:1080` as the example. The bot connects through an HTTP
  or HTTPS proxy only, so that value could never work. The hint now names an
  HTTP proxy, and the setting is in the configuration reference.

- **The status line no longer ends in `💰 $0.00`.** The cost in the status
  line, in the verbose usage footer and on a "Session Cost" line in `/status`
  was a figure the SDK transport read off each reply. Claude Code writes no
  pricing into the session log, so with every chat in a pty there was nothing
  to fill it: the status line showed `$0.00` under every reply, the footer
  `$0.0000`, and the `/status` line never appeared. All three are gone.
  `/cost` is where Claude Code says what a conversation cost.

- **A `!command` runs, and the permission gate checks it.** A message that
  starts with `!` is Claude Code's shell mode: the rest runs as a shell
  command, with no tool call. Through the bot it mostly didn't run, and ended
  in "Claude Code's input box didn't take your message", because the bot
  didn't recognise the input box in shell mode. And what did run skipped the
  permission gate and the scope guard, which are tool hooks: on a shared bot a
  guest's `!sudo …` ran where Claude's own would wait for an approver. Such a
  message now goes through the same gate before it is typed, and one that is
  denied or left unanswered never runs. Telegram still gets Claude's reply to
  the command, not the command's own output.

- **Claude no longer asks before a destructive command when the mode says not
  to.** The note the bot adds to Claude's system prompt told it to confirm
  anything irreversible (`rm -rf`, `sudo`, a force-push, `DROP TABLE`) with a
  question first, whatever the permission mode. In bypass mode that overruled
  what the chat had picked with `/mode`. The line is gone: how much Claude
  asks is `/mode`'s to say, and on a shared bot the permission gate still
  holds those commands for an approver.

- **`/terminal` (`/teleport` until this release) forks the session, as it
  said it did.** Its message promised that Telegram and the terminal could
  each carry on, but the command it gave
  was a plain `claude --resume`, which reopens the same session the chat's own
  Claude Code still has open, with both of them writing to one log. It now
  adds `--fork-session`: the terminal gets the conversation under a new id.

- **The 🍴 Fork button is under the reply, every time.** A turn that asked a
  question and had nothing to add after the answer put the button on the
  "✅ Done" bubble above the question, where it read as a stray button rather
  than the reply's fork point. It is now under the prose that went out ahead
  of the question. And a turn Claude started itself, when a background task
  reported back, got no button at all; its reply forks like any other now.

- **Claude's send-file tool follows the same rules as `/file`.** It checked
  only that the path was under the workspace or `/tmp`, and the scope guard
  that prompts for a credential path watches Read and Bash, not MCP tools. So
  a guest who asked Claude for `~/.ssh/id_rsa` got it, unless Claude happened
  to read it first. Both routes now refuse credential and bot-state paths
  for everyone and confine a guest to the chat's project, as `/file` has.

- **The wizard's typed answer stays next to its question.** After a question
  long enough to wrap, `telecoder init` parked the cursor at the right edge of
  the screen, and the `y` or `n` typed there sat a line's width away from its
  `[Y/n]`. readline was never told the terminal's width.

- **A background task claude stopped no longer shows as running forever.**
  Claude writes no task-notification for a task it ends with TaskStop, and
  that notification was the only thing that retired a task, so "🔄 Running in
  background" stayed under every later reply until the bot restarted, and the
  idle restart waited for it. A Bash call's response now records claude's own
  id for the task, and TaskStop on that id retires it as stopped.

- **`TTS_ENABLED=false` turns spoken replies off.** The setting was read
  but never checked, so a chat with `/tts` on kept getting voice replies.
  Now it stops them for every chat, `/tts` says they're off, and the
  command leaves the `/` menu.

- **`TRANSCRIBE_ENABLED=false` turns off voice notes too**, not only
  `/transcribe`. A voice note was still downloaded and transcribed.

- **`telecoder help <command>` lists the command's options.** It showed only
  the one-line summary, though the install docs pointed to it for the
  flags. `<command> --help` shows the same.

## [1.2.0] — 2026-11-14

### Install

- **`npm install -g telecoder`** — TeleCoder installs as an npm package with
  a `telecoder` command: `telecoder start` runs one bot, or every bot in
  `instances.json` when there is one; `telecoder doctor` checks Node, the
  `claude` CLI and its login (without spending anything), node-pty and the
  toolchain it needs, and the config, with `--live` asking Telegram about the
  token; `telecoder --version` and `telecoder help` do what they say.
- **`telecoder service install`** runs the bot in the background: a systemd
  user unit on Linux (enabled, with lingering after asking, so it survives
  logout and reboot) or a LaunchAgent on macOS, pointing at the `node` and
  `telecoder` it was installed with and a `PATH` that finds `claude` and
  `git`. `/restartbot` restarts it from chat; a configuration error stops it
  instead of crash-looping (exit 78, `RestartPreventExitStatus=`; exit 0
  under launchd, which can't single out one code). A changed unit is shown
  as a diff before it is replaced; `status`, `logs`, `restart` and
  `uninstall` go with it, and `--name` allows several installs. Under
  `sudo -u` (no `XDG_RUNTIME_DIR`) it points `systemctl --user` at the
  user's running manager itself, found by its bus socket in
  `/run/user/<uid>`; when no manager runs (no login, no lingering) it leads
  with the fix, `sudo loginctl enable-linger <user>`. Without
  `systemd --user` it prints the unit and a manual fallback; npx installs
  are pointed at `npm install -g` first.
- **`telecoder init` sets a bot up in a few questions** — it runs doctor's
  checks (offering `claude auth login` when Claude Code isn't logged in),
  takes the bot token masked and checks it with Telegram, and finds your user
  id by having you send the bot `/start`, so there is no @userinfobot step
  (the bot answers that `/start` at once, pointing you back to the terminal).
  Then the workspace, SDK or PTY, and voice transcription and Telegraph if you
  want them. It writes a `.env` with only those settings, readable by you
  only, and the bot messages you to say it's set up. An existing `.env` can
  be kept, edited with its values as defaults, or started over (backed up
  first). `--token-env VAR`, `--owner-id`, `--workspace`, `--transport` and
  `--yes` run it from a script. When the Claude login is a variable in the
  shell's environment (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`) rather than stored credentials, it offers to save
  it in the `.env` too (`--yes` does), since a background service never sees
  that environment and would start logged out; `telecoder doctor` warns
  about such a login as well.
- **Config lives in `~/.telecoder`** for an npm install (`TELECODER_HOME`
  moves it): `.env`, `instances.json` and the Telegraph account file sit next
  to the existing state files. A source checkout with a `.env` or
  `instances.json` next to `package.json` keeps using those, exactly as
  before.
- **An npm install updates and restarts without a checkout** — `/update`
  also offers `npm install -g telecoder@latest`, `/version` compares the
  installed version with the latest release, and `/restartbot` exits for the
  service manager to start it again (`telecoder service install` sets one
  up; pm2 works too). `/rebuildbot` is for source checkouts
  only and says so elsewhere.
- **A shorter README** — the README is now the pitch, how TeleCoder compares,
  a three-command quick start and links; the reference moved to `docs/`
  (install, features, commands, multiple bots, providers, sharing,
  configuration, security, architecture). Corrected on the way: the
  `CLAUDE_SDK_LOG_LEVEL` and Groq `TTS_VOICE` defaults, `HOME_PROJECT`,
  `/spinoff` and `/autoapprove` in the command list, and which commands are
  admin-only.

### Security

- **`/file` and `/telegraph <path>` can't hand out credentials** — both
  accepted any path under `WORKSPACE_DIR`, which defaults to your home
  directory, so any guest on a shared bot could fetch
  `~/.claude/.credentials.json` with `/file`, or publish `~/.ssh/id_rsa` as a
  public page with `/telegraph`. Guests are now confined to the chat's project
  directory, admins keep the whole workspace, and the scope guard's list of
  credential and bot-state paths (`.env` files, `~/.ssh`, `~/.aws`,
  `~/.claude`, `~/.telecoder`, cloud CLI configs and so on) is refused for
  everyone, admins included. Symlinks are followed before anything is
  decided. `/telegraph <path>` is admin-only; `/telegraph` on its own still
  shows the per-chat toggle to everyone.

- **Telegraph is off unless you turn it on** — `TELEGRAPH_ENABLED` defaulted
  to `true`, so every reply over 2500 characters, every `/handoff` and every
  verbose action log became a public telegra.ph page without anyone choosing
  that. It now defaults to `false`, in the code and in `.env.example`; set it
  to `true` to get Instant View links back. Off, long replies arrive in full
  as chunked messages, as they already did underneath the link, and `/handoff`
  sends just the file. Turning it off globally now also stops chats that had
  switched it on with `/telegraph`, and `/handoff` follows the chat's setting.

- **ID lists are checked at startup, and strangers are told their ID** —
  `ALLOWED_USER_IDS=@alice` used to parse to `NaN` and start a bot nobody
  could use ("Allowed users: NaN"), and the `.env.example` placeholder
  `123456789` was taken as a real admin. A non-numeric entry in
  `ALLOWED_USER_IDS`, `ADMIN_USER_IDS`, `APPROVER_USER_IDS` or
  `ALLOWED_GROUP_IDS`, or the placeholder in a user list, now stops startup
  with a message saying what belongs there. Someone not on the list who
  messages the bot privately is told their numeric ID to pass on, and it is
  logged; a group that isn't allow-listed gets no reply at all, where it used
  to get "not authorized" for every message when privacy mode was off.

- **The bot token stays out of `ps` and out of error messages** — photos,
  documents and voice notes were fetched with `curl`, whose command line
  carried `https://api.telegram.org/file/bot<token>/…` for any local user to
  read, and a failed download sent that command line, token and all, back to
  the chat. Downloads now use Node's own `fetch`, with the same timeouts and
  retries. `sanitizeError` also redacts Telegram bot tokens, API keys, bearer
  headers and credentials in URLs from anything it is given.

### First run

- **A missing or wrong setting is explained, not dumped** — with no `.env`, a
  first start printed Zod's raw JSON (`invalid_type`, "expected string,
  received undefined") instead of saying a token was needed. Startup now
  prints one plain report: which `.env` was read, or that none was found;
  each missing or invalid setting with where to get it (`@BotFather` for the
  token, `@userinfobot` for your ID); and `telecoder init` or copying
  `.env.example` when there is no file. The ID-list and admin checks report
  the same way. It exits 1, with no stack trace.

- **A bad bot token is caught before anything starts** — a placeholder or
  revoked token ended in `Fatal error: GrammyError: Call to 'getMe' failed!
  (401)` and a stack trace, after the IPC server had started. A token that
  isn't shaped like one now fails the config check, and a well-formed one is
  checked with `getMe` before any other service starts: a rejected token says
  to get a fresh one from @BotFather, and a network failure says
  api.telegram.org couldn't be reached and points at `TELEGRAM_PROXY_URL`.
  The token is never printed. Under the multi-bot launcher, a bot that stops
  on its configuration says so under its own name and isn't respawned into
  the same error; fixing its `instances.json` entry starts it again.

- **"Claude Code isn't logged in" says how to log in** — on a machine where
  nobody had signed in, every message came back as `❌ Error: Claude error:
  Claude Code returned an error result: Not logged in · Please run /login`,
  and in PTY mode the CLI's first-run theme and login screens were relayed to
  the chat as dialogs that led nowhere. Both transports now reply that Claude
  Code on the bot's machine isn't logged in, and to run `claude` and /login
  there (or `claude setup-token` for a long-lived token); an invalid API key
  or a 401 from the API gets the same reply. Startup also warns when there is
  no `~/.claude/.credentials.json` and no `ANTHROPIC_API_KEY` or
  `CLAUDE_CODE_OAUTH_TOKEN`, without refusing to start (macOS keeps the login
  in the keychain, where the check can't see it).

- **`doctor` sees a login kept in the `.env`** — a `CLAUDE_CODE_OAUTH_TOKEN`
  or `ANTHROPIC_API_KEY` set in the `.env` works for the bot, but `doctor`
  ran `claude auth status` without it and reported "not logged in". It now
  hands claude the login variables from the `.env` (and nothing else from
  it), its hint mentions `claude setup-token`, and its install hint is the
  native installer: `npm install -g @anthropic-ai/claude-code` fails with
  EACCES for a normal user on a distro's Node.

- **A fresh install keeps the name you gave the bot** — the startup name sync
  renamed every bot to "TeleCoder", BOT_NAME's default, so the name picked in
  BotFather was gone on the first start. It only renames now when BOT_NAME
  is set, or when dynamic names are on (they're built from it).

- **Node.js 22 or newer is required** — Node 20 reached end of life in April
  2026. `engines.node` is now `>=22`, CI runs on Node 22 and 24, and the bot
  and the launcher check the version before loading anything else, saying
  which version they found and what to install instead of failing somewhere
  further in.

### Multiple bots

- **`instances.json` is read while the launcher runs** — adding a bot used to
  mean restarting the launcher, and with it every bot it ran. It now watches
  the file: a bot you add starts, one you take out stops, and one whose token,
  name or settings change restarts on its own and picks its sessions back up.
  The others carry on. Bots are matched by bot id, so a replaced token is the
  same bot restarting rather than one leaving and another arriving, and when a
  bot is taken out of the middle of a `tokens` list, the next one takes over
  its name once it has stopped. A file that doesn't parse, lists no bots, or
  gives two bots one name is ignored until it's fixed.

- **`/newbot` creates a bot for a project** — a bot per project meant a
  BotFather chat each time: pick a name, copy the token, paste it into
  `instances.json`. Now `/newbot sjs` offers a button that opens Telegram's own
  create-a-bot screen with the name and username filled in, and once you
  confirm, the bot that sent it fetches the new token, restricts the new bot to
  you, and adds it to `instances.json`, which the launcher picks up. It needs
  Bot Management Mode on in BotFather's Mini App for the bot you send it to,
  and Threaded Mode, which Telegram offers no API for, is still switched on
  there by hand. Only a bot an admin created is adopted: anyone can create one
  managed by ours through a link. Asking Claude for a bot works too: its
  `telecoder_create_bot` tool sends the same button. The new bot sends the
  steps for turning threads on with the first message you send it, then
  checks once a minute and says so when they're on, taking the setting in
  without a restart.
- **A bot can have a home project** — `HOME_PROJECT`, which `/newbot` sets. A
  conversation with nothing to restore starts there instead of asking for
  `/project`, and the project is left out of the thread names and the bot's
  display name while you're in it, since the bot's own name already says it.
  That leaves the thread names their full width for what they're about. A
  thread that moves to another project gets that one in front again.

### Threads

- **Each thread keeps its own model, effort, backend, transport and
  permission mode** — in a bot with threads, a `/model` in one thread used to
  switch every thread in the chat, because these were stored per chat. Now
  they're stored per thread. A thread that never picked one follows the chat's
  setting, so a new thread starts out the way the chat was before threads, and
  resetting one in a thread goes back to the default, not the chat's choice.
  Verbosity and the status line toggles stay per chat. Chats without threads
  are unchanged, and "apply to all bots" still applies to the other bots'
  chats as a whole.

- **Threads are named after what they're about** — a message sent from a
  bot's "All" view starts a thread Telegram calls "New chat", and every one of
  them looked the same in the list. The bot now renames a private chat's
  thread to its session topic, and follows the topic as the conversation
  moves on, at most once a minute so the thread isn't filled with rename
  notices. A name you gave the thread yourself, when creating it or by
  renaming it later, is never replaced. Group forum topics keep their names.
  The name is the topic's first half, the broad area, which holds still
  while the second half follows each message. The project's folder name goes
  in front, `telecoder · Thread naming`, since one bot's threads can each be
  in a different project; it's left out when the topic already names it, and
  after a project switch it's the whole name until the new topic comes in.
  Haiku is told the project, so the topic's area names a part of it rather
  than repeating it, and a topic Claude or `/topic` sets while Haiku is still
  summarizing the message is no longer overwritten by Haiku's late answer.

- **A fork opens a thread of its own** — on a bot with threads, the 🍴 Fork
  button and `/fork` go straight to a new thread, with no picker and no
  confirmation: someone who turned threads on wants them, and a thread you
  didn't want is deleted as easily as a confirmation is cancelled. It opens a
  thread named after the topic with 🍴 in front, loads the conversation up to
  that point into it with the settings the thread you forked from chose, and
  replies with a link to it. The thread you forked from carries on unchanged,
  so both stay open side by side instead of one going to `/resume`. Bots
  without threads keep the picker.

### Renamed

- **The last Claudegram names** — the agent's tools are now `telecoder_*`
  (`telecoder_ask_user`, `telecoder_send_file` and so on) on a server called
  `telecoder-tools`. The state directory is `~/.telecoder`: the launcher moves
  `~/.claudegram` across on its first start, before any bot runs, and leaves a
  link at the old path for anything still holding it. Files sent in the chat
  and `/handoff` notes go to `.telecoder/` in the project, which gets its own
  `.gitignore`, so they stay out of git even in a project that only ignores
  `.claudegram/`. Existing `.claudegram/` folders in projects are left alone.

### Removed

- **`/medium`, `/reddit`, `/vreddit` and `/extract`, and the agent tools behind
  them** — these content fetchers came from Claudegram: Medium articles through
  the Freedium mirror, which exists to get around Medium's paywall, Reddit threads
  through a bot account's OAuth app, Reddit videos, and YouTube, Instagram and
  TikTok downloads through `yt-dlp`. None of them has to do with driving Claude
  Code, which can read a link itself. The `claudegram_fetch_reddit`,
  `claudegram_fetch_medium` and `claudegram_extract_media` tools went with them,
  so a bare YouTube, TikTok, Instagram or Reddit video link is now an ordinary
  message to Claude instead of opening a download menu. Their settings
  (`REDDIT_*`, `REDDITFETCH_*`, `VREDDIT_ENABLED`, `MEDIUM_*`, `FREEDIUM_*`,
  `EXTRACT_*`, `YTDLP_*` and `ALLOW_PRIVATE_NETWORK_URLS`) are ignored if they're
  still in your `.env`, and `yt-dlp` and `ffprobe` are no longer needed.

### Agent

- **`/steer` and `⚡ Interrupt & send`** — a correction no longer has to
  wait for the turn it corrects. `/steer <text>` stops the running turn and
  sends the text in its place; Claude keeps the stopped prompt and what it did
  so far, so the text can refer to it. The same button sits on a `⏳ Queued`
  notice, for a message already waiting
  ([7cb7197](https://github.com/telecoderbot/telecoder/commit/7cb7197)).
- **The status line turns amber, then red, as the context grows** — the
  `📊 34%` stat looked the same at 15% as at 80%, and with the 1M window even
  80% is far past the point where turns get slower, costlier and less sharp.
  The chart now becomes `🟡` from 150k tokens or 60% of the window, and `🔴`
  from 300k or 80%, whichever comes first, a cue to `/clear`, fork or
  `/compact`. The usage footer and `/context` bars follow the same rule.

- **Fable gets a 💎 while it's on** — the model showed as one more `🤖` stat
  in the status line, easy to read past, and not at all with the status line
  off, so a Fable picked for one hard task went on spending the plan's limits
  on the easy ones after it. The live status now ends its first line with
  `· 💎 fable` every turn, the status line shows `💎 FABLE-5-1` in place of
  the robot, and picking it in `/model` says what the badge means. Under CCR
  the alias says nothing about the backend, so it's left unbadged.

- **The activity card says at its bottom whether anything is still running** —
  the running tasks were listed at the top of the card and the events grew
  below them, so on a long card only the events were on screen, and a card
  whose tasks had all finished looked the same as a busy one. It now ends on
  `⏳ 2 tasks running` or `✅ All done`. A card left behind when a turn starts
  says its tasks run on below it, since their end lands on the next card.

- **The reply shows while it is being written** — a reply used to reach the
  chat only once the turn had ended. It now appears in the status bubble as
  Claude writes it and is edited every second or two (every few seconds in a
  group, and less often after Telegram asks the bot to slow down), with the
  status line, or `✍️ Writing…` without the terminal UI, underneath as the sign
  that it isn't final yet. A reply that outgrows one message carries on in a
  silent message below. At the end the final text takes its place; a cancelled
  turn keeps what was written, with the banner under it. The SDK streams it as
  it is typed. PTY mode takes finished blocks from the session log and the one
  being written from the screen, a line at a time, and leaves out tool rows,
  the spinner and Claude Code's own notices. `CLAUDE_SDK_INCLUDE_PARTIAL` is
  gone: streaming needs it on.

- **Formatting that can't break a message** — every message used to go out as
  MarkdownV2, which needs escaping, so an underscore in a path or a backtick in
  a command could get a reply refused and resent unformatted, and a long reply
  cut in the middle of bold text or a link broke both halves. Messages now go
  out as plain text with the formatting alongside as entities, from replies to
  menus, edits, `/status`, `/project`, `/recap` and the background-task and
  monitor messages. Nothing needs escaping, and a long reply can be split
  anywhere: bold, links and code blocks carry on in the next part. A link
  Telegram won't take, such as `http://localhost:3000`, is written out as text
  instead of failing the whole message. Code blocks now show their language.

- **The task list is back** — Claude Code stopped using `TodoWrite` and keeps
  its list with `TaskCreate`, `TaskUpdate`, `TaskList` and `TaskGet` instead, so
  the live checklist never appeared on a current CLI. The card now reads the
  list from where Claude Code keeps it (`~/.claude/tasks/<session id>/`), in
  both transports, and draws it the way the terminal does: a `3 tasks (1 done,
  1 in progress, 1 open)` header, `✔` struck through for done, `◼` in bold for
  the one in progress, `◻` for the rest, and `› blocked by #2` while a blocker
  is open. It is posted on a turn's first change and edited in place after
  that. A restored session (`/resume`, `/continue`, a restart, going back to a
  branch in `/tree`) shows its whole list again. `TodoWrite` support is gone.

- **Secrets that stay out of the chat** — a task that needed a key or a token
  used to end in instructions to open a terminal on the machine over SSH and
  type it there, since anything sent in the chat, or run there with `!`, lands
  in the session log, in the model's context and in the Telegram history. The
  new `claudegram_request_secret` tool has Claude name the secret and the
  command that consumes it, and shows you both. You send the secret as an
  ordinary message: the bot takes it out of the stream before anything can
  queue or forward it, deletes it, and runs the command with it in `$SECRET`
  and on stdin. Claude gets the exit code and the output with the secret
  blanked out. For a long-lived Claude token the bot runs `claude setup-token`
  itself: it sends you the sign-in link, you approve on your phone and send
  back the code the page shows, and the token goes from the CLI straight into
  the command without passing through Telegram. It works in private chats with
  an admin, one request at a time, and `/cancel` or the Cancel button
  withdraws it.

### Sessions

- **Every reply ends with the status line** — it only came after a message you
  typed. A reply to a voice note, a photo or a file, to `/plan`, `/explore` or
  `/loop` with the task on the same line, and the one Claude writes on its own
  when a background agent or task reports back, all left you on the tail of the
  answer with nothing to say where things stood. That last one is often the
  answer you were waiting for, and it tends to arrive while you're in another
  chat, with no prompt of yours above it. Each now closes the way a typed turn
  does: your last prompts, the project, the model and the context, which under
  a background reply is the figure that reply left and not the one from the
  turn before. They get the compaction and new-session notices a typed turn
  gets as well, and a `/loop` shows the model and the context, which the line
  under one never had. A scheduled fire closes with a short line, the stats
  and the context bar alone: a schedule can fire every minute, and each fire
  counts as a prompt, so the list would soon show nothing else. A background
  turn that says nothing still posts nothing.

- **The action log follows you past a question** — when Claude asked you
  something mid-turn and you answered, the turn carried on in the action log
  posted before the question, so its next actions landed above the question
  and your answer, where you'd scrolled past them, and the bottom of the chat
  looked like nothing was happening. Answering (or the question timing out,
  or a secret request settling) now collapses that log and the next action
  opens a new one under your answer, with the status line and the prompt.

- **The status line names the project** — a bot moves between projects and its
  display name only says where it is now, so scrolling back left you guessing
  which project an older answer belonged to. `📁 telecoder` now leads the stats
  under each answer. After a switch it already names the new project, where your
  next message goes.

- **A turn ends in one message** — with the status line on under `/verbosity
  verbose`, a turn closed with two messages that both gave the context and the
  cost, and each one notified you. The context bar now sits at the bottom of the
  status line, whose own 📊 and 💰 make way for it. With the status line off, the
  bar still comes on its own.

- **`/recap` ends like a turn** — after a long reply, `/recap` left you on the
  tail of an answer with the prompt it answers scrolled away, and it said
  nothing about the context, which is what has changed when you've just gone
  back to a fork or an earlier point. It now closes with the same status message
  as a normal turn: your last prompts, then the figure for the point the chat is
  at. In PTY mode that figure comes from the session log when no turn has cached
  one, so `/status` now shows its context line straight after
  a jump or a restart too, and `/context` answers from the log at those moments
  instead of starting a separate `claude` to ask.

- **A restart carries on instead of asking** — a chat quiet for between an hour
  and a week came back from a restart with "Continue where you left off, or
  start fresh?", and a `/rebuildbot all` left that choice waiting in every bot
  you hadn't used in the last hour. Every chat used in the past week now
  carries straight on in its conversation, as it would have with no restart at
  all; `/clear` is there when you'd rather start fresh. A project you'd picked
  but not talked in yet comes back with your next message too, where an hour
  on it used to answer "No project set". A "Start fresh" still standing on an
  old prompt now runs `/clear`.

- **A fork stands out where it starts** — loading a fork left one plain line,
  "✅ Fork loaded from …" or "✅ Branched into a new conversation", between two
  conversations that otherwise read as one thread when you scroll back. A
  branch taken in the same chat was the worst of it: the messages just above
  carry on past the point the branch starts from. The confirmation is now a
  banner — 🍴 Forked from … or 🌱 New branch, between heavy rules — that says
  outright a new conversation starts there and says the conversation above is
  in `/resume`. It shows the exchange the fork picks up after: your prompt on
  one line, and the reply whole in a collapsed quote that opens on a tap — so
  a fork to another bot doesn't leave that reply behind in the other chat, and
  the last reply above your next message is one the fork actually has. No
  summary: that would be a model call, and a retelling of the one thing you
  need verbatim. A reply too long to fit is cut at a word, pointing to
  `/recap` for the rest. The "✅ Forked to …" message in the sending chat now
  says that conversation carries on unchanged.

- **A fork can be forked again from either chat** — both messages confirming a
  fork now carry a 🍴 Fork button of their own: "✅ Fork loaded" or
  "✅ Branched" where the branch continues (after Accept, `/accept` or 🌱 New
  branch here), and "✅ Forked to …" in the chat it was sent from. Forking the
  same point a second time — to a third bot, or into another branch — used to
  mean scrolling back through the source bot's history to the message the fork
  was first taken from. Each button forks that same point, whatever either
  conversation has done since, so it hands over exactly what that message's
  own button would.

- **A fork offer previews the reply it was taken from** — the "Fork received"
  message quoted the source chat's latest reply as the last assistant message,
  so a fork taken from any earlier point arrived introduced by text it doesn't
  contain. The preview is now read out of the cut transcript itself.

- **`/resume` says which session each button is** — a session is named
  `project · topic`, which is routinely wider than the single line Telegram
  renders a button on, and the client ellipsises the rest away with no way to
  expand it. Two conversations in the same project therefore arrived as the
  same half-line and you picked between them blind. The picker now writes every
  session out in the message body keyed A/B/C — name and age — and the same
  letter keys its button, the rule `claudegram_ask_user` has followed since
  options moved into the body. Short names still ride on their own buttons
  (`A · telecoder`); the moment one is too wide the whole keyboard drops to
  bare letters, packed four to a row. Both features build that keyboard through
  one function now, so a question and a session list clip at the same place
  instead of each keeping its own threshold.

- **The other two pickers that hid text on a button** — the same rule now
  covers the "back to previous" button under `/clear` and `/project`, and the
  `/fork` target list. The back button named its session inside its own label
  and trimmed it at 45 characters, well past what a button renders, so the
  moment a session had a topic you were offered "back to" something you could
  not read. It keeps the name on the button while it fits — `↩️ Back to
  telecoder (2h ago)`, the common case, adding nothing to the chat — and past
  that width puts the name in the message and a fixed label on the button. The
  fork picker listed sibling bots by name only on their buttons, so two bots
  sharing a prefix arrived as the same clipped line; targets are now written
  out A/B/C in the picker message. "New branch here" moved the bot's own name
  off its label, which was single-handedly costing that keyboard its labels.
  Six commands offered the back button with four lines of identical
  keyboard-spreading each; that is one call now.

- **`/prompts` reaches further back** — it lists the last 15 prompts by
  default instead of 5, and `/prompts N` goes up to 25 instead of 20. Most
  prompts are a short line, so five used a fraction of the room one message
  has. Across 40 recent sessions, 15 always fit in one message, at
  about two phone screens. 25 fit in all but 5 of them, and in those the
  oldest are dropped to fit, as before, and the header says how many.

- **The status line shows your last five prompts** — with "Show last prompt"
  on in `/statusline`, the line after each answer showed only the prompt that
  turn answered, and a turn often starts from an "ok" or a "yeah" that says
  nothing on its own. It now lists the last five, oldest first. They are read
  from the session log, so they reach back past a restart. A `/compact` and
  the notes Claude Code writes in your place, like "[Request interrupted by
  user]", don't take one of the five; a paste shows its text and an upload its
  caption, the way `/tree` labels a branch.

- **The live action log says what the turn is for** — in verbose mode the
  action log grows below your prompt until it pushes it off screen, so
  remembering what a long turn was working on meant scrolling back up to
  find it. The log now ends with that prompt, under the status line, as the
  same italic ▸ line the status line uses. A paste shows its text and an
  upload its caption; a skill run with a slash command shows as typed. It
  goes when the turn ends, with the answer posted below the log by then.

- **A prompt shows whole, and a long one its start and its end** — the
  status line and the bottom of the live action log cut every prompt at 100
  characters. Across 100 recent sessions that caught a third of the prompts
  written as one paragraph, and a cut that keeps only the start drops what a
  long prompt usually ends on: the question. A prompt now shows whole up to
  300 characters, enough for 93% of those; past that it shows its start and
  its end with … between, cut between words. Five prompts under an answer
  take a median of 15 rows on a phone instead of 11. `/prompts` and
  `/recap` cut the same way, at the 300 and 500 characters they already
  allowed.

- **`/tree` shows each point's prompt, not its first few words** — a line of
  the tree had room for about 23 characters of the prompt a point starts
  from, so on the forked conversations on disk 38 of 44 points showed cut,
  most of them to a few words. The prompt now wraps onto lines of its own
  inside the drawing, with the branches carried on down beside it, and shows
  whole up to 300 characters; past that, its start and its end, the way
  `/prompts` shows one. Those trees take a median of 17 lines now, at most
  47, where they took a line per point. A tree too big for one message gives
  every prompt the same shorter cut, so the longest give way first. Opening a
  point shows the prompt it ends on the same way, up to 300 characters
  instead of 160, and the list of forked conversations its prompts up to 300
  instead of 80.

- **A fork's banner shows your prompt the way `/tree` does** — the banner
  where a fork or a branch starts showed the prompt it picks up after cut at
  120 characters, keeping only its start, and as the session log has it: a
  paste in its `<pasted_content>` tags, an upload as the note it reached
  Claude in, a reply under the quote it answers. It now shows whole up to
  300 characters, past that by its start and its end, a paste by its text,
  an upload by its caption and a reply by the words written under the quote,
  the same as the point's view in `/tree`. With the longest reply a banner
  holds, it still fits in one message.

- **`/prompts` goes back to any prompt** — the list was something to read and
  nothing more: going back to an earlier point meant scrolling up past every
  reply since to that one's 🍴 Fork button. Each prompt is now keyed A/B/C
  the way `/tree` keys its points, with a button per letter. A letter opens
  the prompt — its reply in a collapsed quote — with 🌱 New branch from
  here, which carries on just after that reply in a new conversation and
  leaves this one in `/resume`: the same banner and the same branch the
  reply's own 🍴 makes. Anything sent after that reply stays out of the
  branch, a `/compact` included. A prompt where a branch already splits off
  is marked 🌿, and 🌳 shows the tree, where that branch can be carried on.
  Prompts read the way `/tree` and the status line show them, a reply under
  a quote by the words written under it. `/prompts` also answers while a
  turn runs, where it used to wait for the turn to finish, and after a
  restart lists where the chat left off, as `/tree` does. Built from the
  transcripts on disk, 180 lists and 494 prompt views fit in a message, the
  longest at 3,325 characters.

- **`/prompts` gives the prompt after a `/compact` its own line** — a
  `/compact` leaves three records in the session log: the command, Claude
  Code's record of it, and what it printed. `/prompts` read them as part of
  the next prompt, so that prompt's line opened with some 200 characters of
  `<command-name>…</local-command-stdout>`, terminal escape codes included,
  and only about 85 of its 300 were yours. Each prompt now gets a line of
  its own. Commands and the notes Claude Code writes in your place, like
  "[Request interrupted by user]", are left out and don't count toward N. A
  prompt interrupted before any reply was folded into the next one; it now
  gets its own line, marked ⏳. A paste shows without the `<pasted_content>`
  tags around it, in `/recap` too.

- **`/recap` and `/handoff` show only what you sent** — the exchange after a
  `/compact` opened with the command's three records, terminal escape codes
  and all, and an interrupted prompt carried "[Request interrupted by user]"
  into the next one. Both are left out now, there and wherever else
  exchanges are read off the log: a fork's banner, a `/tree` point, and the
  conversation carried over when you switch providers. A command that got a
  reply, like a skill run with a slash command, keeps its exchange.
  `/handoff` also writes a paste without the `<pasted_content>` tags around
  it. Across 312 recent sessions, 26 of 1,430 exchanges had such records in
  the prompt; the replies are unchanged.

### Sharing a bot

- **The permission gate runs on the SDK transport and CCR** — it was a hook on
  the PTY CLI only, while the default transport is SDK and CCR always takes it.
  There the curated tool list pre-approves Bash, Write and Edit, so a guest let
  in on a default install ran shell commands with no prompt at all. The SDK
  transport now registers the same check as an in-process PreToolUse hook, in
  every `/mode` and for subagents' tool calls, and a gate that throws denies
  the call. One test table runs through both transports, and `/permissions` no
  longer needs its "this chat's transport has no gate" warning.

- **Auto-approve windows** — `/autoapprove 30m` lets the permission gate approve
  instead of asking, for a stated length of time on one chat. A job made of
  guarded commands cost a tap each, and a guardrail people tap without reading
  has stopped being one. Admins and approvers can open a window; it posts every
  command it waves through rather than going quiet, announces itself when it
  lapses, and lives only in memory so a restart closes it. `mkfs`, `dd of=/dev/`,
  `DROP DATABASE`, `terraform destroy` and credential reads keep their prompt —
  the line is whether a wrong call can be walked back, not whether it is
  dangerous. `/autoapprove off` and `/autoapprove status` do what they say.

- **An approver tier** — `APPROVER_USER_IDS` names guests who may answer someone
  else's permission prompt without owning the bot. Being able to tap "Allow once"
  and being able to run `/restartbot` or `/method` were one flag, which forced a
  choice between one admin being the bottleneck for every prompt and handing
  guests the switch that turns the gate off. An approver stays a guest in every
  other respect — the charter judge still reads their messages, the gate still
  stops their tool calls — and cannot approve their own request, so the prompt
  still means something. `/users` lists them as their own tier, `/deny` names both
  lists so removing one doesn't strand an id the orphan check refuses to start on,
  and the toast tells an approver why their own request is the one they can't
  answer.

- **Admitting people from chat** — `/allow`, `/deny` and `/users`. A stranger who
  posts in the shared group gets an approve card naming them, and someone added
  to the group is asked about the moment they join; one tap makes them a guest,
  with no `.env` edit and no restart. Telegram has no API that resolves a
  `@username`, so the bot matches only handles it has seen go by and `/allow` as
  a reply is the exact form. Ids admitted this way persist in
  `~/.claudegram/user-roster.json`; ids from `ALLOWED_USER_IDS` stay the
  operator's, and `/deny` says so rather than appearing to remove one.
  `hasGuestUsers()` now reads the effective list, so admitting the first guest
  switches on the permission gate, the scope guard and the charter judge.

### Sharing a bot (continued)

- **Contributors and spectators in a group** — a group can now hold people who
  read along without being able to prompt the agent, which is the difference
  between a seat in the room and a shell on the host. `GROUP_MEMBERS_DEFAULT`
  decides what membership alone is worth, `/allow` and `/deny` move individuals,
  and `/members` reads back one group the way `/users` reads back the bot.
  `GROUP_REQUIRE_MENTION` keeps human conversation in the group from becoming
  prompts.

  This landed as a merge of two access models that had been built in parallel,
  and the reconciliation is the substance of it. The roster stayed the door —
  who may use the bot at all — and the group roles became a second gate behind
  it, so admitting someone in a DM makes them a contributor everywhere while a
  grant in a group stays in that group. `/allow` therefore means the nearer
  layer: the room when typed in the room, the bot when typed in a DM.

  Three things were dropped rather than merged. The branch's `OWNER_USER_IDS`
  computed exactly what `isAdmin()` already did, so it went and `owner` became
  `admin` throughout. Its owner-only command list duplicated the `adminOnly`
  wrapper the handlers already carry — but its judgement was better than main's
  coverage, so `/project`, `/newproject`, `/permissions` and `/teleport` are now
  wrapped too. And its username→id cache was a second answer to a question the
  roster already answers, free to drift from the first.

  `GROUP_MEMBERS_DEFAULT` ships as `spectator`, not the `contributor` the branch
  defaulted to. That default was right when Telegram membership was the whole
  gate; layered on top of the roster it would have widened who can prompt the
  agent, so the merged default matches what the roster already enforced.

### Reliability

- **A long paste reaches Claude as one message again** — Telegram splits a
  paste over 4096 characters into several messages. Since messages started
  queueing behind a busy turn, each part waited for the one before it to be
  answered, so Claude saw the paste one part per turn. The batcher that
  joins them was off unless `MESSAGE_BATCH_TIMEOUT_MS` was set. It's now on by
  default (1500ms), and only a message of 2000 characters or more opens a
  batch, so ordinary messages aren't held up waiting for parts that won't come.
  The parts after the first join it whatever they look like, including a short
  last part or one that starts with a slash because the split landed just
  before a path.

- **No more catch-up repeating a reply** — the reply goes out without its
  reasoning summary, but the session log keeps it, and the check that recovers
  prose the relay dropped counted the summary as missing. With summaries on,
  every reply got a "📨 Catch-up — recovered from session log", and one with a
  tool call in it was posted a second time in full. The check now leaves the
  summary out of the log's text as well, and still recovers prose that really
  went missing.
- **The live action log gives its time and its count at both ends** — the log
  is usually taller than a screen, the count of actions sat only at its top
  and the time it was last drawn only at its bottom, and both change all the
  time, so reading either meant scrolling to the other end. From the top the
  log also looked frozen through a long step, since nothing up there moved
  until the next action came in. A running log now opens and closes with the
  same line, `🕐 Updated 2:11 PM · last 9 of 20 actions`, with the count left
  off while every action is showing.
- **The live action log says when it last moved** — Telegram shows when a
  message was sent but not when it was last edited, so a live log that had
  stopped moving looked just like one that was still going, and a long quiet
  step left you wondering whether the bot was still alive. The log now ends
  with the time it was last drawn, under the prompt. With the status line on
  it's redrawn every ten seconds, so a time that keeps up with your clock means
  the bot is alive however long the step takes. That time and the one on each
  action now read in your own timezone; they were the server's.
- **Commands that only read answer during a turn** — every command behind the
  queue waited for the running turn, so `/commands` sat behind a long turn,
  acked as queued, to print a fixed list once Claude was done. `/commands`,
  `/sessions`, `/botstatus`, `/recap`, `/projectcommands` and `/context` now
  answer at once. Commands that change the session or start a turn still wait
  their turn, as a message does.
- **`/later` sets an idea aside before it's sent** — **Ask me after** is only
  on a message already waiting behind a turn. An idea you had while nothing was
  running had nowhere to go, and one sent as a turn was ending could go out
  before you'd tapped the button. `/later <text>` sets it aside straight away,
  with the same question, **Send** and **Drop** afterwards. Sent while Claude is
  idle, it waits until the next turn has run, and `/later` alone lists what's
  set aside in the chat. A question left unanswered while the conversation moves
  on is now asked again below each new reply, without a second notification,
  instead of staying above them all.
- **Decide on a follow-up after you've read the answer** — a message sent during
  a turn went out as soon as that turn ended unless you took it back, so you had
  to decide before you'd seen the answer it depended on. The `⏳ Queued` notice
  now also has **Ask me after**. The message won't go out by itself, and nothing
  behind it waits for it. Once nothing is running or waiting, the bot asks below
  the reply whether you still want to send it, with **Send** and **Drop**, and
  that question notifies you, unlike the notice. It stays until you answer it,
  through `/cancel` and restarts. Send puts the message through as if it had just
  arrived, so a voice note is only transcribed then, and it waits its turn if
  another one has started. An edit made while a message waits, set aside or not,
  is now what goes out; Claude used to get the text as first sent.
- **The subagent panel can't go out as a reply** — when the session log had no
  reply text for a turn, the bot read one off the screen, and with a subagent
  running it could send the panel under the input box instead. A log that holds
  your message but no reply now gives the usual "Done". The screen is only read
  when the log has no record of the message, and it skips the panel, tool calls
  and older replies. Each time the log has no reply text, the bot logs enough to
  show why.
- **Messages get through while a subagent is running** — the panel under the
  input box shows each running subagent with a live timer and token count, and
  the bot took those updates to mean the screen hadn't settled. Every message
  then failed after a minute with "Claude Code's input box never appeared", for
  as long as the subagent ran, though the box was open the whole time. The bot
  now ignores those rows when it checks whether the screen has settled.
- **`/allow` and `/deny` apply to the bot you send them to** — all the bots kept
  their guests in one file. A guest let into one bot reached the others at their
  next restart, along with the guardrails a first guest switches on, whatever
  those bots' `.env` said about who could use them. A `/deny` could also come
  undone: the other bots kept allowing the guest until they restarted, and the
  next save from any of them wrote the guest back for everyone. Each bot now has
  its own roster. On its first start it copies the shared one, so nobody loses
  access, which means a guest admitted before this stays on every bot until you
  `/deny` them on each.

- **Favorites stay in step across your bots** — each bot read the shared list at
  startup and saved from that copy, so a favorite added on one bot didn't show on
  the others until they restarted, and could vanish, or a removed one come back,
  when another bot saved. Each bot now reads the list whenever it needs it.

- **A setting stays with the bot you set it on** — `/tts`, `/terminalui`,
  `/telegraph`, `/suggestions` and `/botname` kept their settings in files all
  the bots shared, and each bot rewrote a file from the copy it loaded at
  startup. A change on one bot could be undone by a save on another, and one
  that survived reached the other bots at their next restart. Each bot now has
  its own files, so changing a setting everywhere means setting it on each bot.
  On its first start a bot copies what the shared files hold, so nothing resets.

- **One bot can't undo what another remembers about its name** — the bots shared
  a file of the display name each last sent, and each rewrote it from the copy it
  loaded at startup, putting back the others' old entries. After a restart, a bot
  could take a real rename for no change and keep showing the old project, with
  no notice, until the next switch. The file of Telegram's rate-limit blocks had
  the same flaw, so a bot could forget a block and call again. Each bot now keeps
  its own files. The old shared ones are no longer read, which costs at most one
  extra call per bot the first time it renames.

- **`/version` says whether you're on the latest** — the version a restart names
  tells you what came back, but not whether anything newer has landed since. A
  fix you'd committed and never built looked just like one that was live.
  `/version` names the running build, compares it with the code in the checkout
  and the branch it tracks, and says what catches it up: `/restartbot` for a build
  that's done but not loaded, `/rebuildbot` for code changed since, `git pull` for
  commits that aren't here yet. It compares the contents of what a build compiles
  rather than commits, so a docs commit, committing what was already built, or a
  history rewrite doesn't count as falling behind. A check that couldn't run says
  so instead of passing, and it answers during a running turn.

- **A message you sent too soon can be taken back** — a message sent while the
  bot was busy got no answer at all, so a bot that was only still working looked
  idle, and you found out when the reply to the last message landed. Deleting it
  didn't help, because Telegram doesn't tell a bot about a delete: Claude got it
  anyway. A message that has to wait now says so within half a second, as
  `⏳ Queued behind the running turn`, with a **Take back** button that drops it
  before it reaches Claude and leaves the turn running. Text, voice notes, photos
  and files are all covered, and a bot command gets the same notice while it
  waits. That includes the turn you can't see, one Claude started itself on a
  background task's result: your message waits for it without a "thinking" bubble
  going up, and that turn's reply still arrives whole. `/cancel` and `/stop` now
  clear the queue. They used to stop the running turn and thereby start the
  message waiting behind it, and now they also reach a turn Claude started
  itself. `CANCEL_ON_NEW_MESSAGE`, which never took effect behind a normal turn,
  now does what `.env.example` says.

- **A cancelled message stays cancelled** — a message you stopped with `/cancel`
  before Claude had written anything came back. Claude Code put it back in its
  input box, and it went out stuck to the front of your next message as one
  prompt, while a `/cost` or `/tasks` would have submitted it by itself. The box
  is now emptied before anything else is typed into it, and a `/cancel` that lands
  while a message is still being typed in stops it from being submitted at all.

- **A restart says which version came back** — `/rebuildbot` reported a build
  and a restart but never what the bot came back on, so there was no telling
  from the chat whether a fix had gone live. The message a restart ends with now
  names it, as "Version: 63dcf45 feat: end /recap the way a turn ends (built 2m
  ago)", with "plus uncommitted changes" when `src/` had some at build time, and
  `/botstatus` says the same whenever you ask. It comes from a stamp
  `npm run build` leaves in `dist/` rather than from what's checked out, so a
  commit you haven't built yet isn't claimed as running. With
  `AUTO_RESTORE_SESSION` off a restart posts nothing afterwards, so `/botstatus`
  is the place to look there.

- **The bypass warning stays accepted** — since Claude Code 2.1.314, every new
  session (after `/clear`, `/model`, a project switch or a restart) opened with
  "WARNING: Claude Code running in Bypass Permissions mode", even though you had
  accepted it, and "Yes, I accept" didn't last past that session. The bot's
  launch leaves your user settings out, which is where that answer is kept, and
  that version stopped reading it there. The bot now passes the answer along
  when your settings already have it. An account that hasn't accepted still
  gets asked, once.

- **`/rebuildbot` can wait for each bot to finish** — rebuilding while bots
  were busy on other projects meant waiting for a moment when none of them
  was, or cutting a turn off halfway. The `/rebuildbot` menu now has "All
  instances, each once it is idle" (`/rebuildbot idle` for short): it builds
  once, then restarts each bot the moment it has nothing left to finish — no
  turn running or queued, no message still being handled, no background task
  still going, and no reply still on its way — instead of waiting for the
  busiest. One message in the chat you asked from keeps the tally, saying what
  each bot still waiting is busy with, with buttons to restart the rest now or
  call it off. The launcher has to be running this build before it can take
  the request; until then the message says so and nothing restarts.

- **Claude's answer after a background task arrives whole** — when a
  background task finished between your messages, what Claude wrote about it
  went onto the background activity card, under a "📡 Monitor" line, cut at
  1,200 characters, and the rest was only in `/recap`. That answer is often
  what the background work was for, and in two weeks of session logs 50 of
  the 119 Claude wrote ran past the cut. It now comes as a reply of its own
  once Claude finishes, sent the way any reply is: whole, split over messages
  only where Telegram needs it, and with a phone notification. The card keeps
  the tasks — what's running, what finished. A monitor firing still lands on
  the card at once, and what Claude says about it follows as a reply. If a
  question or a file comes in the middle, what Claude wrote before it goes
  out first, above it.

- **A restart stops its Claude Code sessions before the new bot takes over**
  — a restarted bot left every Claude Code session it had open to carry on
  until that session noticed. On 10-27 one wrote another reply into its
  conversation's log a second after the new bot had already resumed that
  conversation in a session of its own, so two processes had one log open.
  Shutting down now hangs each session up and waits for it to exit, which
  takes under a second when it's idle, and kills one still running after
  four seconds. A reply the restart cuts short isn't reported as an error on
  the way out, and a message that arrives mid-shutdown is told to come again.

- **A question asked after a background task reports back reaches you** —
  when a background task finished between your messages, Claude Code started
  a turn of its own to deal with it, and TeleCoder had no turn on record to
  run its tools in. A question it asked with buttons failed within a second
  with "MCP error -32602: Invalid tools/call result" and a schema dump, and
  never reached the chat; sending a file, a poll or a schedule failed the
  same way. The two weeks of logs on hand hold seven such calls across two
  bots. Those tools now reach the chat the session belongs to. A question or
  a file posted there seals the background card above it first, so what
  Claude writes after your answer lands below it. A tool with no chat to
  reach now says so in words.

- **A question keeps its turn while it waits** — Claude Code 2.1.311 moves
  an MCP call that is still running after two minutes to the background, and
  the turn carries on without it. A question you took longer than that to
  answer ended its turn, and your answer came back later as a background
  task instead of in the reply. TeleCoder's Claude Code sessions now let a
  call run until it would time out, which is past the question's own ten
  minutes.

- **The context reading after a `/compact` shows what it left** — under
  "🗜️ Context compacted — 536.4k → 13.7k tokens" the usage footer still read
  54%, the context from before, and only the next reply brought it down. A
  compaction writes no usage of its own, so the newest figure in the session
  log was the one for the conversation it had just replaced. The reading now
  drops to what the compaction left, 1% there, in the footer, the status line
  and `/context` alike. That figure counts the conversation only, so the next
  reply, which adds the system prompt and tools back, reads a few percent
  higher.

- **`/status` reads the context the footer does** — its 📐 Context line added
  up the reply and the input sent fresh, and left out what came from the
  prompt cache, which once a conversation is under way is nearly all of it:
  0% (322/1.0M) where the footer read 54%. It now counts cache reads too, the
  same sum as the footer.

- **Claude Code stays on the screen layout TeleCoder can read** — Claude Code
  2.1.310 can start in its new fullscreen layout without being asked: a trial,
  a fresh install or a remote feature switch turns it on. Everything TeleCoder
  reads off the screen — the input box, the spinner, the dialogs — is built for
  the classic layout, and in a test run that came up fullscreen, `/mcp`'s tool
  list offered "Enter — select" on a list whose cursor it couldn't see.
  TeleCoder's Claude Code now always starts in the classic layout.

- **Closing a menu no longer sends your last answer again** — `/mcp` and the
  other Claude Code menus write no reply of their own. When one closed,
  TeleCoder went looking for the latest reply in the session log, found the one
  before the command, and posted it again as the menu's answer. The chat now
  gets what the command printed — "Reconnected to sjs-dev.", "MCP dialog
  dismissed" — or ✅ Done when it printed nothing.

- **Claude Code's menus can be walked from the chat** — picking a server in
  `/mcp` opens that server's own screen, but TeleCoder expected every tap to
  close the dialog it answered. The tap went in, the menu stayed open on the
  server's screen, and the turn ended calling the dialog "still open": the menu
  could be opened from the chat but never used. Each screen a tap leads to now
  comes to the chat in turn — a server's actions, its tool list, the list Esc
  steps back to — until Claude Code is back at its input box. A list too long
  for the screen, like a server's 111 tools, offers every row it shows instead
  of its first seven, with buttons to scroll it, and the `↓ 92 more` under it
  and the group headings between `/mcp`'s servers are no longer offered as
  rows.

- **A message that starts with a long link gets through** — Claude Code wraps
  its input box at word boundaries. In a message like "I'm about to submit
  https://…long link…", the link moved down a row, which split the opening
  words TeleCoder looks for to confirm a message landed. Every attempt was
  reported as "didn't take your message", however often you resent it. Worse,
  clearing the box between attempts removed only the bottom row. Copies of the
  opening words piled up three per attempt, and they were sent along with your
  next message. TeleCoder now finds the opening words across a row break, and
  clears every row it filled.

- **A command moved to the background is counted while it runs** — Claude
  Code doesn't kill a Bash command that runs into its 10-minute limit: it
  moves it to the background and carries on. TeleCoder only counted commands
  started in the background, so one moved there was missing from the
  "🔄 N tasks running in background" footer, `/tasks` and the background card
  for as long as it ran. It now counts from the moment it moves, and its
  running time starts from when the command did.

- **A crashed Claude Code no longer leaves its background tasks counted as
  running** — when Claude Code exits on its own, killed for running out of
  memory say, the tasks it ran in the background end with it. TeleCoder only
  cleared them when it shut Claude Code down itself, so after a crash they
  stayed in the count indefinitely. They're now cleared however Claude Code
  exits.

- **A background task that finished mid-turn no longer counts as running** —
  if a background task finished while Claude was in the middle of a turn, the
  "🔄 N tasks running in background" footer, `/tasks` and the background card
  went on counting it as running until the session ended. TeleCoder 4 showed
  two tasks running with nothing running at all. Claude Code folds a
  completion like that into the turn in progress instead of logging it as a
  message of its own, and TeleCoder only looked for the message. It now reads
  the folded-in completion too.

- **A running turn no longer keeps "typing…" up** — every turn renewed
  Telegram's "typing…" indicator every four seconds until it ended, and
  Telegram Desktop draws that animation on the CPU for as long as it shows, so
  a long turn kept the client busy the whole time. A turn with the live status
  line (`/terminalui`, on by default) no longer sends it: the status line
  already shows the turn is alive. With the terminal UI off, "typing…" stays,
  since nothing else would. In verbose mode the status line now sits at the
  bottom of the action log, because the log is posted below the status bubble
  and is usually tall enough to push it off screen. That left "typing…" as the
  only live sign you could see. The bubble points down at the log, and the
  log's header starts with ⏳ while the turn runs, so the chat list shows it's
  still going. The waiting-for-your-answer line now points down at the
  question too; it said "above", but the question is posted below it.

- **The live action log catches up** — the log was edited at most every ten
  seconds, and an action that arrived sooner was left off until another one
  came in. After a burst of quick reads followed by a long build, the log
  stayed a couple of actions behind for the whole build. It now draws the
  waiting actions once the ten seconds are up, and after a Telegram rate limit
  it draws again instead of dropping the change. Commands and output go out
  as entities rather than MarkdownV2, so they show verbatim and nothing in
  them can break an edit.

- **A running command reads as code in the status bubble** — while a Bash
  command ran, the status bubble showed it as plain text under the timer, so
  a long one-liner, such as a loop polling `gh pr checks`, sat there as a raw
  run of pipes, quotes and `$(...)` for as long as it ran. The command is now
  in a `bash` code block, the way the permission prompt shows one, and the
  block's copy button hands back just the command. It goes out as Telegram
  entities rather than MarkdownV2, so nothing in the command can break the
  update.

- **A message of several lines is acted on, not held for a confirmation
  tap** — Claude Code now wraps a long paste in `<pasted_content>` tags, and
  its system prompt has the model act on instructions inside one only where
  your own words outside the tags ask it to. TeleCoder delivers every message
  as a paste, so anything over two lines or 800 characters arrived as one
  tagged block with nothing outside it: the model took your request for text
  copied from somewhere else and asked for a button tap before doing what it
  said. The system prompt a PTY session starts with now says what the tags
  mean here — how the message was delivered, not where it came from. Text you
  quote or forward, and pages TeleCoder fetches for you, are still read as
  someone else's. SDK mode never pasted, so it was never affected.

- **Claude Code's dialogs arrive laid out for a phone** — a dialog relayed to
  the chat, most often a permission prompt (Claude Code raises some even in
  auto mode, such as a heredoc whose braces and quotes trip its "expansion
  obfuscation" check), came through as its raw terminal render. It was
  hard-wrapped at 120 columns and then rewrapped by the phone, the command sat
  in a `│` gutter, an edit's diff sat between two screen-wide rows of dashes,
  and the rows repeated the buttons behind a `❯` cursor. Blank lines were
  dropped, so title, command, reason and question ran together. Now the title
  and the question are bold, the command or diff is in a code block, prose
  Claude Code wrapped is rejoined, and each choice is written out once in full
  under its button's number, since the button clips it. The last line says
  what a tap does, and a dialog that opens mid-turn no longer promises to
  "deliver your message". Answering the dialog, or letting it time out, keeps
  the formatting. The answered edit also used to strip formatting from the
  bot's own permission prompts; it keeps it now too.

- **A relayed permission prompt no longer offers "Tab — amend"** — the
  button pressed Tab, which doesn't answer the prompt: it turns the
  highlighted row into a text field ("Yes, and tell Claude what to do next")
  for a note a button can't type. The dialog stayed open, so the turn failed
  with "Claude Code hasn't returned to its input box". Tab is left out of the
  buttons now, along with the other keys that change a dialog without
  answering it.

- **Claude Code asking to fetch a page reaches the chat** — WebFetch's
  permission prompt was never relayed. The dialog reader found a dialog by
  its footer, the "Esc to cancel · …" line under the choices, and this prompt
  has none: it ends on its last choice, with the one key it names written
  into that choice ("No, and tell Claude what to do differently (esc)"). A
  turn that wanted to fetch a page in a mode that asks first sat on the
  dialog, with nobody asked, until the turn's hard ceiling. A numbered list
  with the cursor on it, under the dialog's top rule and reaching the bottom
  of the screen, now counts as the end of a dialog. It gets its choices as
  buttons, and no key buttons, since it names none.

- **A dialog left open mid-turn no longer says your message wasn't
  delivered** — when a dialog that opened partway through a turn went
  unanswered, or couldn't be answered from the chat, the turn ended with
  "your message wasn't delivered. Send it again". It had been delivered: the
  dialog came from the work it started, and resending it only queued a
  duplicate. Mid-turn it now says the bot stopped waiting on the turn, that
  Claude Code is still paused on the dialog, and that your next message
  brings its buttons back. Before a message goes in, the wording is unchanged,
  since there the message really wasn't typed in.

- **The last message of a long reply lost its formatting** — when a reply was
  split across messages at a point inside a code block, the splitter closed
  the block at the end of one part and reopened it at the top of the next, but
  then counted that reopening fence as a closer as well. The next part ended
  with a stray fence Telegram couldn't match ("Can't find end of Pre entity"),
  so it was rejected and re-sent as plain text, with its bold and code showing
  as raw `*` and backtick markers. Past two parts, every fence after the first
  cut was counted the wrong way round. Each part now starts outside a code
  block, with the reopened fence as part of its own text. The first line of a
  reopened block also keeps its indentation, which used to be trimmed off.

- **A quote under a list item no longer costs the message its formatting** —
  a `>` quote on the line right under a list item came out indented, as that
  item's continuation. Telegram only reads `>` as a quote at the very start of
  a line; anywhere else it is a reserved character, so the message was
  rejected and re-sent as plain text. The same went for a collapsible
  `<expandable>` quote written on an item's line. Quotes now always start
  their line, which is the only way Telegram draws them anyway. A `$` in a
  collapsible quote also stays as written; `$$` used to collapse to `$`.

- **Long replies stopped being replaced by a 200-character stub** — with
  Instant View on, any reply past 2500 characters — or one merely containing a
  markdown table — was swapped in chat for `text.substring(0, 200) + '...'` and
  a telegra.ph link. The answer never arrived, the stub was cut at a raw
  character offset mid-word with its markdown stripped out, and the only way
  back to what the model wrote was `/recap`. Telegraph is additive now: the
  reply goes out in full, chunked as usual, and the page URL hangs under the
  last chunk — or takes a chunk of its own when appending would overflow it. A
  telegra.ph outage costs the link, never the text. The table trigger is gone
  outright; `convertToTelegramMarkdown` has rewritten pipe tables into bullet
  lists for a long time, so there was nothing left to compensate for.

- **Turns started from a voice note, a photo, a text file, a Reddit summary,
  `/plan` or `/explore` had no catch-up** — `relayCatchUpIfMissed` is the
  safety net that compares what was relayed against the canonical assistant
  text in the session log and posts whatever is missing. Text messages,
  force-reply prompts and scheduled runs called it; these turns never did, in
  streaming or wait mode, so they also never updated the relayed tracker —
  leaving `/sync` comparing a fresh log against a stale baseline and offering
  to re-post an earlier turn's reply. The `/loop` command is deliberately still
  out: it concatenates several turns, and the single-turn comparison would
  either no-op or duplicate the last iteration.

- **`/restartbot` no longer kills a systemd-managed bot for good** — the restart
  ran `botctl recover` as a detached child, but `detached: true` escapes the
  process group and not the cgroup. Under systemd the helper was reaped along
  with the bot the moment it exited, before it reached the start half of its
  job, and the clean exit told `Restart=on-failure` there was nothing to fix.
  The bot now recognises that systemd is holding it up and exits `75` for
  systemd to bring it back, instead of trying to start its own successor. It
  checks the unit's `Restart=` first and refuses — while still running — rather
  than announcing a restart it cannot come back from. The shipped unit moves to
  `Restart=always`.

- **A lost hook could outrank the Stop signal and hang a finished turn** — the
  end-of-turn check refuses to finish while the hooks say a tool is still open,
  which is right: `claudegram_ask_user` long-polls for a button tap and the pty
  is silent for as long as it waits. But that count was checked *before* the
  Stop hook, on the reasoning that Stop only fires once every tool is done.

  It does — which is exactly why a count that survives Stop cannot be a live
  tool. The hooks are `curl` calls into a loopback server, fired and forgotten
  (`>/dev/null 2>&1; exit 0`); a POST that fails takes its decrement with it,
  nothing retries, and nothing else ever brings the count down. One dropped
  request then outranked the only authoritative end-of-turn signal there is,
  and the turn ran to the two-hour ceiling with claude sitting idle at its
  prompt and its finished answer already written to the session log. A chat
  waited an hour and seven minutes past "Done" for a reply that never came.

  Stop now wins, the stale count is logged and cleared rather than silently
  believed, and the count keeps guarding the path where it earns its keep.

- **Answering a dialog could end the turn and strand the session** — the
  end-of-turn check infers "claude is finished" from a quiet pty, the input box
  being back, no spinner, and the session log having moved. Every one of those
  is true in the moment after a relayed dialog is answered, and none of them
  mean what they usually do: the box is back because the dialog went away, and
  the spinner is missing because claude has not resumed yet.

  A turn resolved in that gap does not just finish early, it takes the session
  down with it. The bot hands back an answer and forgets the turn, while claude
  carries on working with nobody listening — hooks arriving with no active turn
  to attach to and being dropped, output going nowhere, and every later message
  held against a screen that now does say "generating" until the ceiling
  rejects it. One live session spent 37 minutes unreachable that way, and
  `/stop` only reaches it while a message happens to be in flight.

  The turn now waits for claude to show itself after a dialog is answered — a
  spinner, or a tool opening through the hooks — bounded at 15s so a dialog
  whose answer genuinely did end the turn still resolves. The Stop hook stays
  authoritative and is never waited past.

- **The PTY could not find the `claude` binary under systemd** — `CLAUDE_BIN`
  fell back to the bare name `claude`, which node-pty execs directly against
  the *service's* PATH. A systemd user unit gets the bare default, without
  `~/.local/bin`, which is where the native installer puts the CLI. execvp
  wrote "No such file or directory" into the pty and exited, so the bot saw a
  session that produced nothing and reported that the input box never appeared.

  `resolveBin()` has searched `~/.local/bin` first on Linux since it was
  written, for this exact reason — the pty provider just never called it.
  @code_share1_bot had not completed a single turn since the day it moved to a
  systemd unit; it went unnoticed because the failure names a symptom two
  layers above the cause.

- **A dialog with a status bar under it is still a dialog** — `parseModal` took
  the last non-empty line and required it to parse as key hints, so anything
  claude drew beneath the footer (its `⏵⏵ bypass permissions on` status bar, a
  transcript warning, a welcome notice) made the parser answer null. The
  readiness loop reads null as "a screen we cannot drive" and falls through to
  the timeout, so the dialog that should have arrived in the chat as two
  buttons instead spent its whole ceiling being silent and came back as
  "Claude Code's input box never appeared".

  This is how @code_share1_bot went quiet after a CLI update began asking about
  a folder it had been working in for weeks: the trust prompt was on screen,
  recognisable, and never relayed. The footer is now located as the lowest
  hint-bearing line rather than assumed to be last, bounded to three lines of
  chrome so a stale footer scrolled up in the transcript cannot pose as this
  screen's.

- **A stuck TUI now says what it is stuck on** — the warning named the symptom
  ("input box absent") and nothing else, so diagnosing the above meant spawning
  ptys by hand outside the bot to see a screen the bot had already read. It now
  logs the last dozen screen lines alongside the verdict.

## [1.1.0] — 2026-08-31

The release that makes a bot shareable. Everything before this assumed one
person on one machine; this batch adds the access model, the guardrails and the
visibility that a bot with other people in it needs.

### Sharing a bot

- **Admins and guests** (`9470e1d`) — `ADMIN_USER_IDS` names the subset of
  allowed users who may approve permission prompts and run lifecycle and
  transport commands. Unset, every allowed user is an admin, so single-user
  installs are unchanged. Includes a scope guard, a charter read before anything
  runs, and prompt-hold so a guest's request waits for an admin.
- **Its own Unix account** (`e72ee84`) — `scripts/setup-shared-bot-user.sh`
  provisions the account that decides what is actually *reachable*: no sudo, no
  docker, its own checkout, and a `--verify` that becomes the account and tries
  to read the operator's secrets rather than reasoning about file modes.
- **Resource ceilings** (`d8efbd9`) — MemoryHigh throttles before MemoryMax
  kills, CPUQuota leaves cores for everything else, IOWeight yields disk. Disk
  is reported rather than enforced, since only filesystem quotas would be honest.
- **Per-bot model and effort** (`365d134`) — `/model` and `/effort` apply to the
  bot you ran them in, with an opt-in fan-out to the rest.

### Added

- **`/prompts`** (`680c436`) — lists just the prompts you sent, one line each,
  without the replies. The fastest way to remember what a conversation was about.
- **`/cost`** (`562c205`) — usage limits on a subscription, dollar totals on API
  billing, plus a running per-conversation total that Claude Code cannot keep
  because its own counter dies with every turn.
- **`CLAUDE_PLUGINS`** (`7cdbf09`) — brings marketplace plugins into the agent.
  Enabling one in the terminal writes to a settings file neither transport
  reads, so its skills and commands were silently missing in Telegram.
- **Claude Code's own slash commands** (`86d9622`) — `/commands` reports which
  of them work here.
- **`EXTRA_MCP_CONFIG`** (`11dae19`) — load MCP servers you name yourself,
  without dragging in every server the machine has ever registered.

### Fixed

- **Refuse to start on an unreachable admin** (`2f19ba1`) — an id in
  `ADMIN_USER_IDS` but not `ALLOWED_USER_IDS` can never act. This replaces a
  warning that went to a log nobody reads and surfaced days later as an approval
  sent to the wrong person.
- **Truncated replies after a background task** (`6628922`) — a task reporting
  in mid-turn wrote a user-role record that the transcript reader treated as a
  turn boundary, dropping everything above it.
- **MarkdownV2 code spans** (`11ab6fc`) — added the escaper they need, which has
  different rules from ordinary text.

## 1.0.0

Everything before this changelog existed. See the git history.
