---
title: Architecture and development
description: How TeleCoder is built, and how to work on it.
sidebar:
  order: 5
---

## Built with

| Area | Technology |
|------|------------|
| Language and runtime | TypeScript on Node.js 22+ |
| Telegram | [grammY](https://grammy.dev/) |
| Claude Code | The real `claude` CLI, driven through `node-pty` and read through `@xterm/headless`; the [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview) only for one-shot Haiku side calls (topic names, the charter judge) |
| Agent tools | [Model Context Protocol](https://modelcontextprotocol.io/) server, for the tools that reach back into Telegram |
| Config and scheduling | Zod, croner |
| Tests | Vitest |
| Optional | Groq Whisper, for voice notes |

## How it fits together

```
Telegram ⇄ grammY bot ⇄ provider router ─┬─ claude: the CLI in a pty ───┐
           auth, group roles,            │                             ┼─▶ tools on your machine
           batching, queueing            └─ ccr: the same, via a proxy ─┘
                ▲
                └── MCP server: lets the agent ask questions, send files and schedule prompts
```

| Path | What's there |
|------|--------------|
| `src/cli.ts`, `src/cli/` | The `telecoder` command: `start`, `init`, `doctor` and `service` |
| `src/index.ts`, `src/launcher.ts` | Entry points for one bot, or several in worker threads |
| `src/host/` | The Claude host: the process each `claude` runs in under the launcher, so that it outlives a restart of its bot. It also answers Claude Code's hooks and MCP tools, and holds them while the bot is away |
| `src/config.ts` | Zod-validated environment config |
| `src/bot/` | Bot setup, command and message handlers, middleware, group access. `turns.ts` runs a turn, and `inbox.ts` keeps every message, with the turn it became, on disk until it has been dealt with |
| `src/providers/` | Provider router, the Claude and CCR providers, switching, per-user preferences |
| `src/claude/` | PTY provider and TUI parsing, session state and history, permission gate, scope guard, charter judge, scheduler, MCP tools. `journal.ts` is how [work goes on after a restart](#work-that-outlives-a-restart) |
| `src/bin/` | The MCP server process |
| `src/telegram/` | Streaming, markdown to entities, splitting, task cards |
| `src/startup/` | After a restart: restoring chats, taking running `claude`s over, and going on with their turns and questions |
| `src/audio/` | Voice-note transcription |
| `src/utils/` | Shared helpers, including download, path and error sanitizing |
| `tests/` | Vitest suite, mirroring `src/`; `tests/claude/fixtures/tui/` holds screens recorded from a real Claude Code |
| `scripts/` | Bot control and shared-bot account setup |
| `site/` | The website and these docs (Astro + Starlight); `npm run build` there checks the Commands page against `src/bot/bot.ts` |
| `docs/` | [PTY design notes](https://github.com/telecoderbot/telecoder/blob/main/docs/design/pty-provider.md), [example charter](https://github.com/telecoderbot/telecoder/blob/main/docs/CHARTER.example.md) |
| `prototypes/pty/` | The prototype that came before the PTY provider |

---

## Work that outlives a restart

A turn can take hours, and its bot can restart or crash at any moment in it. There is no
code that picks a turn up halfway, since that would only ever run after a restart. The code
that runs a turn runs again from the top instead, with a journal of what it did the last
time. What mustn't happen twice, such as posting a message or typing the prompt, is a step
in that journal: the first time it runs, its result goes to disk, and when the code comes by
again, the step is skipped and gives the result it had. Questions to the user work the same
way.

So in anything a turn does, put what mustn't happen twice in a `journal.step`, and what waits
for someone in a `journal.wait`. The rules are at the top of `src/claude/journal.ts`.
A restart that was asked for lets the step under way finish, so each happens once; after a
crash, the one that was cut off happens again.

---

## Development

```bash
npm run dev            # Dev mode with hot reload (tsx watch)
npm run dev:multi      # Run the bots in instances.json
npm test               # Run the test suite
npm run test:coverage  # Tests with a coverage report
npm run typecheck      # Type check only
npm run build          # Compile to dist/
npm start              # Run compiled build
```

### After a Claude Code update

The bot reads Claude Code's terminal, so its screen readers are tested against screens a
real `claude` drew: `npm run tui:capture` drives the installed CLI through the input box,
the modes, a permission prompt, a running command, plan approval, `AskUserQuestion`,
`/model`, `/btw` and `/tasks`, and records each screen under `tests/claude/fixtures/tui/`.
`tests/claude/tui-fixtures.test.ts` replays them into a headless terminal and runs the
readers on them. After a CLI release, capture, run the tests, fix what fails, then raise
`TESTED_CLAUDE_VERSION` in `src/claude/tested-cli-version.ts`; a test holds it to the
fixtures. A capture runs on Haiku and takes a few minutes.

CI runs the type check, tests and build on every push. See [CONTRIBUTING.md](https://github.com/telecoderbot/telecoder/blob/main/CONTRIBUTING.md).

### Running a checkout

Run the compiled build under a supervisor that starts it again when it exits, and
`/botrestart` (with `/botrestart full` for the launcher too) and `/botrebuild` work from the chat:

```bash
npm run build
pm2 start npm --name telecoder -- start      # or: npm run start:multi for instances.json
pm2 logs telecoder                            # Tail logs
```

Not `npm run dev`: if TeleCoder is editing its own codebase, the hot reload restarts it
mid-turn. A restart carries each chat's session on by itself; `/resume` is there for one
it left alone.

### The log

Every entry starts with the time, in UTC like the times in Claude Code's own logs. It's left
out in a terminal, and in systemd's journal, which keeps the time itself. Bots that share a
launcher have their name behind it.

A turn that is over leaves one entry, with nothing in it of what was said:

```
2026-12-27T15:04:05.178Z [Work] [Turns] 412345678:7: message 9321 done after 4m 12s, began 3s after it was sent, conversation 0ee4ba7f
2026-12-27T15:09:40.512Z [Work] [Turns] 412345678:7: a turn of Claude's own done after 34s, conversation 0ee4ba7f
```

First comes the chat, with its thread. Then how the turn ended: `done`, `stopped`, `failed` with
the kind of error, `cancelled while it waited`, or `dropped for lack of memory`. One of
Claude's own can also have `ended with its claude`, or be `not seen to end`, when Claude Code's
log never said so. A turn that outlived its bot says that it `went on over a restart`. The
conversation is the start of the session ID, which Claude Code's log of it is named after:
`~/.claude/projects/<project>/0ee4ba7f-….jsonl`.
