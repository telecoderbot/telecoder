/** Random runs of the whole bot, a seed each. What they are and how to run them: scripts/random-test.mjs. */
import { describe, it, expect, vi, onTestFinished } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { inspect } from 'util';
import type { Context } from 'grammy';
import type { JournalEntries } from '../../src/claude/journal.js';
import { CHAT, FORWARDED, GROUP, HOME, deliver, fx, now, onDisk, pause, restart, updateFor, useWholeBot } from './random-bot.js';
import { claudeLog } from '../helpers/claude-log.js';

useWholeBot();

const env = (name: string, otherwise: number): number => Number(process.env[name] ?? otherwise);
const FROM = env('RANDOM_FROM', 1);
const COUNT = env('RANDOM_N', 4);
const ITEMS = env('RANDOM_ITEMS', 14);
const KINDS = (process.env.RANDOM_KINDS ?? 'text').split(',');
const RESTARTS = env('RANDOM_RESTARTS', 0.15);
const CRASHES = env('RANDOM_CRASHES', 0.5);
const HANDOVER = env('RANDOM_HANDOVER', 0.35);
const ASKS = env('RANDOM_ASKS', 0);
const SECRETS = env('RANDOM_SECRETS', 0);
const OWN = env('RANDOM_OWN', 0);
const FAILS = env('RANDOM_FAILS', 0);
const SLOW = env('RANDOM_SLOW', 25);
const OUT = process.env.RANDOM_OUT ?? '/dev/null';
const SPEED = 20;

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Mark {
  n: number;
  key: string; // m3 or g3
  kind: string;
  /** Where it goes in the order of what Claude gets. */
  pos: number;
  want: 'once' | 'maybe' | 'never';
  neverFrom?: number;
  /** Out of the order, as what was set aside. */
  free?: boolean;
  aside?: boolean;
  collected?: boolean;
  branched?: boolean;
  why?: string;
  /** What was collected with it, itself included: one message from there on. */
  sentWith?: Mark[];
}

/** What happens to one of the messages collected together happens to all. */
function alsoTheOthers(m: Mark): void {
  const { want, neverFrom, why, aside, free, branched } = m;
  for (const other of m.sentWith ?? []) if (other !== m) Object.assign(other, { want, neverFrom, why, aside, free, branched });
}
interface Seen { key: string; t: number; how: string; text: string }
interface Msg { id: number; chat: number; text: string; kb: { text: string; data: string }[]; gone: boolean; replyTo?: number; t: number; by: 'bot' | 'user' }
interface Ask { kind: 'question' | 'secret'; n: number; saved: JournalEntries; abort: AbortController; prompt: string; gen: number }

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]), Buffer.alloc(400, 1)]);
const kbOf = (payload: Record<string, unknown>) => ((payload.reply_markup as { inline_keyboard?: { text: string; callback_data?: string }[][] } | undefined)?.inline_keyboard ?? [])
  .flat().map((b) => ({ text: b.text, data: b.callback_data ?? '' }));

const SEEDS = Array.from({ length: COUNT }, (_, i) => FROM + i);

describe('random runs', () => {
  it.each(SEEDS)('seed %i', async (seed) => {
    const rand = rng(seed * 7919);
    const upTo = (n: number) => Math.floor(rand() * n);
    const one = <T>(xs: T[]): T => xs[upTo(xs.length)]!;
    const chance = (p: number) => rand() < p;
    const t0 = performance.now();
    const t = () => Math.round(performance.now() - t0);
    const story: string[] = [];
    const tell = (x: string) => story.push(`${t()}: ${x}`);
    const problems: string[] = [];
    const logs: string[] = [];

    // Time goes faster for Telegram's dates and whatever the bot measures, not for timers.
    const real = Date.now.bind(Date);
    const base = real();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => base + (real() - base) * SPEED);
    onTestFinished(() => { clock.mockRestore(); });

    for (const m of ['log', 'warn', 'error', 'debug', 'info'] as const) {
      const spy = vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        logs.push(`${t()} ${m}: ${a.map((x) => (typeof x === 'string' ? x : inspect(x, { depth: 6 }))).join(' ')}`);
      });
      onTestFinished(() => { spy.mockRestore(); });
    }

    // ── The chat, as Telegram has it ──────────────────────────────────
    const chat = new Map<number, Msg>();
    const toasts: { id: string; text: string | undefined; t: number }[] = [];
    const secrets: { text: string; whole: string; t: number }[] = [];
    let onBotText: ((text: string, id: number) => void)[] = [];
    const calls: string[] = [];
    const overheard: string[] = [];
    const byMessage = new Map<number, Mark>();
    const takenOut: { key: string; t: number }[] = [];
    fx.onCall = ({ method, payload, sentId, error }) => {
      const s = JSON.stringify(payload);
      calls.push(`${t()} ${method} #${sentId ?? payload.message_id ?? ''} ${error ? 'REFUSED ' : ''}${String(payload.text ?? '').replace(/\n/g, ' / ').slice(0, 90)}`);
      for (const { text } of secrets) if (s.includes(text)) problems.push(`secret in ${method}: ${s.slice(0, 200)}`);
      if (method === 'deleteMessage' && byMessage.has(Number(payload.message_id))) takenOut.push({ key: byMessage.get(Number(payload.message_id))!.key, t: t() });
      if (error) return;
      const text = payload.text === undefined ? undefined : String(payload.text);
      if (sentId !== undefined) {
        chat.set(sentId, { id: sentId, chat: Number(payload.chat_id), text: text ?? `[${method}]`, kb: kbOf(payload), gone: false, replyTo: (payload.reply_parameters as { message_id?: number } | undefined)?.message_id, t: t(), by: 'bot' });
        if (text) for (const f of onBotText) f(text, sentId);
      }
      const at = chat.get(Number(payload.message_id));
      if (method === 'editMessageText' && at) { at.text = text!; at.kb = kbOf(payload); }
      if (method === 'editMessageReplyMarkup' && at) at.kb = kbOf(payload);
      if (method === 'deleteMessage' && at) at.gone = true;
      if (method === 'answerCallbackQuery') toasts.push({ id: String(payload.callback_query_id), text, t: t() });
    };
    fx.onWrite = (file, text) => {
      for (const key of overheard) if (new RegExp(`\\b${key}\\b`).test(text)) problems.push(`${key} is on disk in ${path.basename(file)}`);
      for (const s of secrets) if (text.includes(s.text)) problems.push(`secret on disk in ${path.basename(file)} at ${t()}`);
    };
    fx.fate = (method) => {
      const fails = chance(FAILS) && /^(edit|delete|setMessageReaction)/.test(method);
      const slow = chance(0.05) ? SLOW * 8 : SLOW;
      return { there: upTo(slow), back: upTo(slow), ...(fails ? { error: 'Bad Request: something is wrong with it' } : {}) };
    };
    fx.stopDelay = () => upTo(120);
    fx.commentWaitMs = 40;
    fx.batchMs = 80;
    now.config.FORWARD_COMMENT_WAIT_MS = 40;
    now.config.MESSAGE_BATCH_TIMEOUT_MS = 80;
    now.config.GROQ_API_KEY = 'x';
    now.config.VOICE_SHOW_TRANSCRIPT = false;
    fx.groq = true;
    onTestFinished(() => { fx.batchMs = 0; fx.groq = false; });

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: { body?: FormData }) => {
      const gen = fx.als.getStore();
      await pause(upTo(250));
      if (gen !== fx.gen) await new Promise<never>(() => {});
      if (String(url).includes('groq')) {
        const heard = await (init!.body!.get('file') as Blob).text();
        return new Response(JSON.stringify({ text: heard }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const id = String(url).split('/').at(-1)!;
      return new Response(id.startsWith('voice-') ? id.slice('voice-'.length) : id.startsWith('doc-') ? 'hello' : JPEG, { status: 200 });
    }));
    onTestFinished(() => { vi.unstubAllGlobals(); });

    // ── What Claude gets ──────────────────────────────────────────────
    const log = claudeLog();
    onTestFinished(() => log.remove());
    const marks = new Map<string, Mark>();
    const seen: Seen[] = [];
    const keysIn = (text: string) => [...text.matchAll(/\b([mgs]\d+)\b/g)].map((m) => m[1]!);
    const got = (text: string, how: string) => {
      for (const s of secrets) if (text.includes(s.text)) problems.push(`secret to Claude (${how}) at ${t()}`);
      const keys = keysIn(text);
      tell(`   ⇒ ${how}: ${text.replace(/x{20,}/g, 'x…').replace(/\n+/g, ' / ').slice(0, 170)}`);
      for (const key of new Set(keys)) seen.push({ key, t: t(), how, text });
      if (keys.length === 0) problems.push(`Claude got something unknown: ${text.slice(0, 200)}`);
    };
    fx.onPrompt = (key, text) => {
      if (key === String(CHAT)) log.add({ type: 'user', message: { role: 'user', content: text } });
      got(text, text.startsWith('/compact') ? 'compact' : key === String(CHAT) ? 'prompt' : key === String(GROUP) ? 'group' : `thread ${key}`);
    };
    fx.btw = { asked: { push: (q: string) => { got(q, 'btw'); return 0; } } as never, answer: Promise.resolve('sure') };
    await fx.als.run(fx.gen, async () => {
      (await import('../../src/claude/session-manager.js')).sessionManager.setClaudeSessionId(String(CHAT), 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    });

    // ── Bots coming and going ─────────────────────────────────────────
    let down = false;
    let over = false;
    let crashes = 0;
    let crashed = false;
    let restarts = 0;
    const heldBack: object[] = [];
    const unconfirmed: { at: number; update: object }[] = [];
    const hand = (update: object): void => {
      if (down) { heldBack.push(update); return; }
      unconfirmed.push({ at: performance.now(), update });
      void deliver(structuredClone(update)).catch((err: unknown) => { logs.push(`${t()} THREW: ${inspect(err).slice(0, 500)}`); });
    };

    let asking: Ask | undefined;
    const never = () => new Promise<never>(() => {});

    async function goOnAsking(a: Ask): Promise<void> {
      const gen = fx.gen;
      a.gen = gen;
      const { journalIn } = await import('../../src/claude/journal.js');
      const entries = JSON.parse(JSON.stringify(a.saved)) as JournalEntries;
      const journal = journalIn(entries, () => { if (gen === fx.gen) a.saved = JSON.parse(JSON.stringify(entries)) as JournalEntries; });
      const api = now.bot.api;
      const done = (how: string) => { if (asking === a) asking = undefined; tell(`   (${a.kind} ${a.n} is over: ${how})`); };
      if (a.kind === 'question') {
        const { ask } = await import('../../src/claude/ask.js');
        const { buildAskUserKeyboard } = await import('../../src/claude/ask-user.js');
        const result = await ask(api, journal, {
          sessionKey: String(CHAT), labels: ['yes', 'no'], cancellable: true, takesText: true, expiredNote: 'expired', signal: a.abort.signal,
          post: async (id) => {
            const text = `❓ question ${a.n}`;
            const sent = await api.sendMessage(CHAT, text, { reply_markup: { inline_keyboard: buildAskUserKeyboard(id, [{ label: 'yes' }, { label: 'no' }] as never) } });
            return { chatId: CHAT, messageId: sent.message_id, text };
          },
        });
        if (gen !== fx.gen) return;
        if (result && result !== 'hung-up' && result.typed) got(result.label, 'answer');
        done(result === 'hung-up' ? 'hung up' : result === null ? 'expired' : result.cancelled ? 'cancelled' : `answered ${result.label}`);
        if (result && result !== 'hung-up' && result.cancelled) {
          const { cancelRequest } = await import('../../src/claude/request-queue.js');
          await cancelRequest(String(CHAT));
        }
      } else {
        const { requestSecret } = await import('../../src/claude/secret-request.js');
        const ctx = { chat: { id: CHAT, type: 'private' }, api } as unknown as Context;
        const result = await requestSecret(ctx, String(CHAT), { name: 'KEY', purpose: '', command: 'cat', source: 'paste' }, a.abort.signal, {
          journal,
          runCommand: async (_command, _cwd, secret) => {
            if (gen !== fx.gen) await never();
            used.push({ n: a.n, secret, t: t() });
            tell(`   (command of secret ${a.n} runs with ${secret.slice(0, 30)}… ${secret.length})`);
            await pause(upTo(200));
            if (gen !== fx.gen) await never();
            return { exitCode: 0, signal: null, timedOut: false, output: 'fine' };
          },
        });
        if (gen !== fx.gen) return;
        done(result.message.slice(0, 80));
      }
    }
    const used: { n: number; secret: string; t: number }[] = [];
    let asked = 0;
    const startAsking = (kind: Ask['kind'], prompt: string): void => {
      asking = { kind, n: ++asked, saved: {}, abort: new AbortController(), prompt, gen: fx.gen };
      tell(`Claude opens ${kind} ${asked} during ${prompt.slice(0, 30)}`);
      void fx.als.run(fx.gen, () => goOnAsking(asking!)).catch((err) => problems.push(`asking threw: ${inspect(err).slice(0, 300)}`));
    };

    let lostWith = (): void => {};
    const restartedAt: number[] = [];
    const again = async (graceful: boolean): Promise<void> => {
      restarts++;
      lostWith();
      restartedAt.push(t());
      tell(graceful ? '— restart —' : '— CRASH —');
      if (graceful) {
        crashes = 0;
        const { whenStepsDone } = await import('../../src/claude/journal.js');
        await fx.als.run(fx.gen, async () => {
          now.closing.beginClosing();
          await Promise.race([Promise.all([now.queue.leaveWaiting(), whenStepsDone(2000)]), pause(3000)]);
        });
        await pause(upTo(100));
      } else {
        crashes++;
        crashed = true;
      }
      down = true;
      const since = performance.now() - 2 - upTo(40);
      heldBack.unshift(...unconfirmed.filter((u) => u.at > since).map((u) => u.update));
      unconfirmed.length = 0;
      fx.gen++;
      await fx.als.run(fx.gen, () => restart({
        between: async () => {
          const a = asking;
          if (!a) return;
          if (a.abort.signal.aborted) { asking = undefined; return; }
          void fx.als.run(fx.gen, () => goOnAsking(a)).catch((err) => problems.push(`asking threw: ${inspect(err).slice(0, 300)}`));
          await pause(5);
        },
      }));
      fx.als.run(fx.gen, () => now.queue.armReminders());
      down = false;
      tell(`— back, ${heldBack.length} held —`);
      for (const update of heldBack.splice(0)) hand(update);
    };

    // ── Claude ────────────────────────────────────────────────────────
    let tool = 0;
    let ownSince = 0;
    fx.onOwnStop = () => { setTimeout(() => { fx.ownTurn = false; }, upTo(100)); };
    let calm = false;
    let doing = '';
    async function claude(): Promise<void> {
      while (!over) {
        doing = `loop@${t()}`;
        await pause(15 + upTo(60));
        if (down) continue;
 const handOver = async (during: string): Promise<void> => {
          const id = `tool_${++tool}`;
          const gen = fx.gen;
          log.calls(id);
          doing = `hook ${id}@${t()}`;
          await pause(upTo(30));
          if (down || gen !== fx.gen) { log.ends(id); log.says(`${id} goes on`); return; }
          doing = `import for ${id}@${t()}`;
          const { midTurnHookAnswer } = await import('../../src/claude/mid-turn-messages.js');
          if (down || gen !== fx.gen) { log.ends(id); log.says(`${id} goes on`); return; }
          tell(`  (hook ${id})`);
          const note = fx.als.run(fx.gen, () => midTurnHookAnswer(String(CHAT), CHAT, log.hookBody(id)))?.hookSpecificOutput.additionalContext;
          const texts = note?.split('\n\n').slice(1, -1) ?? [];
          await pause(upTo(80));
          const taken = note !== undefined && chance(0.8);
          log.ends(id, taken ? note : undefined);
          if (taken) for (const text of texts) got(text, `handed during ${during.slice(0, 20)}`);
          await pause(upTo(30));
          log.says(`${id} goes on`);
        };
        const mine = [...fx.ends].find(([, end]) => end.key === String(CHAT));
        for (const [, end] of fx.ends) if (end.key !== String(CHAT) && chance(0.5)) end.answer();
        if (asking && !asking.abort.signal.aborted && !mine && !down) {
          // Its turn was stopped, and Claude cancels the call.
          const a = asking;
          await pause(upTo(60));
          if (!down && asking === a && ![...fx.ends].some(([, end]) => end.key === String(CHAT))) a.abort.abort();
          continue;
        }
        if (!mine) {
          if (fx.ownTurn) {
            if (chance(HANDOVER)) await handOver('own turn');
            else if (t() - ownSince > 150 && chance(0.3)) { fx.ownTurn = false; tell('Claude ends its own turn'); }
          } else if (!calm && chance(OWN)) { fx.ownTurn = true; ownSince = t(); tell('Claude starts a turn of its own'); }
          continue;
        }
        if (asking) continue;
        const [prompt, end] = mine;
        if (prompt.startsWith('/compact') || end.signal.aborted) { if (chance(0.5)) end.answer(); continue; }
        if (chance(HANDOVER)) { await handOver(prompt); continue; }
        if (!calm && chance(ASKS)) { startAsking('question', prompt); continue; }
        if (!calm && chance(SECRETS)) { startAsking('secret', prompt); continue; }
        if (chance(0.4) && fx.ends.get(prompt) === end) end.answer();
      }
    }

    // ── The user ──────────────────────────────────────────────────────
    let n = 0;
    let pos = 0;
    const mark = (kind: string, more: Partial<Mark> = {}, letter = 'm'): Mark => {
      n++;
      const m: Mark = { n, key: `${letter}${n}`, kind, pos: ++pos, want: 'once', ...more };
      if (asking?.kind === 'secret' && letter === 'm') atSecret.push(m);
      marks.set(m.key, m);
      return m;
    };
    const atSecret: Mark[] = [];
    lostWith = () => { for (const m of atSecret.splice(0)) if (m.want === 'once' && !isSeen(m.key) && !onDisk().some((x) => x?.includes(m.key))) { m.want = 'maybe'; m.why = 'restart'; } };
    let collecting = false;
    const inMain = (): Mark[] => [...marks.values()].filter((m) => m.key.startsWith('m'));
    const isSeen = (key: string): boolean => seen.some((s) => s.key === key && s.how !== 'compact');
    /** All that is still to come may be dropped by what the user does now. */
    const mayDrop = (why: string, kept?: Mark): void => {
      for (const m of inMain()) if (m !== kept && m.want === 'once' && !m.aside && !m.collected && !isSeen(m.key)) { m.want = 'maybe'; m.why = why; }
    };
    const open = (data: RegExp): { msg: Msg; data: string; text: string }[] => [...chat.values()].filter((m) => m.by === 'bot' && !m.gone && m.chat === CHAT)
      .flatMap((msg) => msg.kb.filter((b) => data.test(b.data)).map((b) => ({ msg, data: b.data, text: b.text })));
    let taps = 0;
    const tapOn = (data: string, on: number): string => {
      const id = `cb${seed}-${++taps}`;
      hand({
        update_id: 1_000_000 + seed * 1000 + taps,
        callback_query: {
          id, from: { id: CHAT, is_bot: false, first_name: 'u' }, chat_instance: 'x', data,
          message: { message_id: on, date: 0, chat: { id: CHAT, type: 'private', first_name: 'u' }, from: { id: 123456789, is_bot: true, first_name: 'probe' }, text: chat.get(on)?.text ?? '?' },
        },
      });
      return id;
    };
    const toastFor = async (id: string, ms = 700): Promise<string | undefined | null> => {
      const until = performance.now() + ms;
      while (performance.now() < until) {
        const found = toasts.find((x) => x.id === id);
        if (found) return found.text ?? '';
        await pause(5);
      }
      return null;
    };
    const markOf = (messageId: number): Mark | undefined => byMessage.get(messageId);
    const say = (text: string, m: Mark | undefined, extra: Record<string, unknown> = {}, where = CHAT): number => {
      const update = updateFor(text, where, extra);
      if (m) byMessage.set(update.message.message_id, m);
      hand(update);
      return update.message.message_id;
    };
    const file = (caption: string | undefined, kind: Record<string, unknown>) => ({ text: undefined, entities: undefined, ...(caption ? { caption } : {}), ...kind });
    const photo = (id: string) => ({ photo: [{ file_id: id, file_unique_id: id, width: 1, height: 1 }] });
    const doc = (id: string) => ({ document: { file_id: `doc-${id}`, file_unique_id: id, file_name: `${id.replace(/\W/g, '')}.txt`, mime_type: 'text/plain' } });
    const edits: { m: Mark; id: number; at: number; text: string }[] = [];
    const editLater = (m: Mark, id: number, update: object, text: string): void => {
      const at = 20 + upTo(500);
      void pause(at).then(() => {
        edits.push({ m, id, at: t(), text });
        tell(`edit of ${m.key} to "${text}"`);
        hand(update);
      });
    };
    const editOf = (id: number, message: Record<string, unknown>) => ({ update_id: 2_000_000 + seed * 1000 + edits.length + upTo(1e6) * 1000, edited_message: { ...updateFor('').message, entities: undefined, ...message, message_id: id, edit_date: 1 } });

    // A crash as it was being posted leaves one that looks open for good, above the real one.
    // Nor does anybody answer one they have just cancelled.
    let calledOff = 0;
    const secretOpen = () => (asking?.kind === 'secret' && asking.n !== calledOff ? open(/^secret:/).at(-1) : undefined);
    const newSecret = (): string => {
      const id = `hunter${seed}x${secrets.length}`;
      return one([id, `/${id}/+=`, `${id}${'S'.repeat(5000)}`, `sk-${id}`, `/${id}`]);
    };
    /** Claude waits for a secret, and the user sees that. */
    const dealWithSecret = async (): Promise<void> => {
      const s = secretOpen();
      if (!s) return;
      await pause(60 + upTo(200));
      if (secretOpen()?.msg.id !== s.msg.id) return;
      const what = rand();
      if (what < 0.12) { tell('taps Cancel of the secret'); tapOn(s.data, s.msg.id); await pause(200); return; }
      if (what < 0.25) { await cancel(); return; }
      const secret = newSecret();
      const idPart = /hunter\d+x\d+/.exec(secret)![0];
      secrets.push({ text: idPart, whole: secret, t: t() });
      tell(`sends secret ${idPart} (${secret.length})`);
      const extra = chance(0.2) ? FORWARDED : {};
      const send = () => { for (let i = 0; i < secret.length; i += 4096) say(secret.slice(i, i + 4096), undefined, { ...extra, entities: undefined }); };
      send();
      if (chance(0.15)) { tell('  … twice'); send(); }
      if (chance(0.15)) { await cancel(); return; }
      // One that could be a command is asked for once more.
      if (secret === `/${idPart}`) {
        const till = performance.now() + 1500;
        while (performance.now() < till && !(secretOpen() && /looks like a command/.test(secretOpen()!.msg.text)) && secretOpen()) await pause(10);
        if (secretOpen() && /looks like a command/.test(secretOpen()!.msg.text)) { await pause(60); tell('  … once more'); send(); }
      }
      // Until it's over, or asked for again.
      const until = performance.now() + 2500;
      while (performance.now() < until && secretOpen()) {
        await pause(20);
        const still = secretOpen();
        if (still && /restarted just as|doesn't look like/.test(still.msg.text)) return;
      }
      await pause(20);
    };

    async function cancel(): Promise<void> {
      const at = ++pos;
      const before = inMain().filter((m) => m.pos < at && m.kind !== 'btw' && !m.aside && !m.collected && !isSeen(m.key));
      const wasOpen = asking;
      let answered: number | undefined;
      const listen = (text: string): void => { if (/^🛑|^ℹ️ Nothing to cancel/.test(text)) answered ??= t(); };
      onBotText.push(listen);
      tell('/cancel');
      mayDrop('cancel');
      say('/cancel', undefined);
      if (wasOpen?.kind === 'secret') await pause(5);
      const until = performance.now() + 600;
      while (answered === undefined && performance.now() < until) await pause(5);
      onBotText = onBotText.filter((f) => f !== listen);
      if (answered === undefined) { tell('  no answer to /cancel'); return; }
      if (wasOpen?.kind === 'secret') calledOff = wasOpen.n;
      for (const m of before) if (m.branched) m.want = 'maybe'; else if (!isSeen(m.key)) { m.want = 'never'; m.neverFrom = answered; m.why = 'cancel'; }
    }

    const setAside = (m: Mark): void => { m.aside = true; m.free = true; };
    const settleAside = async (m: Mark, id: number, act: 'send' | 'drop' | 'steer' | 'back', on: number): Promise<void> => {
      const data = act === 'back' ? `queued:${id}` : `queued:${act}:${id}`;
      tell(`taps ${data} (${m.key})`);
      if (act === 'steer') { mayDrop('interrupt', m); if (asking?.kind === 'secret') calledOff = asking.n; }
      const toast = await toastFor(tapOn(data, on));
      tell(`  → ${toast}`);
      if (toast === null) { if (m.want === 'once') m.want = 'maybe'; return; }
      if (/^(Taken back|Dropped)/.test(toast)) { if (!isSeen(m.key)) { m.want = 'never'; m.neverFrom = t(); m.why = toast; } }
      if (/^(Sent|Stopping)/.test(toast)) m.aside = false;
    };

    const newThread = async (id: number): Promise<void> => {
      fx.threads.push(id);
      await fx.als.run(fx.gen, async () => { (await import('../../src/claude/session-manager.js')).sessionManager.createSession(`${CHAT}:${id}`, HOME); });
    };
    let threads = 500;
    if (KINDS.includes('button')) {
      fx.topics = true;
      Object.assign(now.bot.botInfo, { has_topics_enabled: true });
      fx.openBranch = async () => {
        const gen = fx.gen;
        const threadId = ++threads;
        await pause(upTo(150));
        if (gen !== fx.gen) await never();
        if (chance(0.15)) return { error: 'Could not open a thread.' };
        await newThread(threadId);
        return { threadId, threadKey: `${CHAT}:${threadId}`, name: 'the branch' };
      };
      now.queue.setBranchOpener(fx.openBranch);
    }
    const kinds: Record<string, () => Promise<void> | void> = {
      text: () => { const m = mark('text'); m.collected = collecting; tell(`"${m.key}"`); say(m.key, m); },
      two: () => { for (let i = 0; i < 2; i++) { const m = mark('text'); m.collected = collecting; tell(`"${m.key}"`); say(m.key, m, { date: Math.floor(Date.now() / 1000) + i * 2 }); } },
      group: () => { const m = mark('group', {}, 'g'); tell(`"${m.key}" in the group`); say(`@probe_bot ${m.key}`, m, {}, GROUP); },
      gnoise: () => { const m = mark('gnoise', { want: 'never', neverFrom: 0, why: 'no mention' }, 'g'); overheard.push(m.key); tell(`noise ${m.key}`); say(`${m.key} lunch?`, undefined, {}, GROUP); },
      gforwards: () => {
        const at = upTo(4);
        const m = mark('gforwards', at === 3 ? { want: 'never', neverFrom: 0, why: 'no mention' } : {}, 'g');
        if (at === 3) overheard.push(m.key);
        const p = (i: number) => (i === at ? '@probe_bot ' : '');
        tell(`group forwards ${m.key}, mention in ${at}`);
        say(`${p(0)}${m.key} what`, m, {}, GROUP); say(`${p(1)}fwd1 of ${m.key}`, undefined, FORWARDED, GROUP); say(`${p(2)}fwd2 of ${m.key}`, undefined, FORWARDED, GROUP);
      },
      glong: () => {
        const at = upTo(3);
        const m = mark('glong', at === 2 ? { want: 'never', neverFrom: 0, why: 'no mention' } : {}, 'g');
        if (at === 2) overheard.push(m.key);
        tell(`group long ${m.key}, mention in ${at}`);
        say(`${at === 0 ? '@probe_bot ' : ''}${m.key} ${'x'.repeat(2100)}`, m, {}, GROUP); say(`${at === 1 ? '@probe_bot ' : ''}tail of ${m.key}`, undefined, {}, GROUP);
      },
      galbum: () => {
        const at = upTo(3);
        const m = mark('galbum', at === 2 ? { want: 'never', neverFrom: 0, why: 'no mention' } : {}, 'g');
        if (at === 2) overheard.push(m.key);
        const cap = (i: number) => (i === at ? { caption: `@probe_bot ${m.key}`, caption_entities: [{ type: 'mention', offset: 0, length: 10 }] } : at === 2 && i === 0 ? { caption: m.key } : {});
        tell(`group album ${m.key}, caption on ${at}`);
        for (const i of [0, 1]) say('', i === 0 ? m : undefined, { ...file(undefined, photo(`${i}${m.key}`)), ...cap(i) }, GROUP);
      },
      gedit: () => {
        const m = mark('gedit', {}, 'g'); tell(`"@bot ${m.key} draft" in the group`);
        const id = say(`@probe_bot ${m.key} draft`, m, {}, GROUP);
        const at = chance(0.5) ? '@probe_bot ' : '';
        // With the mention taken out before the bot got to it, it isn't for the bot any more.
        if (!at) { m.want = 'maybe'; m.why = 'the mention is edited out'; }
        editLater(m, id, { update_id: 2_000_000 + seed * 1000 + upTo(1e6) * 1000, edited_message: { ...updateFor(`${at}${m.key} final`, GROUP).message, message_id: id, edit_date: 1 } }, `${at}${m.key} final`);
      },
      long: () => { const m = mark('long'); m.collected = collecting; tell(`long ${m.key}`); say(`${m.key} ${'x'.repeat(2100)}`, m); say(`tail of ${m.key}`, undefined); },
      forwards: () => { const m = mark('forwards'); m.collected = collecting; tell(`forwards ${m.key}`); say(`${m.key} what`, m); say(`fwd1 of ${m.key}`, undefined, FORWARDED); say(`fwd2 of ${m.key}`, undefined, FORWARDED); },
      edit: () => {
        const m = mark('edit'); m.collected = collecting; tell(`"${m.key} draft"`);
        const id = say(`${m.key} draft`, m);
        editLater(m, id, editOf(id, { text: `${m.key} final` }), `${m.key} final`);
      },
      editcaption: () => {
        const m = mark('editcaption'); m.collected = collecting; tell(`doc "${m.key} draft"`);
        const id = say('', m, file(`${m.key} draft`, doc(m.key)));
        editLater(m, id, editOf(id, file(`${m.key} final`, doc(m.key))), `${m.key} final`);
      },
      command: () => { tell('/effort'); say('/effort', undefined); },
      refocus: () => { const m = mark('refocus'); tell(`/refocus ${m.key}`); say(`/refocus ${m.key}`, m); },
      steer: () => { mayDrop('steer'); if (asking?.kind === 'secret') calledOff = asking.n; const m = mark('steer'); tell(`/steer ${m.key}`); say(`/steer ${m.key}`, m); },
      steerlong: () => { mayDrop('steer'); if (asking?.kind === 'secret') calledOff = asking.n; const m = mark('steerlong'); tell(`/steer long ${m.key}`); say(`/steer ${m.key} ${'x'.repeat(2100)}`, m); say(`tail of ${m.key}`, undefined); },
      photo: () => { const m = mark('photo'); m.collected = collecting; tell(`photo ${m.key}`); say('', m, file(m.key, photo(m.key))); },
      voice: () => { const m = mark('voice'); m.collected = collecting; tell(`voice ${m.key}`); say('', m, file(undefined, { voice: { file_id: `voice-${m.key}`, file_unique_id: m.key, duration: 1, mime_type: 'audio/ogg' } })); },
      album: () => { const m = mark('album'); m.collected = collecting; tell(`album ${m.key}`); say('', undefined, file(undefined, photo(`a${m.key}`))); say('', m, file(m.key, photo(`b${m.key}`))); },
      suggestion: async () => {
        const m = mark('suggestion');
        const { storeSuggestion } = await fx.als.run(fx.gen, () => import('../../src/claude/pending-suggestions.js'));
        const id = fx.als.run(fx.gen, () => storeSuggestion(String(CHAT), m.key));
        const on = fx.nextId++;
        chat.set(on, { id: on, chat: CHAT, text: 'an answer', kb: [{ text: `💡 ${m.key}`, data: `sgt:${id}` }], gone: false, t: t(), by: 'bot' });
        byMessage.set(on, m);
        tell(`taps 💡 ${m.key}`);
        tapOn(`sgt:${id}`, on);
        if (chance(0.25)) { await pause(upTo(60)); tell('  … again'); tapOn(`sgt:${id}`, on); }
      },
      spinoff: async () => {
        const m = mark('spinoff', { free: true }, 's');
        await newThread(100 + m.n);
        tell(`/spinoff ${m.key}`);
        const update = updateFor(`/spinoff ${m.key}`);
        void fx.als.run(fx.gen, () => now.queue.replayIntoThread(update as never, 100 + m.n, {
          text: `/compact focus on ${m.key}`, entities: [{ type: 'bot_command', offset: 0, length: 8 }],
        }, { text: m.key, entities: [], message_id: fx.nextId++ })).catch((err: unknown) => problems.push(`spinoff threw ${inspect(err).slice(0, 200)}`));
      },
      cancel,
      btw: () => { const m = mark('btw', { free: true, want: 'once' }); tell(`/btw ${m.key}`); say(`/btw ${m.key}?`, m); },
      later: () => { const m = mark('later'); setAside(m); tell(`/later ${m.key}`); say(`/later ${m.key}`, m); },
      aside: async () => {
        // Something that's set aside, by whichever button is there.
        const options = open(/^queued:(?:(?:send|drop|steer):)?\d+$/).filter(({ data }) => { const m = markOf(Number(/\d+$/.exec(data)![0])); return m?.aside; });
        if (options.length === 0) return;
        const { msg, data } = one(options);
        const id = Number(/\d+$/.exec(data)![0]);
        const act = /send/.test(data) ? 'send' : /drop/.test(data) ? 'drop' : /steer/.test(data) ? 'steer' : 'back';
        await settleAside(markOf(id)!, id, act, msg.id);
        alsoTheOthers(markOf(id)!);
      },
      button: async () => {
        // A button on a message that waits.
        const options = open(/^queued:/).filter(({ data }) => { const m = markOf(Number(/\d+$/.exec(data)![0])); return m && !m.aside; });
        if (options.length === 0) return;
        const { msg, data } = one(options);
        const id = Number(/\d+$/.exec(data)![0]);
        const m = markOf(id)!;
        const act = /^queued:(?:(\w+):)?\d+$/.exec(data)![1] ?? 'back';
        tell(`taps ${data} (${m.key})`);
        if (act === 'steer') { mayDrop('interrupt', m); if (asking?.kind === 'secret') calledOff = asking.n; }
        if (act === 'branch') m.branched = true;
        if (act === 'btw' || act === 'branch' || act === 'park') m.free = true;
        const toast = await toastFor(tapOn(data, msg.id));
        tell(`  → ${toast}`);
        if (act === 'park') { if (toast === 'Set aside.' || toast === null) m.aside = true; else m.free = false; }
        if (act === 'back' && toast === null && m.want === 'once') m.want = 'maybe';
        if (act === 'back' && toast?.startsWith('Taken back') && !isSeen(m.key)) { m.want = 'never'; m.neverFrom = t(); m.why = toast; }
        alsoTheOthers(m);
      },
      collect: async () => {
        if (collecting) {
          // Send, or now and then Discard.
          const send = chance(0.8) && inMain().some((m) => m.collected);
          const until = performance.now() + 3000;
          const mine = inMain().filter((m) => m.collected);
          let tapped = false;
          for (;;) {
            const button = open(send ? /^collect:send/ : /^collect:discard/).at(-1);
            if (button) {
              const at = ++pos;
              tell(`taps ${button.text}`);
              tapOn(button.data, button.msg.id);
              if (send && !tapped) for (const m of mine) { m.pos = at - 1 + m.n / 1000; }
              tapped = true;
              if (chance(0.5) && !crashed) {
                collecting = false;
                const m = mark('text'); tell(`"${m.key}" right behind`); say(m.key, m);
              }
              const t1 = performance.now() + 600;
              let ok = false;
              while (performance.now() < t1 && !ok) {
                ok = [...chat.values()].some((c) => c.id === button.msg.id && /^(📤 Sent|🗑 (Discarded|Stopped))/.test(c.text));
                await pause(10);
              }
              if (ok || (mine.length > 0 && mine.every((m) => isSeen(m.key)))) break;
              tell('  … not taken');
            }
            if (performance.now() > until) { tell('  no way to end the collection'); break; }
            await pause(50);
          }
          collecting = false;
          for (const m of mine) { m.collected = false; if (send) m.sentWith = mine; if (!send) { m.want = 'never'; m.neverFrom = t(); m.why = 'discarded'; } }
          return;
        }
        if (chance(0.5)) { tell('/collect'); say('/collect', undefined); } else { const m = mark('collect'); m.collected = true; tell(`/collect ${m.key}`); say(`/collect ${m.key}`, m); }
        collecting = true;
      },
    };

    const working = claude();
    const weights = KINDS;
    for (let i = 0; i < ITEMS; i++) {
      if (secretOpen()) await dealWithSecret();
      const kind = one(weights);
      const collectable = ['text', 'two', 'long', 'forwards', 'photo', 'voice', 'album', 'edit', 'editcaption'].includes(kind);
      if (secretOpen() && (collectable || kind === 'cancel')) { i--; await pause(20); if (t() > 40_000) break; continue; }
      await kinds[kind]!();
      await pause(110 + (chance(0.2) ? upTo(500) : upTo(60)));
      if (chance(RESTARTS)) {
        await again(crashes >= 2 || !chance(CRASHES));
        await pause(chance(0.4) ? upTo(40) : 100 + upTo(200));
      }
    }

    // ── Until all is dealt with ───────────────────────────────────────
    tell('… and waits');
    if (collecting) await kinds.collect!();
    calm = true;
    const missing = (): Mark[] => [...marks.values()].filter((m) => m.want === 'once' && !isSeen(m.key) && !takenOut.some((x) => x.key === m.key) && !used.some((u) => keysIn(u.secret).includes(m.key)));
    const deadline = performance.now() + 14_000;
    let quietSince = performance.now();
    while (performance.now() < deadline) {
      const s = secretOpen();
      if (s) { tell('taps Cancel of the secret'); tapOn(s.data, s.msg.id); await pause(150); }
      const q = open(/^q:/)[0];
      if (q && asking) { tell('taps yes'); tapOn(q.data, q.msg.id); await pause(100); }
      const aside = open(/^queued:send:/).filter(({ data }) => markOf(Number(/\d+$/.exec(data)![0]))?.aside)[0];
      if (aside) { const id = Number(/\d+$/.exec(aside.data)![0]); await settleAside(markOf(id)!, id, 'send', aside.msg.id); }
      const busy = missing().length > 0 || asking || fx.ends.size > 0 || onDisk().length > 0 || fx.ownTurn;
      if (busy) quietSince = performance.now();
      if (performance.now() - quietSince > 700) break;
      await pause(25);
    }
    if (missing().length > 0) {
      const q = await fx.als.run(fx.gen, () => import('../../src/claude/request-queue.js'));
      const h = await fx.als.run(fx.gen, () => import('../../src/claude/monitor-relay.js'));
      const j = await fx.als.run(fx.gen, () => import('../../src/bot/inbox.js'));
      const key = String(CHAT);
      problems.push(`STUCK: claude ${doing} now ${t()}, work ${now.queue.pendingWork(key as never)}, processing ${q.isProcessing(key)}, coming ${q.isTurnComing(key)}, own ${fx.ownTurn} ${h.hasSelfStartedTurn(key)}, ends ${JSON.stringify([...fx.ends.keys()].map((x) => x.slice(0, 30)))}, asking ${asking?.kind}, closing ${now.closing.isClosing()}`);
      problems.push(`ITEMS: ${JSON.stringify(j.waitingItems().map((x) => ({ key: x.key, inLine: x.inLine, started: x.started, turn: x.turn && { prompt: x.turn.prompt.slice(0, 20), done: x.turn.done } })))}`);
      problems.push(`CALLS: ${calls.slice(-60).join(' || ')}`);
    }
    over = true;
    await working;
    await pause(150);

    // ── Is it as it should be? ────────────────────────────────────────
    const counted = seen.filter((s) => s.how !== 'compact');
    for (const u of used) for (const key of keysIn(u.secret)) if (marks.has(key)) marks.get(key)!.want = 'maybe';
    for (const { key, t: at } of takenOut) {
      const m = marks.get(key)!;
      if (!counted.some((s) => s.key === key)) m.want = 'maybe';
      const told = [...chat.values()].filter((c) => c.by === 'bot' && /took that message out of the chat|took what you sent while I was restarting|I restarted just as your message came in|deleted what you sent without using it/.test(c.text));
      if (told.length === 0 && !used.some((u) => u.secret.includes(key))) problems.push(`${key} was taken out of the chat at ${at} without a word`);
    }
    for (const m of marks.values()) {
      const mine = counted.filter((s) => s.key === m.key);
      if (mine.length > 1 && !(m.kind === 'forwards' && mine[0]!.how === 'answer' && mine.length === 2)) problems.push(`${m.key} (${m.kind}) reached Claude ${mine.length} times: ${mine.map((s) => `${s.how}@${s.t}`).join(', ')}`);
      if (m.want === 'once' && mine.length === 0) problems.push(`${m.key} (${m.kind}) never reached Claude${m.aside ? ' [aside]' : ''}`);
      if (m.want === 'never' && mine.some((s) => s.t > m.neverFrom! + (s.how.startsWith('handed') ? 120 : s.how.startsWith('answer') ? 700 : 1))) problems.push(`${m.key} (${m.kind}) reached Claude at ${mine[0]!.t}, after "${m.why}" at ${m.neverFrom}`);
      const text = mine[0]?.text ?? '';
      if (mine.length > 0) {
        if (m.kind === 'forwards' && mine[0]!.how !== 'answer' && !(text.includes(`fwd1 of ${m.key}`) && text.includes(`fwd2 of ${m.key}`))) problems.push(`${m.key}: not all of the forwards: ${text.slice(0, 200)}`);
        if (m.key.startsWith('g') && mine.some((s) => s.text.includes('@probe_bot'))) problems.push(`${m.key}: with the mention: ${text.slice(0, 200)}`);
        if (m.kind === 'gforwards' && !(text.includes(`fwd1 of ${m.key}`) && text.includes(`fwd2 of ${m.key}`))) problems.push(`${m.key}: not all of the forwards: ${text.slice(0, 200)}`);
        if (/long$/.test(m.kind) && !text.includes(`tail of ${m.key}`)) problems.push(`${m.key}: without its tail`);
        if (['text', 'steer', 'suggestion', 'later', 'group'].includes(m.kind) && !text.startsWith('User sent') && text !== m.key) problems.push(`${m.key}: came as "${text.slice(0, 80)}"`);
      }
    }
    for (const e of edits) {
      const mine = counted.find((s) => s.key === e.m.key);
      if (mine && mine.text.includes(`${e.m.key} draft`) && mine.t > e.at + 1500 && !restartedAt.some((at) => at > e.at && at < mine.t)) problems.push(`edit of ${e.m.key} ignored: edited at ${e.at}, reached Claude at ${mine.t} (${mine.how})`);
    }
    for (const m of marks.values()) {
      if (m.kind !== 'spinoff') continue;
      const all = seen.filter((s) => s.key === m.key);
      if (all[0]?.how !== 'compact' || all.length !== 2) problems.push(`${m.key} (spinoff): ${all.map((s) => `${s.how}@${s.t}`).join(', ')}`);
    }
    let last: Mark | undefined;
    for (const s of counted.filter((x) => /^(prompt|handed|answer)/.test(x.how) && x.key.startsWith('m'))) {
      const m = marks.get(s.key);
      if (!m || m.free || s.how === 'answer') continue;
      if (last && m.pos < last.pos) problems.push(`${m.key} (${m.kind}) reached Claude after ${last.key} (${last.kind}), which was sent later`);
      if (!last || m.pos > last.pos) last = m;
    }
    let lastG: Mark | undefined;
    for (const s of counted.filter((x) => x.how === 'group')) {
      const m = marks.get(s.key);
      if (!m) continue;
      if (lastG && m.pos < lastG.pos) problems.push(`${m.key} (${m.kind}) reached Claude after ${lastG.key} (${lastG.kind}), which was sent later`);
      if (!lastG || m.pos > lastG.pos) lastG = m;
    }
    if (onDisk().length > 0) problems.push(`left on disk: ${JSON.stringify(onDisk().map((x) => x?.slice(0, 40)))}`);
    if (!crashed) {
      for (const c of chat.values()) if (!c.gone && c.kb.some((b) => /^secret:/.test(b.data)) && FAILS === 0) problems.push(`#${c.id} still looks like an open request for a secret`);
      for (const c of chat.values()) {
        if (c.by === 'bot' && !c.gone && /^(⏳ (Queued|💭)|⚡ Stopping|🎤 Transcribing)/.test(c.text) && FAILS === 0) problems.push(`#${c.id} (${c.t}) still says "${c.text.slice(0, 60)}": ${calls.filter((x) => x.includes(`#${c.id} `)).join(' | ').slice(0, 900)}`);
      }
    }
    for (const c of chat.values()) if (c.by === 'bot' && !c.text.startsWith('🔐') && /interrupted while running|❌|No active session|crashed a few|I was gone/.test(c.text)) problems.push(`the chat says: ${c.text.slice(0, 200)}`);
    for (const l of logs) for (const s of secrets) if (l.includes(s.text)) problems.push(`secret in the log: ${l.slice(0, 200)}`);
    for (const l of logs) if (/THREW/.test(l) && FAILS === 0) problems.push(l.slice(0, 300));
    for (const s of secrets) {
      const uses = used.filter((u) => new RegExp(`${s.text}(?!\\d)`).test(u.secret));
      if (uses.length > 1) problems.push(`secret ${s.text} was used ${uses.length} times`);
      if (uses.some((u) => u.secret !== s.whole)) problems.push(`secret ${s.text} got there as ${uses[0]!.secret.length} of ${s.whole.length}`);
    }

    const summary = `seed ${seed}: ${marks.size} sent, ${counted.length} seen, ${restarts} restarts, ${secrets.length} secrets, ${used.length} used, ${t()} ms`;
    fs.appendFileSync(OUT, `${problems.length > 0 ? 'BAD ' : 'ok  '}${summary}\n`);
    if (problems.length > 0 || process.env.RANDOM_STORY) {
      fs.appendFileSync(OUT, [...[...new Set(problems)].map((p) => `  !! ${p}`), ...story.map((s) => `     ${s}`), ''].join('\n'));
      if (process.env.RANDOM_LOGS) fs.appendFileSync(OUT, logs.map((l) => `       | ${l.slice(0, 300)}`).join('\n') + '\n');
    }
    expect(problems).toEqual([]);
  }, 60_000);
});
