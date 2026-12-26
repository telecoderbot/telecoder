/**
 * Going on with the turns that were under way when the bot went down.
 *
 * They are in the inbox, each with the journal of what it has done (bot/turns.ts).
 * Running one again brings it back to where it was: following Claude as it works,
 * waiting for an answer, or halfway through posting a reply. All that is special
 * about a turn from before a restart is in here: how it gets started again, and
 * when it doesn't.
 */

import { Context, type Bot } from 'grammy';
import { buildSyntheticCtx } from '../claude/synthetic-ctx.js';
import { turnWithClaude } from '../claude/sent-turn.js';
import { countTry, journalOfTurn, settle, waitingItems, type InboxItem, type StoredTurn } from '../bot/inbox.js';
import { askAboutLeftOver, follow, takeDownAck, waitInLine, whyLeftOver } from '../bot/middleware/queued-messages.js';
import { carryOut, giveUp, wasCutOff, whenBack } from '../bot/turns.js';
import { sanitizeError } from '../utils/sanitize.js';
import { allowedChatIds } from './shared.js';
import { parseSessionKey } from '../utils/session-key.js';

/** How long a turn gets to be back where it was. It takes a few reads of the disk. */
const BACK_WITHIN_MS = 5_000;

type TurnItem = InboxItem & { turn: StoredTurn };

/**
 * Called once at startup, when the claudes that kept running are taken over and
 * the chats are back in their conversations. Resolves when the turns are back
 * where they were, so that what Claude asks next in one finds it. The chats that
 * heard their turn was cut off go in `notified`.
 */
export async function carryOnTurns(bot: Bot, notified: Set<string>): Promise<void> {
  const turns = waitingItems().filter((item): item is TurnItem => item.turn !== undefined);
  if (turns.length === 0) return;
  console.log(`[Turns] ${turns.length} from before the restart to go on with`);
  await Promise.all(turns.map((item) => carryOn(bot, item)));
  for (const { sessionKey } of turns) {
    if (await wasCutOff(sessionKey)) notified.add(sessionKey);
  }
}

async function carryOn(bot: Bot, item: TurnItem): Promise<void> {
  const { turn, sessionKey } = item;
  const ctx = contextOf(bot, item);
  const allowed = allowedChatIds().has(parseSessionKey(sessionKey).chatId);
  const leftOver = allowed ? whyLeftOver(item) : 'not-allowed';
  if (leftOver) {
    console.log(`[Turns] ${sessionKey}: not going on with a turn from before the restart: ${leftOver}`);
    // What Claude had isn't sent twice, and a schedule sends its own again.
    if (leftOver === 'not-allowed' || turn.scheduled || turnWithClaude(journalOfTurn(item, turn))) {
      void takeDownAck(bot.api, item);
      settle(item);
    } else {
      askAboutLeftOver(item, leftOver);
    }
    await giveUp(ctx, item, turn, allowed).catch((err) => logFailure(item, err));
    return;
  }

  countTry(item);
  void takeDownAck(bot.api, item);
  const wasRunning = item.started;
  const back = whenBack(item);
  // In the request queue at once, so the turns of a chat go in the order they were in.
  const over = carryOut(ctx, item, turn);
  const seeThrough = async (): Promise<void> => {
    await over;
    await follow(item);
  };
  // At the front of the chat's line too, so what comes in waits behind it, as it
  // would have. A schedule's turn never was in there.
  void Promise.resolve(turn.scheduled ? seeThrough() : waitInLine(ctx, seeThrough))
    .catch((err) => logFailure(item, err))
    .finally(() => settle(item));
  // One that was waiting for another to end does so again.
  if (wasRunning) await Promise.race([back, new Promise((resolve) => setTimeout(resolve, BACK_WITHIN_MS).unref())]);
}

/** The context the turn was started in, made again. */
function contextOf(bot: Bot, { sessionKey, update, turn }: TurnItem): Context {
  return turn.scheduled
    ? buildSyntheticCtx({ api: bot.api, sessionKey, syntheticText: turn.prompt })
    : new Context(update, bot.api, bot.botInfo);
}

function logFailure({ sessionKey }: InboxItem, err: unknown): void {
  console.error(`[Turns] ${sessionKey}: going on with a turn from before the restart failed:`, sanitizeError(err));
}
