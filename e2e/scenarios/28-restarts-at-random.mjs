// Messages keep coming while the bot crashes and restarts at moments nobody
// picked. Whatever those were, Claude gets each message once and in the order they
// were sent, and the chat gets everything Claude said once. Only what a bot was
// sending as it crashed may be there twice (lib/crash-on-demand.mjs).
//
// One sent while a permission question is open is the answer to that question, so
// it goes ahead of those in line, and the command it was about doesn't run. And a
// /btw can't be asked then, which the chat is told. A /refocus waits its turn like
// any prompt, and is compacted for first.
//
// The moments and the kinds of messages come from a seed, which is in the
// transcript: E2E_SEED=<seed> makes the same choices again. What Claude and Telegram
// do meanwhile still differs, so one run says little: run it a few times.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SANDBOX, SESSION } from '../lib/paths.mjs';

const MESSAGES = 14;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Numbers between 0 and 1, the same ones for the same seed (mulberry32). */
function randomFrom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Claude's session log of this run: the records of every log written since `since`. */
function sessionLog(since) {
  const dir = path.join(os.homedir(), '.claude/projects', SANDBOX.replace(/[^a-zA-Z0-9]/g, '-'));
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && statSync(path.join(dir, f)).mtimeMs > since)
    .flatMap((f) => readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    }));
}

const textOf = (content) => (typeof content === 'string' ? content
  : (content ?? []).map((part) => (typeof part === 'string' ? part : part.type === 'text' ? part.text : '')).join('\n'));

const partsOf = (log, type) => log.flatMap((r) => (Array.isArray(r.message?.content) ? r.message.content : []))
  .filter((part) => part.type === type);

/** What the user said instead of allowing a command, by the id of the call. */
const refusals = (log) => new Map(partsOf(log, 'tool_result').flatMap((part) => {
  const words = textOf(part.content).split('the user said:')[1];
  return words === undefined ? [] : [[part.tool_use_id, words]];
}));

const isCompact = (r) => /^<command-name>\/compact</.test(textOf(r.message?.content));

/** What Claude was sent: the prompts, the messages passed on in the middle of a turn, and the answers to its questions. */
const received = (log) => [
  // Without what a /refocus had it compact: the summary, and the words for how to make it.
  ...log.map((r) => (r.type === 'user' && !r.isMeta && !r.isCompactSummary && !isCompact(r) ? textOf(r.message?.content)
    : r.attachment?.type === 'hook_additional_context' || r.attachment?.type === 'queued_command'
      ? textOf(r.attachment.content ?? r.attachment.prompt) : '')),
  ...refusals(log).values(),
].join('\n');

/** What Claude said. */
const said = (log) => log.filter((r) => r.type === 'assistant').map((r) => textOf(r.message?.content)).join('\n');

const times = (text, word) => text.split(new RegExp(`(?<![0-9])${word}(?![0-9])`)).length - 1;

export default {
  launcher: true,
  crashes: true,
  async run({ user, bot, sandbox, log }) {
    const seed = Number(process.env.E2E_SEED) || Date.now() % 1_000_000;
    log(`⏺ seed ${seed}`);
    const started = Date.now();
    const problems = [];
    user.autoTap(/^1\. Yes/);

    // The answers are sums, so that they're in no prompt and nothing that quotes one.
    const sent = [];
    const send = async (i, random) => {
      const n = 13 * i;
      const picked = ['plain', 'plain', 'command', 'command', 'asks', 'side', 'refocus'][Math.floor(random() * 7)];
      // That takes something to compact.
      const kind = picked === 'refocus' && i < 4 ? 'plain' : picked;
      const answer = (kind === 'side' ? 5000 : 4000) + n;
      const text = {
        plain: `Message ${i}: what is 4000 + ${n}? Reply with only the number.`,
        command: `Message ${i}: run "sleep ${2 + Math.floor(random() * 5)}" with the Bash tool in the foreground, then reply with only the sum of 4000 and ${n}.`,
        asks: `Message ${i}: run "touch made-${i}" with the Bash tool, then reply with only the sum of 4000 and ${n}.`,
        side: `/btw what is 5000 + ${n}? Reply with only the number.`,
        refocus: `/refocus Message ${i}: what is 4000 + ${n}? Reply with only the number.`,
      }[kind];
      const message = await user.send(text);
      sent.push({ i, kind, answer, id: message.id });
    };

    /** From when until when each crash can have happened. */
    const crashedIn = [];
    let sending = true;
    const sender = async () => {
      const random = randomFrom(seed);
      for (let i = 1; i <= MESSAGES; i++) {
        await send(i, random);
        await wait(random() < 0.3 ? 200 : random() * 9000);
      }
      sending = false;
    };
    const breaker = async () => {
      const random = randomFrom(seed + 1);
      let crashes = 0;
      for (let more = 2; sending || more-- > 0;) {
        await wait(1500 + random() * 11_000);
        // After three crashes in a row the bot asks before it goes on, rightly.
        if (crashes < 2 && random() < 0.6) {
          crashes++;
          log('⏺ crash');
          const from = Date.now();
          await bot.crash();
          crashedIn.push({ from, to: Date.now() });
        } else {
          crashes = 0;
          await user.send('/botrestart one');
        }
      }
    };
    await Promise.all([sender(), breaker()]);

    const prompts = sent.filter((m) => m.kind !== 'side');
    const until = Date.now() + 240_000;
    while (prompts.some((m) => !received(sessionLog(started)).includes(`Message ${m.i}:`)) && Date.now() < until) {
      await user.waitForQuiet({ after: sent[0].id, quietMs: 3000 });
    }
    await user.waitForQuiet({ after: sent[0].id, quietMs: 20_000 });

    const claude = sessionLog(started);
    const got = received(claude);
    const refused = refusals(claude);
    const isAnswer = (m) => [...refused.values()].some((words) => words.includes(`Message ${m.i}:`));
    const callsFor = (m) => partsOf(claude, 'tool_use').filter((call) => new RegExp(`touch .*made-${m.i}\\b`).test(call.input?.command));
    let last = -1;
    for (const m of prompts) {
      const count = got.split(`Message ${m.i}:`).length - 1;
      if (count !== 1) problems.push(`Claude got message ${m.i} (${m.kind}) ${count} times`);
      if (m.kind === 'asks') {
        // After a refusal or two Claude may not try the next one, which is up to Claude.
        if (callsFor(m).length === 0) log(`⏺ Claude never tried the command of message ${m.i}`);
        const allowed = callsFor(m).some((call) => !refused.has(call.id));
        if (allowed && !existsSync(path.join(sandbox, `made-${m.i}`))) problems.push(`made-${m.i} isn't there, though it was allowed`);
      }
      if (m.kind === 'refocus' && !claude.some((r) => isCompact(r) && textOf(r.message.content).includes(`Message ${m.i}:`))) {
        problems.push(`Nothing was compacted for message ${m.i}`);
      }
      if (isAnswer(m)) {
        log(`⏺ message ${m.i} answered a permission question`);
        continue;
      }
      const at = got.indexOf(`Message ${m.i}:`);
      if (at < last) problems.push(`Claude got message ${m.i} before the one ahead of it`);
      last = Math.max(last, at);
    }

    // As the chat is now: a message that was taken down doesn't count.
    const ids = user.messages().filter((m) => !m.out).map((m) => m.id);
    const now = [];
    for (let i = 0; i < ids.length; i += 100) now.push(...(await user.client.getMessages(user.peer, ids.slice(i, i + 100))).filter(Boolean));
    // For each message that a crash cut off as it was sent, one may be left that no bot knows of.
    // It says what it said at that moment, and that's when it was posted, by Telegram's whole seconds.
    let cutOff = [...bot.logText().matchAll(/Crashed on demand while sending (\d+)/g)].reduce((sum, [, n]) => sum + Number(n), 0);
    const leaveOut = (m) => {
      if (!m || cutOff === 0 || !crashedIn.some(({ from, to }) => m.date >= from - 2000 && m.date <= to + 1000)) return false;
      cutOff--;
      now.splice(now.indexOf(m), 1);
      log(`⏺ #${m.id} is left from a bot that crashed as it sent it`);
      return true;
    };
    // "⏳ Other bots will not be affected" is /botrestart's.
    for (const m of now.filter((one) => /(^|\n)⏳(?! Other)/.test(one.text))) {
      if (!leaveOut(m)) problems.push(`Still in the chat: #${m.id} ${m.text.slice(0, 80)}`);
    }

    const spoken = said(claude);
    // Without the line under each turn: the model that says there what it was about may have done the sum too.
    const replies = () => now.filter((m) => !/(^|\n)📁 /.test(m.text));
    const inChat = (answer) => times(replies().map((m) => m.text).join('\n'), answer);
    const spareOf = (answer) => replies().find((m) => times(m.text, answer) > 0 && now.some((other) => other.id > m.id && other.text === m.text));
    // What a /btw is told before the first turn has begun.
    let tooEarly = now.filter((m) => m.text.includes('No conversation to ask about yet')).length;
    for (const m of sent) {
      const declined = m.kind === 'side' && inChat(m.answer) === 0
        && (now.some((one) => one.text.includes(`what is 5000 + ${m.answer - 5000}? Reply with only the number. · not asked`)) || tooEarly-- > 0);
      if (declined) log(`⏺ message ${m.i} couldn't be asked: a permission question was open, or there was no conversation yet`);
      const expected = m.kind === 'side' ? (declined ? 0 : 1) : times(spoken, m.answer);
      while (inChat(m.answer) > expected && leaveOut(spareOf(m.answer)));
      if (inChat(m.answer) !== expected) problems.push(`${m.answer}, the answer to message ${m.i} (${m.kind}), is in the chat ${inChat(m.answer)} times, and Claude gave it ${expected} times`);
      if (expected === 0 && !declined) log(`⏺ Claude never answered message ${m.i}`);
    }
    for (const m of now) {
      if (/interrupted|❌|📨 Catch-up/i.test(m.text)) problems.push(`In the chat: ${m.text.slice(0, 80)}`);
    }

    const botId = readFileSync(path.join(SESSION, 'bot-token'), 'utf8').split(':')[0].trim();
    const inbox = JSON.parse(readFileSync(path.join(os.homedir(), '.telecoder', `inbox-${botId}.json`), 'utf8'));
    if (inbox.items.length > 0) problems.push(`${inbox.items.length} messages are still in the inbox`);

    log(`⏺ ${sent.map((m) => m.kind).join(', ')}; ${[...bot.logText().matchAll(/exited unexpectedly/g)].length} crashes, ${[...bot.logText().matchAll(/Worker exited with code 0/g)].length} restarts`);
    if (problems.length > 0) throw new Error(`With seed ${seed}: ${problems.join('; ')}`);
  },
};
