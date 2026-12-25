/**
 * What /botrestart full says before it restarts everything, and whether
 * anything is there to start TeleCoder again.
 *
 * A full restart exits the launcher's process, so it ends every `claude` in
 * every bot. The question names what that cuts off, bot by bot. The launcher
 * asks the bots (see 'full_restart_check' in launcher.ts); this only words it.
 */

import { getServiceManager } from './exit-codes.js';

/** What the bots of one launcher are in the middle of. */
export interface FleetWork {
  /** Bots with something a full restart ends, and what. */
  busy: Array<{ name: string; detail: string }>;
  /** Live bots that didn't say. */
  unanswered: string[];
}

/** Older than this, the question's list of what would end no longer counts as an answer. */
export const FULL_RESTART_QUESTION_MAX_AGE_MS = 10 * 60_000;

export type Supervisor = 'known' | 'none' | 'unknown';

/**
 * Whether something starts this process again once it exits. `known` under
 * pm2 and our own service units; `none` where pm2 was told not to. A systemd
 * unit of your own is the caller's to check (utils/systemd.ts).
 */
export function findSupervisor(env: NodeJS.ProcessEnv = process.env): Supervisor {
  if (getServiceManager(env)) return 'known';
  // pm2 hands a process its own settings through the environment.
  if (env.pm_id !== undefined) return env.autorestart === 'false' ? 'none' : 'known';
  return 'unknown';
}

/** The question, in plain text: bot names go out as they are. */
export function fullRestartQuestion(work: FleetWork, supervisorKnown: boolean): string {
  const parts = [
    '♻️ Restart TeleCoder completely?',
    'This restarts the launcher, every bot and every Claude Code process. Conversations carry on with your next message.',
  ];
  if (work.busy.length > 0) {
    parts.push(['⚠️ This ends:', ...work.busy.map(({ name, detail }) => `• ${name}: ${detail}`)].join('\n'));
  } else if (work.unanswered.length === 0) {
    parts.push('Nothing is running that this would end.');
  }
  if (work.unanswered.length > 0) {
    parts.push(`⚠️ No answer from ${work.unanswered.join(', ')}, so work may be running there too.`);
  }
  if (!supervisorKnown) {
    parts.push("⚠️ I can't tell what starts TeleCoder again after it stops. If nothing does, every bot stays offline until you start it on the server.");
  }
  return parts.join('\n\n');
}
