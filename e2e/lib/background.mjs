// Commands that Claude runs in the background, for scenarios about what outlives what.
import { execFileSync } from 'node:child_process';

/** The processes with `text` on their command line. */
export function running(text) {
  try { return execFileSync('pgrep', ['-f', text], { encoding: 'utf8' }).trim().split('\n'); } catch { return []; }
}

/**
 * Send a prompt that has Claude start something in the background, and wait until it
 * runs: each of `texts` on a command line. Now and then Haiku says it started without
 * having called the tool, and is told so, as a person would.
 */
export async function haveStarted(user, prompt, ...texts) {
  const first = await user.send(prompt);
  let sent = first;
  for (let tries = 1; ; tries++) {
    await user.waitForReply({ after: sent.id, timeout: 120_000 });
    if (texts.every((text) => running(text).length > 0)) return first;
    if (tries === 3) throw new Error('Claude never started the background command');
    sent = await user.send('You replied without calling the Bash tool, so nothing is running. Call it now, as I asked.');
  }
}
