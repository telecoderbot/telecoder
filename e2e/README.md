# End-to-end tests

A real Telegram account talks to a real TeleCoder bot built from the working
tree, with a real Claude behind it, and checks what comes back: messages,
buttons, files, and what happened in the project. This covers what unit tests
and the live TUI probes can't: the whole path through Telegram.

```sh
cd e2e
node run.mjs                 # build the working tree, run every scenario
node run.mjs approval files  # only scenarios whose file names contain these words
node run.mjs --no-build      # reuse the last build
node run.mjs --model claude-sonnet-5-5
```

Each scenario gets a fresh bot process, a fresh sandbox project and no memory of
earlier runs. Output is `PASS`, `FAIL` or `SKIP` (the machine, not the code,
stopped it) per scenario. When the bot's memory guard holds a message, the test
account taps ⏳ Wait for room as a person would; a scenario is skipped only if
room never comes, or a wait times out while the guard holds one. Transcripts and bot
logs go to `/tmp/telecoder-e2e/runs/<time>/`. Exit code 0 when all passed, 1 when
any failed, 3 when only skips.

A run starts by deleting every thread in the account's chat with the test bot, so
the last run's threads stay there to look at until the next one, even one of a
single scenario.

## What it uses

- **The test account**: a separate Telegram account on a prepaid number (the one
  the demo videos use), driven through Telegram's user API with
  [mtcute](https://mtcute.dev). Buttons, threads and files come back as data.
  (Not GramJS: it stopped at API layer 198, before bots had threads in private
  chats.)
- **The test bot**: a bot of its own, which nothing else runs.
- **The build**: the working tree, uncommitted changes included, copied to
  `/tmp/telecoder-e2e/build` and compiled there. The repo's `dist/` and `.env`
  aren't touched.
- **The sandbox**: `/tmp/telecoder-e2e/projects/sandbox`, a small git repo made
  new for each scenario. Its `.claude/settings.json` makes every `touch` ask for
  approval.
- **Claude**: the account's own login, Haiku by default, without the account's
  `~/.claude` setup (`CLAUDE_USER_SETUP=off`).

The runner starts the bot with only a short list of environment variables, and
refuses to go on unless the bot comes up as the test bot with the test account as
its only user. Started from inside a live bot, it would otherwise inherit that
bot's token. It goes on watching the bot's output for as long as it runs, and
kills it if any other bot starts or a bot lets in anyone else.

## Writing a scenario

A file in `scenarios/` that exports `{ run }`. `run` gets `{ user, bot, sandbox, log, runDir, name }`:

```js
export default {
  async run({ user, sandbox }) {
    const sent = await user.send('Run exactly this command with the Bash tool: touch approved.txt');
    const ask = await user.waitForButton(/^1\. Yes/, { after: sent.id });
    await user.tap(ask, /^1\. Yes/);
    await user.waitForReply({ after: ask.id });
    // ...then check the sandbox
  },
};
```

`user` (lib/user.mjs) has `send` (into a thread, or as a reply, with
`{ thread, replyTo }`), `sendFile`, `sendAlbum`, `forward` (texts the bot posts, forwarded back to it, with an optional
`comment` sent ahead as the apps do), `createThread`, `waitFor(test)`,
`waitForButton`, `waitForReply` (the 🌱 Branch button marks a finished turn;
`{ thread }` limits it to one), `waitForQuiet`, `tap` (by text, or by a function
of `{ text, data }`), `latest` and `download`. Each message it hands back has
`text`, `buttons`, `file`, `reactions` and `thread` (the thread's id, or null at
the top level). `lib/png.mjs` makes solid-colour pictures to send, and
`haveStarted` (lib/background.mjs) has Claude start a command in the background and
sees to it that it runs: Haiku now and then only says it did.

A 🌱 Branch button is on more than Claude's replies: a new branch's banner and
a compact's notice have one too, so pick the reply by what comes before it (see
`06-spinoff`). The test bot's memory guard counts each claude started in the
last 30 s as memory taken: a scenario that starts several in a row on a busy
machine may have to wait that out. Telegram rate-limits the account's history
polling now and then; the client sits out flood waits of up to two minutes.
Check what the bot does, not what Claude says: ask for exact output (`reply with
only…`) and look at files, buttons and messages.

Besides `run`, a scenario can export `model` (its Claude model), `env` (more
settings for the bot's .env) and `launcher: true`. With `launcher`, the test bot
runs as the one entry of `instances.json` under `dist/launcher.js`, which starts
and stops bots as that file changes. A bot the scenario makes may run beside it
once the scenario calls `bot.allow(username)`; any other stops the run
(`bot.refused()` says why). With `crashes: true` as well, `bot.crash()` crashes the
bot, which the launcher then starts again. `bot.goAway()` stops the bot, with the launcher
if it runs under one, until `bot.startAgain()`. `bot.logText()` is everything the bot has
logged so far, and `bot.waitForLog(pattern, what, { n })` waits for the `n`th match in it.

## One-time setup (done)

All of it lives in `.session/` (gitignored; full access to the account and
the bot, so never share it):

- `telegram-api.json`: `api_id`/`api_hash` from my.telegram.org.
- `session`: the user API login. `TG_PHONE=… node login.mjs` makes a new one;
  `node read-code.mjs` fetches the login code from the account's Telegram Web
  login in `../demo-videos/.session/`. The account has a two-step password: put
  it in `.session/password` when the login asks for it.
- `bot-token`, `bot-username`: from `node create-bot.mjs`.
- Switches only BotFather's Mini App has: `node bot-settings.mjs` lists the
  test bot's, `node bot-settings.mjs "Bot Management Mode"` turns one on.
  Threaded Mode (threads) and Bot Management Mode (`14-newbot`) are on;
  `getMe` can take ~20 minutes to show a change.

`14-newbot` creates a real bot owned by the account each run and deletes it
through BotFather afterwards. If a run dies before that, the transcript names
the leftover bot: delete it in BotFather, since an account can own only so many.
Telegram limits how often an account creates bots: a third run within a few
minutes got a wait of almost 20 hours (2026-12-06), which the run reports as a
SKIP.
