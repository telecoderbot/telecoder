import * as http from 'http';
import { randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import type { AgentOptions } from '../providers/types.js';
import { legacyEnv } from '../utils/legacy-env.js';
import { memoryJournal, type Journal } from './journal.js';
import { forgetRequest, journalOf } from './open-requests.js';

/**
 * Loopback HTTP server used by:
 *  - hook commands spawned by an interactive `claude` process under PtyProvider,
 *    which POST hook payloads (PreToolUse / PostToolUse / Stop / …) here so the
 *    main bot can drive its verbose UI off them.
 *  - the standalone MCP subprocess (bin/mcp-server.ts), which routes tools that
 *    need Telegram-side context (send_file, ask_user, set_topic, …) through here.
 *
 * Under a launcher the server isn't in this process but in the Claude host
 * (host/claude-host.ts), whose address stays the same when the bot restarts. It
 * hands the requests on, and handleIpcRequest below answers them either way.
 *
 * The server is bound to 127.0.0.1 only. Port is auto-picked at startup unless
 * TELECODER_IPC_PORT is set, and surfaced via getIpcPort() / getIpcUrl() so the
 * spawned subprocesses can be told where to reach us.
 *
 * Loopback is not the same as private: any local user can connect, and the
 * claude session id that routes a call is in `ps` (it is a `claude` argument).
 * So every request must carry this process's random token in the
 * X-TeleCoder-Token header, or it is turned away with a 401. The token reaches
 * the hooks and the MCP subprocess through the pty's environment
 * (TELECODER_IPC_TOKEN), never through process arguments.
 *
 * Dispatch model: producers POST to /<category>/<name> (e.g. /hook/preToolUse,
 * /mcp/send_file). The category/name combo is the handler key. Handlers register
 * themselves at module load via registerIpcHandler — keeping the wiring close to
 * the producer rather than centralized here.
 */

export interface ActiveTurn {
  /** The bot's session key (chatId or chatId:threadId). */
  sessionKey: string;
  /** AgentOptions for the in-flight turn; drives the bot's verbose UI callbacks. */
  options: AgentOptions;
  /**
   * Invoked when claude's Stop hook fires. PtyProvider sets this so the hook
   * handler in this module can trigger end-of-turn resolution without needing
   * to know about pty internals.
   */
  onClaudeStop?: () => void;
  /**
   * Called on PreToolUse, and on PostToolUse/Failure, with the id of the call.
   * PtyProvider uses this to refuse the idle-fallback end-of-turn while a tool
   * is still in flight (e.g. telecoder_ask_user can block for minutes waiting on
   * a button tap; otherwise we'd resolve the turn long before the tool returns).
   * `onToolStart` says whether the call is new: one that was waiting for an
   * answer when the bot restarted comes in again. `onToolEnd` says when it
   * started, for dating one that went to the background partway through.
   */
  onToolStart?: (callId: string) => boolean;
  onToolEnd?: (callId: string) => number | undefined;
  /**
   * A turn claude started itself, to answer a background task that reported
   * back after TeleCoder's turn ended. Nothing streams it: the monitor relay
   * posts what it writes onto the background card.
   */
  selfStarted?: boolean;
}

const activeTurns = new Map<string, ActiveTurn>();

export function registerActiveTurn(claudeSessionId: string, turn: ActiveTurn): void {
  activeTurns.set(claudeSessionId, turn);
}

export function unregisterActiveTurn(claudeSessionId: string): void {
  activeTurns.delete(claudeSessionId);
}

export function getActiveTurn(claudeSessionId: string): ActiveTurn | undefined {
  return activeTurns.get(claudeSessionId);
}

/**
 * The chat each claude session belongs to, for the MCP tools it calls between
 * TeleCoder's turns. Claude Code starts a turn of its own when a background
 * task reports back, and a tool called in it — a question for the user, a
 * file to send — has no turn of TeleCoder's to run in. Kept for as long as the
 * session's claude runs.
 */
const sessionChats = new Map<string, ActiveTurn>();

/** Record `telegramCtx`'s chat as `sessionKey`'s, for its claude to reach between turns. */
export function registerSessionChat(claudeSessionId: string, sessionKey: string, telegramCtx: unknown): void {
  sessionChats.set(claudeSessionId, { sessionKey, options: { telegramCtx }, selfStarted: true });
}

export function unregisterSessionChat(claudeSessionId: string): void {
  sessionChats.delete(claudeSessionId);
}

/**
 * The sessions a claude has moved on to, each mapped to the id it was started
 * with. Claude Code's own /clear, /resume and /branch put the running process
 * on another session (session-switch.ts), and from then on its hooks carry the
 * new id, while the turn and the chat stay registered under the first one, as
 * the MCP subprocess goes on sending it.
 *
 * A session left behind keeps its entry until the claude exits: a background
 * agent started there must still meet the permission gate. A registration
 * under an id of its own always wins over an alias, so another claude that
 * resumes a session this one left is not mistaken for it.
 */
const sessionAliases = new Map<string, string>();

/** Route hooks that carry `claudeSessionId` to what is registered under `startedAs`. */
export function aliasSession(claudeSessionId: string, startedAs: string): void {
  if (claudeSessionId === startedAs) sessionAliases.delete(claudeSessionId);
  else sessionAliases.set(claudeSessionId, startedAs);
}

/** The sessions the claude started as `startedAs` has moved on to so far. */
export function sessionAliasesOf(startedAs: string): string[] {
  return [...sessionAliases].filter(([, target]) => target === startedAs).map(([alias]) => alias);
}

/** Drop every alias of the claude started as `startedAs`: it has exited. */
export function forgetSessionAliases(startedAs: string): void {
  for (const [alias, target] of sessionAliases) {
    if (target === startedAs) sessionAliases.delete(alias);
  }
}

/** The turn, or failing that the chat, a call that names `sessionId` belongs to. */
function findTurn(sessionId: string, betweenTurns: boolean): ActiveTurn | undefined {
  const registeredAs = (id: string) => activeTurns.get(id) ?? (betweenTurns ? sessionChats.get(id) : undefined);
  const alias = sessionAliases.get(sessionId);
  return registeredAs(sessionId) ?? (alias ? registeredAs(alias) : undefined);
}

/**
 * What an MCP tool is told when there is no chat to run it in. The bare ack a
 * hook gets has no message, and a tool result made of it was an empty text
 * block, which the MCP SDK rejects with a schema dump naming nothing.
 */
const NO_CHAT_MESSAGE =
  "TeleCoder didn't do this: it has no Telegram chat on record for this Claude Code session. "
  + 'Put what you needed from the user in your reply instead.';

/**
 * `signal` aborts when the caller hangs up before the answer is sent: the MCP
 * subprocess drops a tool call claude has cancelled, and dies with its pty.
 * A handler that holds something open for the call, like a request the user
 * hasn't answered yet, can stop waiting on it then.
 *
 * `journal` is the call's own. A call not answered yet when the bot restarts
 * comes in again, and its handler runs again from the top (journal.ts).
 */
export type IpcHandler = (
  turn: ActiveTurn,
  body: Record<string, unknown>,
  signal: AbortSignal,
  journal: Journal,
) => Promise<unknown> | unknown;

export interface IpcHandlerOptions {
  /**
   * Run in the session's chat when no turn of TeleCoder's is running, as an
   * MCP tool does. On for /mcp/* routes; a hook opts in when skipping it
   * between turns would leave something unguarded.
   */
  betweenTurns?: boolean;
  /**
   * The reply when there is neither a turn nor a chat to run in. Without it a
   * hook gets a bare ack and a tool gets NO_CHAT_MESSAGE.
   */
  noTurn?: (body: Record<string, unknown>) => unknown;
  /**
   * Find the turn by the claude the hook ran in (the id that claude was
   * started with, in the IPC_STARTED_AS_HEADER) and not by the session the
   * payload names. For the one hook that reports a session the bot has not
   * heard of yet: SessionStart.
   */
  byClaude?: boolean;
  /** Having no turn is ordinary for this route, and not worth a log line. */
  quietWithoutTurn?: boolean;
}

interface RegisteredHandler extends IpcHandlerOptions {
  fn: IpcHandler;
}

const handlers = new Map<string, RegisteredHandler>();

export function registerIpcHandler(path: string, fn: IpcHandler, options: IpcHandlerOptions = {}): void {
  if (handlers.has(path)) {
    console.warn(`[IPC] Replacing existing handler for ${path}`);
  }
  handlers.set(path, { fn, ...options });
}

/** The env var a child reads the IPC token from. */
export const IPC_TOKEN_ENV = 'TELECODER_IPC_TOKEN';
/** The header every IPC request carries it in. */
export const IPC_TOKEN_HEADER = 'X-TeleCoder-Token';

/**
 * The env var a pty carries the session id it was started with in, and the
 * header its hooks send it in. Unlike the `session_id` of a hook's payload it
 * stays what it was when Claude Code moves the process to another session.
 */
export const IPC_STARTED_AS_ENV = 'TELECODER_CLAUDE_SESSION_ID';
export const IPC_STARTED_AS_HEADER = 'X-TeleCoder-Session-Id';

/** Made once per bot process, unless the Claude host has one for this bot. */
let ipcToken = randomBytes(32).toString('hex');

/** The token to hand a child that calls this server, in its environment only. */
export function getIpcToken(): string {
  return ipcToken;
}

/** Constant-time check of a request's token header. */
function hasValidToken(req: http.IncomingMessage): boolean {
  const presented = req.headers[IPC_TOKEN_HEADER.toLowerCase()];
  if (typeof presented !== 'string') return false;
  const given = Buffer.from(presented);
  const expected = Buffer.from(ipcToken);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

let ipcPort: number | null = null;
let ipcServerInstance: http.Server | null = null;

export function getIpcPort(): number {
  if (ipcPort === null) {
    throw new Error('IPC server has not started yet — call startIpcServer() first');
  }
  return ipcPort;
}

/** The claudes reach this bot at the Claude host's address, with the token it made for the bot. */
export function setIpcAddress(port: number, token: string): void {
  ipcPort = port;
  ipcToken = token;
}

export function getIpcUrl(): string {
  return `http://127.0.0.1:${getIpcPort()}`;
}

function extractSessionId(
  body: Record<string, unknown>,
  headers: http.IncomingHttpHeaders,
  byClaude = false,
): string | undefined {
  // Claude's hook payloads use snake_case `session_id`. MCP bridge calls pass
  // it explicitly in the same field for consistency.
  const fromBody = typeof body.session_id === 'string' && body.session_id ? body.session_id : undefined;
  const header = headers[IPC_STARTED_AS_HEADER.toLowerCase()];
  const fromHeader = typeof header === 'string' && header ? header : undefined;
  return byClaude ? fromHeader ?? fromBody : fromBody ?? fromHeader;
}

/**
 * Answer one call of a hook or an MCP tool. `headers` are the request's, names
 * in lower case; its token has been checked by whoever took the call. The answer
 * is `unclaimed` when there was no chat to run it in, though there may have been
 * before a restart, with something open in it.
 */
export async function handleIpcRequest(
  path: string,
  headers: http.IncomingHttpHeaders,
  body: string,
  signal: AbortSignal,
  journal: Journal = memoryJournal(),
): Promise<{ status: number; body: unknown; unclaimed?: true }> {
  let payload: Record<string, unknown>;
  try {
    payload = body ? JSON.parse(body) : {};
  } catch {
    return { status: 400, body: { error: 'invalid JSON body' } };
  }

  const registered = handlers.get(path);
  if (!registered) {
    // 404 is intentional — callers can probe for endpoint availability.
    // Hooks ignore body so this won't block claude either way.
    console.warn(`[IPC] No handler for ${path}`);
    return { status: 404, body: { error: 'no handler', path } };
  }

  // An MCP tool called outside TeleCoder's turns runs in the session's
  // chat, and so does a hook that asks to (the permission gate, which a
  // background agent or a turn claude started itself must not skip).
  // Other hooks drive a turn's own UI, and outside one they go on being
  // acked and ignored.
  const isTool = path.startsWith('/mcp/');
  const betweenTurns = registered.betweenTurns ?? isTool;
  const sessionId = extractSessionId(payload, headers, registered.byClaude);
  const turn = sessionId ? findTurn(sessionId, betweenTurns) : undefined;
  if (!turn) {
    // Don't fail a hook — hooks that fail noisily can block claude. Just
    // log and ack, unless the route says what no turn means for it. A
    // tool is told what didn't happen.
    if (!registered.quietWithoutTurn) {
      console.warn(`[IPC] ${path} received with no active turn (sessionId=${sessionId ?? 'missing'})`);
    }
    const reply = registered.noTurn
      ? registered.noTurn(payload)
      : isTool ? { success: false, message: NO_CHAT_MESSAGE } : { ok: true, ignored: true };
    return { status: 200, body: reply, unclaimed: true };
  }

  try {
    return { status: 200, body: (await registered.fn(turn, payload, signal, journal)) ?? { ok: true } };
  } catch (err) {
    console.error(`[IPC] Handler ${path} threw:`, err);
    return { status: 500, body: { error: err instanceof Error ? err.message : String(err) } };
  }
}

export async function startIpcServer(): Promise<{ port: number }> {
  if (ipcServerInstance) return { port: getIpcPort() };

  const server = http.createServer((req, res) => {
    if (!hasValidToken(req)) {
      // Not logged with the session id or path: neither came from anyone we
      // trust, and a log line per probe is a log anyone local can fill.
      req.resume();
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'method not allowed' }));
      return;
    }

    let body = '';
    req.on('data', chunk => { body += chunk.toString(); });
    req.on('end', async () => {
      const hangUp = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) hangUp.abort();
      });
      const path = (req.url || '/').split('?')[0];
      // This one can't come in again: claude ends with the bot. The journal is
      // for closing what it asked, should that happen (startup/open-questions.ts).
      const id = randomUUID();
      const reply = await handleIpcRequest(path, req.headers, body, hangUp.signal, journalOf(id, path));
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.body));
      forgetRequest(id);
    });
  });

  // Long-poll friendly: telecoder_ask_user can hold a request open for as long
  // as QUESTION_TIMEOUT_MINUTES waiting on a user button tap, and Node's
  // default requestTimeout (5 min in Node 18+) would otherwise kill the
  // connection mid-wait. This
  // server is bound to 127.0.0.1 only, so disabling the cap doesn't expose
  // anything to the network.
  server.requestTimeout = 0;
  server.headersTimeout = 0;

  const pinnedPort = legacyEnv('IPC_PORT');
  const envPort = pinnedPort ? parseInt(pinnedPort, 10) : 0;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(envPort, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        ipcPort = addr.port;
        console.log(`[IPC] Listening on http://127.0.0.1:${addr.port}`);
        resolve();
      } else {
        reject(new Error('Failed to determine IPC port from server.address()'));
      }
    });
  });

  ipcServerInstance = server;
  return { port: getIpcPort() };
}
