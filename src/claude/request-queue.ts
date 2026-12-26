import { isClosing } from '../utils/closing.js';
import { sanitizeError } from '../utils/sanitize.js';

type QueuedRequest<T> = {
  handler: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
};

const activeAbortControllers: Map<string, AbortController> = new Map();
const pendingQueues: Map<string, Array<QueuedRequest<unknown>>> = new Map();
const processingFlags: Map<string, boolean> = new Map();
// Chats where a cancel was initiated — checked by the pty provider to tell a
// /cancel from a turn that failed on its own.
const cancelledChats: Set<string> = new Set();
/** One action per session, run when its running turn ends. */
const afterTurn = new Map<string, () => void>();

export function getAbortController(sessionKey: string): AbortController | undefined {
  return activeAbortControllers.get(sessionKey);
}

export function setAbortController(sessionKey: string, controller: AbortController): void {
  activeAbortControllers.set(sessionKey, controller);
}

export function clearAbortController(sessionKey: string): void {
  activeAbortControllers.delete(sessionKey);
}

export function isCancelled(sessionKey: string): boolean {
  return cancelledChats.has(sessionKey);
}

export function clearCancelled(sessionKey: string): void {
  cancelledChats.delete(sessionKey);
}

export function isProcessing(sessionKey: string): boolean {
  return processingFlags.get(sessionKey) === true;
}

/** Sessions with a turn running or waiting in line for one. */
export function busySessionCount(): number {
  let busy = 0;
  for (const key of new Set([...processingFlags.keys(), ...pendingQueues.keys()])) {
    if (processingFlags.get(key) || (pendingQueues.get(key)?.length ?? 0) > 0) busy++;
  }
  return busy;
}

/**
 * Run `action` once the turn now running in this session ends, before the
 * next queued one starts: for a setting change that needs a fresh claude
 * but shouldn't cut a turn short. A later call for the same session replaces
 * the earlier one, which only ever restarts the same pty.
 */
export function runAfterTurn(sessionKey: string, action: () => void): void {
  afterTurn.set(sessionKey, action);
}

function turnIsOver(sessionKey: string): void {
  const action = afterTurn.get(sessionKey);
  if (!action) return;
  afterTurn.delete(sessionKey);
  try {
    action();
  } catch (err) {
    console.warn(`[RequestQueue] After-turn action for ${sessionKey} failed:`, sanitizeError(err));
  }
}

export async function queueRequest<T>(sessionKey: string, handler: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const request: QueuedRequest<T> = {
      handler,
      resolve: resolve as (value: unknown) => void,
      reject,
    };

    let queue = pendingQueues.get(sessionKey);
    if (!queue) {
      queue = [];
      pendingQueues.set(sessionKey, queue);
    }
    queue.push(request as QueuedRequest<unknown>);

    processQueue(sessionKey);
  });
}

async function processQueue(sessionKey: string): Promise<void> {
  // A turn started while the bot goes down would end with it a moment later.
  // What would have started is still in the inbox (bot/inbox.ts), for the next bot.
  if (isClosing() || processingFlags.get(sessionKey)) {
    return;
  }

  const queue = pendingQueues.get(sessionKey);
  if (!queue || queue.length === 0) {
    return;
  }

  processingFlags.set(sessionKey, true);
  const request = queue.shift()!;

  try {
    const result = await request.handler();
    request.resolve(result);
  } catch (error) {
    request.reject(error instanceof Error ? error : new Error(String(error)));
  } finally {
    processingFlags.set(sessionKey, false);
    clearAbortController(sessionKey);
    clearCancelled(sessionKey);
    turnIsOver(sessionKey);

    if (queue.length > 0) {
      processQueue(sessionKey);
    }
  }
}

/**
 * Soft cancel: interrupt the running turn but keep the session alive. False
 * when no turn is running.
 */
export async function cancelRequest(sessionKey: string): Promise<boolean> {
  const controller = activeAbortControllers.get(sessionKey);
  if (controller) {
    cancelledChats.add(sessionKey);
    controller.abort();
    clearAbortController(sessionKey);
    return true;
  }
  return false;
}

export function clearQueue(sessionKey: string): number {
  const queue = pendingQueues.get(sessionKey);
  if (!queue) return 0;

  const count = queue.length;
  for (const request of queue) {
    request.reject(new Error('Queue cleared'));
  }
  queue.length = 0;
  return count;
}
