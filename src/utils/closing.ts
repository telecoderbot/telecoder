/**
 * Whether the bot is on its way out.
 *
 * From then on nothing new starts that would have to be finished: it stays on
 * disk for the next bot. What is under way gets a moment to end (index.ts).
 */

let closing = false;

export function beginClosing(): void {
  closing = true;
}

export function isClosing(): boolean {
  return closing;
}

/** Stops whoever calls it once the bot is on its way out. For the moment before something starts that has to be finished. */
export async function unlessClosing(): Promise<void> {
  if (closing) await new Promise<never>(() => {});
}

/** Test seam, standing in for a restart. */
export function reopen(): void {
  closing = false;
}
