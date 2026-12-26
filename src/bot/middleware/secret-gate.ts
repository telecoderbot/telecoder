/**
 * Holds a text while nobody can tell whether it's a secret.
 *
 * The answer to a request for a secret is told from other messages by having been
 * sent after it (claude/secret-request.ts). But the request is in the chat a moment
 * before the bot hears from Telegram that it is, and under what id. That moment is
 * longer when the answer gets lost, and the request is sent again. A text that comes
 * in then waits here until the bot knows. So all that is registered behind this can
 * tell, whether it gathers messages, keeps them or gives them to Claude.
 *
 * What the same person sends and taps behind it waits as well, to stay behind it.
 */

import type { Context, MiddlewareFn } from 'grammy';
import { secretInDoubt } from '../../claude/secret-request.js';
import { getSessionKeyFromCtx } from '../../utils/session-key.js';
import { judgeSecretAgain } from '../inbox.js';
import { keepOrder, senderKey } from './in-order.js';
import { isSecondPass } from './second-pass.js';

/**
 * Telegram can be out of reach for a long time, and /cancel may be waiting too. A
 * text that waited this long counts as a secret: it's taken out of the chat, and its
 * sender is told so.
 */
const MAX_WAIT_MS = 10_000;

export function createSecretGate(): MiddlewareFn<Context> {
  const takePlace = keepOrder();
  return async (ctx, next) => {
    const key = senderKey(ctx);
    const sessionKey = getSessionKeyFromCtx(ctx)?.sessionKey;
    if (!key || !sessionKey || isSecondPass(ctx.update)) return next();
    const known = ctx.message && secretInDoubt(sessionKey, ctx.message);
    if (!known && !takePlace.hasAny(key)) return next();

    const goOn = takePlace(key, next);
    if (known) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([known, new Promise((resolve) => { timer = setTimeout(resolve, MAX_WAIT_MS); })]);
      clearTimeout(timer);
      judgeSecretAgain(ctx.update);
    }
    return goOn();
  };
}
