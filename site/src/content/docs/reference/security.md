---
title: Security
description: What's protected, what's stored and where your data goes.
sidebar:
  order: 4
---

- **User whitelist** — only approved Telegram IDs can interact
- **Admins & guests** — a shared bot can reserve approvals, lifecycle and
  the backend switch for `ADMIN_USER_IDS`; see [Sharing a bot](../guides/sharing.md)
- **Group confinement** — `RESTRICT_TO_GROUPS` keeps guests out of private chats
- **Group roles** — inside a group, admins / contributors / spectators, so being
  in the chat need not mean being able to prompt the agent (`GROUP_MEMBERS_DEFAULT`)
- **Addressed-only** — `GROUP_REQUIRE_MENTION` keeps human conversation in a
  shared group from becoming prompts
- **Permission gate** — dangerous Bash patterns pause for an admin's approval,
  on Claude and on CCR alike, subagents too. A `!command` sent in the chat is
  checked the same way before it runs
- **Scope guard** — tool calls reaching outside the shared projects, or at any
  credential path, pause too
- **Charter judge** — guest messages are read against a charter before they run
- **Project sandbox** — the project picker is scoped to `WORKSPACE_DIR`
- **Permission mode** — `/mode` sets how much Claude asks before acting
- **Secrets** — loaded from `.env` (gitignored), never committed
- **Secret requests** — a key Claude asks for goes from your message into the
  command it named, and the message is deleted; Claude sees only the result.
  Typed, pasted or forwarded, and also one so long that Telegram splits it.
  Private chats with an admin only
- **Gate fails closed** — a tool runs only on the bot's explicit
  allow: if the bot can't be reached (stopped, erroring), the tool is
  blocked. While a bot under the launcher restarts, a call waits for it and
  is judged once it's back. Background agents and turns Claude starts on its own between your
  messages go through the gate too, in the chat the session belongs to
- **Local IPC token** — the loopback server the hooks and MCP tools talk to
  requires a random token per bot, passed through the environment only,
  so other users on the machine can't drive it
- **Claude host socket** — under the launcher, bots reach the process their
  `claude`s run in through a socket in `~/.telecoder/host` that only your user
  can open

## What it stores and sends

TeleCoder has no server of its own. Its state stays on your machine, in `~/.telecoder`
(owner-only permissions), and includes session metadata, preferences, the messages still
waiting for Claude or set aside, the questions Claude waits on an answer to, the last few hundred
things the bot said itself and the commands they answer, for the web app, with copies of the files it sent (500 MB per bot at most), which
threads started there and what they are called in Telegram, when each thread last got a message, the bot's name and profile picture, and for a while what a 💡 or ↩️ button would send.
If you gave the web app an address on the internet, it also has a hash of the password for it, the key that your authenticator app
makes its codes from, and the names of the browsers that are signed in. On a shared bot it also includes the Telegram ids and names of
the people it has seen or let in. What people in a group say to each other, without a mention of
the bot, isn't stored.

Your messages go through Telegram to Claude Code, as if you had typed them in its terminal.
A secret you send when Claude asks for one is the exception: it goes to Telegram like any
message, until the bot deletes it, and from there only into the command Claude named, never to disk. A Claude
token made with `claude setup-token` doesn't go through Telegram at all. Claude Code keeps its
own session transcripts in `~/.claude`. Voice notes are transcribed by Groq, only if you set it up. Nothing is published anywhere:
a long reply arrives in the chat in full.
