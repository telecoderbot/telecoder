/**
 * Bot lifecycle commands: /botupdate, /botstatus, /botversion, /botrestart, /botrebuild.
 *
 * These are the handlers that act on the bot process itself rather than on a
 * conversation, so they are the only ones that touch the reload marker and
 * the build.
 */

import { Context } from 'grammy';
import type { Message } from 'grammy/types';
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { isatty } from 'tty';
import { isMainThread } from 'worker_threads';
import { config, getReloadMarkerPath } from '../../../config.js';
import { resolveClaudeBin } from '../../../utils/resolve-claude-bin.js';
import { getModel } from '../../../providers/provider-router.js';
import { getPtyProvider } from '../../../providers/claude-provider.js';
import { claudesOutliveRestart } from '../../../claude/pty-backend.js';
import { readMemory } from '../../../utils/memory-pressure.js';
import { EntityText, plain, type EntityMessage } from '../../../telegram/entities.js';
import { messageSender } from '../../../telegram/message-sender.js';
import { inThreadOf, replyOrHold } from '../../../telegram/outbox.js';
import { replyFormatted, replyParts, type Formatted } from '../../../telegram/send.js';
import { getSessionKeyFromCtx } from '../../../utils/session-key.js';
import { PROJECT_ROOT } from './shared.js';
import { continueLastSession, handleClear } from './session.js';
import { handleResume } from './resume.js';
import {
  requestRestart,
  requestRestartAll,
  requestRestartAllWhenIdle,
  controlIdleRestart,
  requestSiblingRestart,
  getLauncherState,
  checkFullRestart,
  requestFullRestart,
} from '../../../worker-restart.js';
import {
  isSystemdService,
  getSystemdUnit,
  getRestartBehaviour,
  willRestartOnRequestedExit,
  manualRestartCommand,
  RESTART_EXIT_CODE,
  type SystemdUnit,
} from '../../../utils/systemd.js';
import { launcherRestartHint } from '../../../utils/stale-launcher.js';
import { FULL_RESTART_QUESTION_MAX_AGE_MS, findSupervisor, fullRestartQuestion } from '../../../utils/full-restart.js';
import { describeRunningBuild, getLatestBuild, getRunningBuild } from '../../../utils/build-info.js';
import { checkCode, checkRemote, describeCodeCheck, describeRemoteCheck } from '../../../utils/version-check.js';
import { pullTrackedBranch, type PullResult } from '../../../utils/git-pull.js';
import { isCheckout, detectPackageRunner, getInstalledVersion } from '../../../utils/install-mode.js';
import {
  compareInstalled,
  describeNpmCheck,
  getLatestVersion,
  installLatestGlobally,
  updateCommand,
} from '../../../utils/npm-version.js';
import { describeClaudeVersion } from '../../../claude/tested-cli-version.js';
import { sanitizeError } from '../../../utils/sanitize.js';
import { withoutStatusMessage } from '../../../restart-when-idle.js';

/** Write the reload marker so autoResumeAfterReload picks up sessions on restart. */
export function writeReloadMarker(): void {
  try {
    const markerDir = path.dirname(getReloadMarkerPath());
    if (!fs.existsSync(markerDir)) {
      fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(
      getReloadMarkerPath(),
      JSON.stringify({ timestamp: new Date().toISOString() }),
      { mode: 0o600 }
    );
  } catch (err) {
    console.error('[ReloadMarker] Failed to write marker file:', err);
  }
}

/**
 * Say that a restart or a build is under way. It goes ahead whether or not this gets
 * through: Telegram can refuse all the bot sends for hours, and that's no reason not
 * to restart. The message, if it did get through.
 *
 * The answer of a turn that is running goes below it: up in its live message, above
 * these, it would be easy to miss.
 */
async function announce(ctx: Context, text: Formatted): Promise<Message.TextMessage | undefined> {
  try {
    const sent = await replyFormatted(ctx, text);
    messageSender.noteInterveningPost(getSessionKeyFromCtx(ctx)?.sessionKey);
    return sent;
  } catch (err) {
    console.warn('[Restart] Going ahead without the message that says so:', sanitizeError(err));
    return undefined;
  }
}

/** Say why a restart or a build didn't happen: later, when Telegram takes nothing now. */
async function reportFailure(ctx: Context, text: Formatted): Promise<void> {
  const message = typeof text === 'string' ? plain(text) : text;
  await replyOrHold(ctx, message.text, { entities: message.entities });
}

/** Offer to bring the conversation back, unless that happens by itself: Claude Code keeps running, or the recap comes. */
async function offerRestore(ctx: Context): Promise<void> {
  if (!config.AUTO_RESTORE_SESSION && !claudesOutliveRestart()) await sendRestoreButtons(ctx);
}

/** Send Continue/Resume inline buttons for manual session restore. */
async function sendRestoreButtons(ctx: Context): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  try {
    await ctx.api.sendMessage(chatId, '👇 Restore your session after restart:', {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '▶️ Continue', callback_data: 'restart:continue' },
            { text: '📜 Resume', callback_data: 'restart:resume' },
          ],
        ],
      },
    });
  } catch (e) {
    console.debug('[BotRestart] Failed to send restore buttons:', e instanceof Error ? e.message : e);
  }
}

async function getClaudeVersion(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      resolveClaudeBin(),
      ['--version'],
      { timeout: 10_000, maxBuffer: 64 * 1024, env: process.env },
      (error, stdout, stderr) => {
        if (error) {
          resolve(null);
          return;
        }
        const line = (stdout || stderr || '').trim().split('\n')[0]?.trim() ?? '';
        const match = line.match(/\d+\.\d+\.\d+\S*/);
        resolve(match ? match[0] : line || null);
      }
    );
  });
}

async function runClaudeUpdate(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      resolveClaudeBin(),
      ['update'],
      {
        // `claude update` may download and install a new binary — give it room.
        timeout: 180_000,
        maxBuffer: 2 * 1024 * 1024,
        env: process.env,
      },
      (error, stdout, stderr) => {
        if (error) {
          const message = (stderr || error.message).trim();
          reject(new Error(message || 'Failed to run claude update'));
          return;
        }
        resolve((stdout || stderr || '').trim());
      }
    );
  });
}

export async function handleBotUpdate(ctx: Context): Promise<void> {
  // An npm install updates itself too; a checkout updates with git pull and
  // /botrebuild, so there /botupdate stays about Claude Code alone.
  if (!isCheckout()) {
    await offerPackageUpdate(ctx);
    return;
  }
  const version = await getClaudeVersion();
  const prompt = version
    ? `⬆️ Update Claude Code? (currently ${describeClaudeVersion(version)})`
    : '⬆️ Update Claude Code?';
  await ctx.reply(prompt, {
    reply_markup: {
      inline_keyboard: [
        [
          { text: '✅ Update', callback_data: 'botupdate:confirm' },
          { text: '❌ Cancel', callback_data: 'botupdate:cancel' },
        ],
      ],
    },
  });
}

export async function handleBotUpdateCallback(ctx: Context): Promise<void> {
  const data = ctx.callbackQuery?.data;
  if (!data) return;

  await ctx.answerCallbackQuery();

  // Remove the menu keyboard so it can't be tapped twice
  try {
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
  } catch {
    // ignore — message may have been edited or deleted
  }

  if (data === 'botupdate:cancel') {
    await ctx.reply('❌ Update cancelled.');
    return;
  }
  if (data === 'botupdate:telecoder') {
    await updateTeleCoder(ctx);
    return;
  }
  if (data !== 'botupdate:confirm') return;

  const chatId = ctx.chat?.id;
  const ack = await ctx.reply('⬆️ Updating Claude Code…');

  try {
    const raw = await runClaudeUpdate();
    const body = raw || 'Update finished — no output.';
    await replyParts(ctx, new EntityText().bold('⬆️ Claude Code Update').newline(2).pre(body).build());
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    const b = new EntityText().add('❌ Update failed:').newline(2).pre(message);
    if (/not found|enoent/i.test(message)) {
      b.newline(2)
        .add('The ')
        .code('claude')
        .add(' executable could not be found on PATH. Check ')
        .code('CLAUDE_BIN')
        .add('.');
    } else if (/npm|installed via/i.test(message)) {
      b.newline(2).add('This install may be managed by npm — update it there instead.');
    }
    await replyParts(ctx, b.build());
  } finally {
    if (chatId !== undefined) {
      try {
        await ctx.api.deleteMessage(chatId, ack.message_id);
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

/** The /botupdate menu of a package install: TeleCoder itself, or Claude Code. */
async function offerPackageUpdate(ctx: Context): Promise<void> {
  const [claudeVersion, latest] = await Promise.all([getClaudeVersion(), getLatestVersion()]);
  const check = compareInstalled(getInstalledVersion(), latest);
  const runner = detectPackageRunner();

  const lines = [
    '⬆️ What should be updated?',
    '',
    `TeleCoder: ${describeNpmCheck(check, runner)}`,
    `Claude Code: ${claudeVersion ? `currently ${describeClaudeVersion(claudeVersion)}` : 'version unknown'}`,
  ];
  // Only a global install can replace itself: npx and a local install are
  // updated from wherever they were started.
  const telecoderButton = runner === 'global'
    ? [{ text: '⬆️ TeleCoder', callback_data: 'botupdate:telecoder' }]
    : [];
  await ctx.reply(lines.join('\n'), {
    reply_markup: {
      inline_keyboard: [
        [...telecoderButton, { text: '⬆️ Claude Code', callback_data: 'botupdate:confirm' }],
        [{ text: '❌ Cancel', callback_data: 'botupdate:cancel' }],
      ],
    },
  });
}

/**
 * Restart onto the update just installed. Every instance runs from the same
 * package, so in a multi-instance setup that's all of them.
 */
function restartNowButton(): { text: string; callback_data: string } {
  return isMainThread
    ? { text: '🔄 Restart now', callback_data: 'botrestart:one' }
    : { text: '🔄 Restart all instances now', callback_data: 'botrestart:all' };
}

/** `npm install -g telecoder@latest`, then offer the restart that runs it. */
async function updateTeleCoder(ctx: Context): Promise<void> {
  const runner = detectPackageRunner();
  if (runner !== 'global') {
    await replyFormatted(
      ctx,
      new EntityText()
        .add('This TeleCoder was not installed with ')
        .code('npm install -g')
        .add(", so it can't replace itself. Update it with ")
        .code(updateCommand(runner))
        .add(' and restart it.')
        .build(),
    );
    return;
  }

  const chatId = ctx.chat?.id;
  const ack = await ctx.reply('⬆️ Updating TeleCoder…');
  try {
    const raw = await installLatestGlobally();
    // Read back from disk: npm replaced the package directory this runs from.
    const installed = getInstalledVersion();
    const b = new EntityText().bold('⬆️ TeleCoder Update').newline(2);
    if (raw) b.pre(raw.slice(-1500)).newline(2);
    b.add(installed ? `v${installed} is installed. ` : 'Installed. ')
      .add('It runs from the next restart.');
    await replyParts(ctx, b.build(), { reply_markup: { inline_keyboard: [[restartNowButton()]] } });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    const b = new EntityText().add('❌ Update failed:').newline(2).pre(message.slice(-1500));
    if (/EACCES|permission denied/i.test(message)) {
      b.newline(2)
        .add("npm can't write to its global directory as this user. Run ")
        .code(updateCommand('global'))
        .add(' yourself (with the rights it needs), then /botrestart.');
    }
    await replyParts(ctx, b.build());
  } finally {
    if (chatId !== undefined) {
      try {
        await ctx.api.deleteMessage(chatId, ack.message_id);
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

export async function handleBotStatus(ctx: Context): Promise<void> {
  const uptimeSec = process.uptime();
  const hours = Math.floor(uptimeSec / 3600);
  const minutes = Math.floor((uptimeSec % 3600) / 60);
  const seconds = Math.floor(uptimeSec % 60);
  const uptimeStr = hours > 0
    ? `${hours}h ${minutes}m ${seconds}s`
    : minutes > 0
      ? `${minutes}m ${seconds}s`
      : `${seconds}s`;

  const keyInfo = getSessionKeyFromCtx(ctx);
  const model = keyInfo ? getModel(keyInfo.sessionKey) : 'opus';
  const pid = process.pid;
  const memMB = (process.memoryUsage.rss() / 1024 / 1024).toFixed(1);

  // The uptime above is this worker's, and a worker that restarted an hour ago
  // says nothing about the process it restarted inside.
  const [warning, claudeVersion] = await Promise.all([staleLauncherWarning(), getClaudeVersion()]);
  const build = describeRunningBuild();

  const msg = new EntityText().add('🟢 ').bold(`${config.BOT_NAME} is running`).newline(2);
  /** A `Label: value` line; every one but the last ends in a newline. */
  const field = (label: string, value: string) => msg.bold(`${label}:`).add(` ${value}`);
  if (build) field('Version', build).newline();
  field('Uptime', uptimeStr).newline();
  field('PID', String(pid)).newline();
  field('Memory', `${memMB} MB`).newline();
  const machine = readMemory();
  if (machine) {
    const swap = machine.swapTotalMB > 0 ? `, swap ${machine.swapUsedMB.toLocaleString('en-US')} MB in use` : '';
    field('Machine', `${machine.availableMB.toLocaleString('en-US')} MB available of ${machine.totalMB.toLocaleString('en-US')} MB${swap}`).newline();
  }
  const claudes = getPtyProvider().describeSessions();
  const generating = claudes.filter((s) => s.generating).length;
  field('Claude processes', claudes.length === 0 ? 'none' : `${claudes.length} (${generating} generating)`).newline();
  if (claudeVersion) field('Claude Code', describeClaudeVersion(claudeVersion)).newline();
  field('Model', model);
  if (warning) msg.newline(2).add(warning);

  await replyFormatted(ctx, msg.build());
}

export async function handleBotVersion(ctx: Context): Promise<void> {
  if (!isCheckout()) {
    await handlePackageVersion(ctx);
    return;
  }
  const [code, remote, warning] = await Promise.all([
    checkCode(getRunningBuild(), getLatestBuild(), PROJECT_ROOT),
    checkRemote(PROJECT_ROOT),
    // A worker's stamp only speaks for that worker, not the launcher it runs in.
    staleLauncherWarning(),
  ]);

  const build = describeRunningBuild();
  const answer = [build && `Running: ${build}`, describeCodeCheck(code), describeRemoteCheck(remote)]
    .filter(Boolean)
    .join('\n');

  // Plain text: a commit subject goes out exactly as written.
  await ctx.reply(warning ? `${answer}\n\n${warning}` : answer);
}

/** /botversion for a package install: the installed version against npm's latest. */
async function handlePackageVersion(ctx: Context): Promise<void> {
  const installed = getInstalledVersion();
  const [latest, warning] = await Promise.all([getLatestVersion(), staleLauncherWarning()]);
  const answer = [
    `Running: TeleCoder v${installed ?? '?'}`,
    describeNpmCheck(compareInstalled(installed, latest), detectPackageRunner()),
  ].join('\n');
  await ctx.reply(warning ? `${answer}\n\n${warning}` : answer);
}

/**
 * How this process gets replaced when it stops: by systemd, or by whatever
 * else supervises it (pm2, a launchd agent) bringing it back after it exits.
 */
type RestartPlan =
  | { kind: 'systemd'; unit: SystemdUnit }
  | { kind: 'exit' };

/**
 * Work out how to restart, without doing anything yet.
 *
 * Separate from executing it so a restart is never *announced* before it is
 * known to be possible. Announcing one that then fails is how the bot ends up
 * silently dead with a "restarting..." message as its last word.
 *
 * Returns an error message when there is no way to come back, in which case
 * the bot keeps running.
 */
async function planRestart(): Promise<{ plan: RestartPlan } | { error: EntityMessage }> {
  if (isSystemdService()) {
    // Exiting and letting systemd restart us works only if the unit is set up
    // to (see utils/systemd.ts).
    const unit = getSystemdUnit();
    if (!unit) {
      return {
        error: new EntityText()
          .add('Running under systemd, but the unit name could not be read from ')
          .code('/proc/self/cgroup')
          .add('.')
          .newline(2)
          .add('Restart it by hand: ')
          .code('systemctl --user restart telecoder')
          .build(),
      };
    }

    const behaviour = await getRestartBehaviour(unit);
    if (behaviour === null) {
      return {
        error: new EntityText()
          .add('Running as ')
          .bold(unit.name)
          .add(', but ')
          .code('systemctl show')
          .add(' did not answer, so there is no way to confirm the bot would come back.')
          .newline(2)
          .add('Restart it by hand: ')
          .code(manualRestartCommand(unit))
          .build(),
      };
    }
    if (!willRestartOnRequestedExit(behaviour)) {
      return {
        error: new EntityText()
          .bold(unit.name)
          .add(' has ')
          .code(`Restart=${behaviour.policy}`)
          .add(', so systemd would not start the bot again.')
          .newline(2)
          .add('Set ')
          .code('Restart=always')
          .add(' in the unit, or restart by hand: ')
          .code(manualRestartCommand(unit))
          .build(),
      };
    }

    return { plan: { kind: 'systemd', unit } };
  }

  // Anything else expects a supervisor (a launchd unit with KeepAlive, pm2,
  // ...) that starts it again when it exits — and in a terminal there is none,
  // so there it says so instead. Asked of the file descriptors: a launcher's
  // worker has streams of its own, which never say they're a terminal.
  if (isatty(0) && isatty(1)) {
    return {
      error: new EntityText()
        .add('This bot is running in a terminal, so nothing would start it again after it exits.')
        .newline(2)
        .add('Stop it there and run ')
        .code(!isCheckout() ? 'telecoder start' : isMainThread ? 'npm start' : 'npm run start:multi')
        .add(' again, or run it as a service so restarts work from chat.')
        .build(),
    };
  }
  if (findSupervisor() === 'none') {
    return {
      error: new EntityText()
        .add('pm2 runs this bot with ')
        .code('--no-autorestart')
        .add(', so it would not start it again after it exits.')
        .newline(2)
        .add('Restart it by hand: ')
        .code(`pm2 restart ${process.env.pm_id}`)
        .build(),
    };
  }
  return { plan: { kind: 'exit' } };
}

/**
 * Act on a plan from `planRestart`. The systemd path does not come back — the
 * process is on its way out by the time this returns.
 */
function executeRestart(plan: RestartPlan): void {
  if (plan.kind === 'exit') {
    // Same as the systemd path below: the exit is the restart, non-zero so a
    // supervisor that only restarts on failure acts on it too.
    console.log('[Restart] Exiting for the service manager to start the bot again');
    process.exitCode = RESTART_EXIT_CODE;
    process.kill(process.pid, 'SIGTERM');
    return;
  }
  // The exit *is* the restart. Non-zero so both Restart=always and
  // Restart=on-failure act on it; SIGTERM rather than process.exit so the
  // normal graceful shutdown still runs.
  console.log(`[Restart] Exiting for systemd to restart ${plan.unit.name}`);
  process.exitCode = RESTART_EXIT_CODE;
  process.kill(process.pid, 'SIGTERM');
}

type RestartScope = 'one' | 'all';

async function performRestart(ctx: Context, scope: RestartScope): Promise<void> {
  // Multi-instance mode (worker thread) — restart via launcher, not shell script
  if (!isMainThread) {
    // A restart can't make the launcher stale — only a build does that — but
    // it is the moment someone concludes everything is running current code.
    const warning = await staleLauncherWarning();
    const note = warning ? `\n\n${warning}` : '';

    const working = claudesOutliveRestart() ? ' Claude Code keeps running meanwhile.' : '';

    if (scope === 'all') {
      const wait = config.AUTO_RESTORE_SESSION ? 'Sessions will be restored automatically.' : `Please wait ~10 seconds.${working}`;
      await announce(ctx, `🔁 Restarting all bot instances.\n\n⏳ ${wait}${note}`);
      await offerRestore(ctx);
      // Marker writing for sibling bots happens in the launcher — it has the
      // tokens to derive each bot's marker path. We can't write them here.
      requestRestartAll(config.AUTO_RESTORE_SESSION);
      return;
    }

    const wait = config.AUTO_RESTORE_SESSION
      ? 'Session will be restored automatically.'
      : `Other bots will not be affected. Please wait ~10 seconds.${working}`;
    await announce(ctx, `🔁 Restarting this bot instance.\n\n⏳ ${wait}${note}`);
    if (config.AUTO_RESTORE_SESSION) writeReloadMarker();
    await offerRestore(ctx);

    requestRestart();
    return;
  }

  // Single-instance mode — the supervisor restarts us once we exit
  const planned = await planRestart();
  if ('error' in planned) {
    await reportFailure(ctx, new EntityText().add('❌ Cannot restart.').newline(2).append(planned.error).build());
    return;
  }

  if (config.AUTO_RESTORE_SESSION) {
    await announce(ctx, '🔁 Restarting bot.\n\n⏳ Session will be restored automatically.');
    writeReloadMarker();
  } else {
    await announce(
      ctx,
      new EntityText()
        .add('🔁 Restarting bot.')
        .newline(2)
        .add('⏳ Please wait at least ')
        .bold('10-15 seconds')
        .add(' before checking status or resuming.')
        .build(),
    );
    await offerRestore(ctx);
  }

  executeRestart(planned.plan);
}

/**
 * /botrestart full: ask first, naming what it ends. Unlike a restart of the
 * bots, this one takes every running `claude` with it.
 */
async function askFullRestart(ctx: Context): Promise<void> {
  // Planned first, as for any restart: past this question lies an exit.
  const planned = await planRestart();
  if ('error' in planned) {
    await replyFormatted(ctx, new EntityText().add('❌ Cannot restart TeleCoder completely.').newline(2).append(planned.error).build());
    return;
  }
  const work = await checkFullRestart();
  if (!work) {
    await ctx.reply(
      '⚠️ The launcher did not answer. It is probably running code from before /botrestart full existed. '
      + `To pick it up this once, ${launcherRestartHint()}; that drops every live session.`,
    );
    return;
  }
  const supervisorKnown = planned.plan.kind === 'systemd' || findSupervisor() === 'known';
  await ctx.reply(fullRestartQuestion(work, supervisorKnown), {
    reply_markup: {
      inline_keyboard: [
        [{ text: '♻️ Restart everything', callback_data: 'botrestart:full_go' }],
        [{ text: '❌ Cancel', callback_data: 'botrestart:cancel' }],
      ],
    },
  });
}

async function performFullRestart(ctx: Context): Promise<void> {
  if (config.AUTO_RESTORE_SESSION) {
    await announce(ctx, '♻️ Restarting TeleCoder completely.\n\n⏳ Sessions will be restored automatically.');
  } else {
    await announce(ctx, '♻️ Restarting TeleCoder completely.\n\n⏳ Please wait ~20 seconds.');
    await sendRestoreButtons(ctx);
  }
  requestFullRestart(config.AUTO_RESTORE_SESSION);
}

export async function handleBotRestart(ctx: Context): Promise<void> {
  const args = ctx.message?.text?.split(/\s+/).slice(1).join(' ').trim();

  // On a bot that runs on its own, a restart is a full one already: it falls
  // through to the ordinary question.
  if (args?.toLowerCase() === 'full' && !isMainThread) {
    await askFullRestart(ctx);
    return;
  }

  // Cross-bot restart: /botrestart <name> — direct, no menu
  if (args && !isMainThread && args.toLowerCase() !== 'all' && args.toLowerCase() !== 'one' && args.toLowerCase() !== 'this') {
    const result = await requestSiblingRestart(args, config.AUTO_RESTORE_SESSION);
    if (result.success) {
      await replyFormatted(
        ctx,
        new EntityText()
          .add('🔁 Restarting ')
          .bold(result.name ?? args)
          .add('... it should be back in ~10 seconds.')
          .build(),
      );
    } else {
      await replyFormatted(
        ctx,
        new EntityText()
          .add('❌ Could not restart ')
          .bold(args)
          .add(`: ${result.reason ?? 'unknown error'}`)
          .build(),
      );
    }
    return;
  }

  // Legacy direct invocations: /botrestart all | /botrestart one | /botrestart this
  if (args?.toLowerCase() === 'all') {
    await performRestart(ctx, 'all');
    return;
  }
  if (args?.toLowerCase() === 'one' || args?.toLowerCase() === 'this') {
    await performRestart(ctx, 'one');
    return;
  }

  // Single-instance mode: only one process exists, so just confirm.
  if (isMainThread) {
    await ctx.reply('🔁 Restart the bot?', {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Restart', callback_data: 'botrestart:one' },
            { text: '❌ Cancel', callback_data: 'botrestart:cancel' },
          ],
        ],
      },
    });
    return;
  }

  // Multi-instance (worker) mode: offer this/all/cancel
  await ctx.reply('🔁 Restart which?', {
    reply_markup: {
      inline_keyboard: [
        [{ text: '🔧 This instance only', callback_data: 'botrestart:one' }],
        [{ text: '🌐 All instances', callback_data: 'botrestart:all' }],
        [{ text: '♻️ Everything, Claude Code too', callback_data: 'botrestart:full' }],
        [{ text: '❌ Cancel', callback_data: 'botrestart:cancel' }],
      ],
    },
  });
}

export async function handleBotRestartCallback(ctx: Context): Promise<void> {
  const data = ctx.callbackQuery?.data;
  if (!data) return;

  await ctx.answerCallbackQuery();

  // Remove the menu keyboard so it can't be tapped twice
  try {
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
  } catch {
    // ignore — message may have been edited or deleted
  }

  if (data === 'botrestart:cancel') {
    await ctx.reply('❌ Restart cancelled.');
    return;
  }

  if (data === 'botrestart:all') {
    await performRestart(ctx, 'all');
    return;
  }

  if (data === 'botrestart:one') {
    await performRestart(ctx, 'one');
    return;
  }

  if (data === 'botrestart:full' || data === 'botrestart:full_go') {
    // A button from when this bot ran under a launcher.
    if (isMainThread) {
      await performRestart(ctx, 'one');
      return;
    }
    // Other work may have started since the question listed what would end.
    const askedAt = (ctx.callbackQuery?.message?.date ?? 0) * 1000;
    const answered = data === 'botrestart:full_go' && Date.now() - askedAt < FULL_RESTART_QUESTION_MAX_AGE_MS;
    await (answered ? performFullRestart(ctx) : askFullRestart(ctx));
    return;
  }
}


type RebuildScope = 'one' | 'all' | 'idle';

/** Run the build without blocking the event loop. execSync would freeze this
 * worker for the whole build, and a worker that stops sending heartbeats for
 * 90s gets force-restarted by the launcher mid-build. */
function runBuild(): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      'npm',
      ['run', 'build'],
      { cwd: PROJECT_ROOT, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) {
          reject(new Error((stderr || error.message || 'Unknown build error').trim()));
          return;
        }
        resolve();
      }
    );
  });
}

/**
 * Said wherever someone is about to believe their code is now current: the
 * launcher is running what it loaded at startup, and neither a rebuild nor a
 * restart of the instances reaches it.
 *
 * Note what this does not claim — that the build in hand is the one that
 * changed the launcher. The fingerprint only knows the launcher differs from
 * the copy this process started with, which stays true for every later build
 * until someone restarts it.
 *
 * Empty whenever the launcher is current or can't be asked. Plain text, which
 * callers append as it is.
 */
async function staleLauncherWarning(): Promise<string> {
  const launcher = await getLauncherState();
  if (!launcher.stale) return '';
  if (launcher.fullRestart) {
    return '⚠️ The launcher is still running the code it started with — a build since then replaced it '
      + "on disk, and restarting instances can't reload it. /botrestart full does, and says first what it ends.";
  }
  return `⚠️ The launcher is still running the code it started with — a build since then replaced it `
    + `on disk, and restarting instances can't reload it. To pick that up, ${launcherRestartHint()}; `
    + `that drops every live session.`;
}

async function performRebuild(ctx: Context, scope: RebuildScope): Promise<void> {
  // Only a launcher can wait on other instances; checked before building, so
  // the answer isn't a build nobody restarts onto.
  if (scope === 'idle' && isMainThread) {
    await ctx.reply('⚠️ "When idle" restarts the instances of a multi-instance setup — this bot runs on its own. Use /botrebuild to rebuild and restart it now.');
    return;
  }

  // Step 1: Build
  await announce(ctx, '🔨 Building...');

  try {
    await runBuild();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    await reportFailure(ctx, `❌ Build failed. Aborting reload.\n\n${message.slice(-500).slice(0, 400)}`);
    return;
  }

  // Step 2: Restart. For 'all', the launcher writes markers for every sibling
  // (we can't — markers live at per-bot paths keyed by each bot's token). For
  // 'one' and single-instance, write the local marker now.
  if (!isMainThread) {
    // Asked before the restart is requested: this worker is about to exit, and
    // a second message sent into that gap may never make it out.
    const warning = await staleLauncherWarning();
    const note = warning ? `\n\n${warning}` : '';
    if (scope === 'idle') {
      await restartAllWhenIdle(ctx, warning);
      return;
    }
    if (scope === 'all') {
      await announce(ctx, `✅ Build succeeded. Restarting all instances...${note}`);
      requestRestartAll(config.AUTO_RESTORE_SESSION);
    } else {
      if (config.AUTO_RESTORE_SESSION) writeReloadMarker();
      await announce(ctx, `✅ Build succeeded. Restarting this instance...${note}`);
      await offerRestore(ctx);
      requestRestart();
    }
    return;
  }

  // Single-instance mode (scope is moot — only one process). Planned before
  // the build is reported, so a bot that cannot restart says so while it is
  // still alive to say it.
  const planned = await planRestart();
  if ('error' in planned) {
    await reportFailure(
      ctx,
      new EntityText()
        .add('✅ Build succeeded, but the bot cannot restart itself.')
        .newline(2)
        .append(planned.error)
        .build(),
    );
    return;
  }

  if (config.AUTO_RESTORE_SESSION) writeReloadMarker();

  await announce(ctx, '✅ Build succeeded. Restarting...');
  await offerRestore(ctx);

  executeRestart(planned.plan);
}

/**
 * Hand the restart to the launcher, to make as each instance runs out of work.
 * The message posted here is the one the launcher keeps up to date.
 */
async function restartAllWhenIdle(ctx: Context, warning: string): Promise<void> {
  const chatId = ctx.chat?.id;
  if (chatId === undefined) return;
  const status = await announce(ctx, '✅ Build succeeded. Restarting each instance once it has nothing left to finish...');

  const names = await requestRestartAllWhenIdle({
    autoResume: config.AUTO_RESTORE_SESSION,
    chatId,
    messageId: status?.message_id ?? withoutStatusMessage(inThreadOf(ctx).message_thread_id),
    note: warning || undefined,
  });
  if (names !== null) return;

  // The launcher that never answers is the one that predates the request —
  // which the stale check usually says outright.
  const text = '✅ Build succeeded, but the launcher did not take the restart — it is running code from '
    + `before "when idle" existed, so nothing is restarting. To pick it up, ${launcherRestartHint()}; that drops `
    + 'every live session. /botrebuild all restarts the instances now instead.';
  const said = status && await ctx.api.editMessageText(chatId, status.message_id, text).then(() => true, () => false);
  if (!said) await reportFailure(ctx, text);
}

/**
 * /botrebuild needs the source to build, which only a checkout has. Says so,
 * and returns true, when this isn't one.
 */
async function refuseRebuildOutsideCheckout(ctx: Context): Promise<boolean> {
  if (isCheckout()) return false;
  await ctx.reply(
    '⚠️ /botrebuild rebuilds a source checkout of TeleCoder, and this one was installed from npm — there is no source here to build. '
    + 'Use /botupdate to install a newer release, and /botrestart to restart.',
  );
  return true;
}

export async function handleBotRebuild(ctx: Context): Promise<void> {
  if (await refuseRebuildOutsideCheckout(ctx)) return;
  const words = (ctx.message?.text ?? '').toLowerCase().split(/\s+/).slice(1).filter(Boolean);
  const pull = words.includes('pull');
  const rest = words.filter((w) => w !== 'pull').join(' ');

  // /botrebuild pull [all|one|idle]: bring the tracked branch in first.
  let lead: EntityMessage | undefined;
  if (pull) {
    lead = await pullForRebuild(ctx);
    if (!lead) return;
  }

  // Direct invocations: /botrebuild all | one | this | idle | all idle
  const scope: RebuildScope | undefined =
    rest === 'all' ? 'all'
      : rest === 'one' || rest === 'this' ? 'one'
        : rest === 'idle' || rest === 'all idle' ? 'idle'
          : undefined;
  if (scope) {
    if (lead) await announce(ctx, lead);
    await performRebuild(ctx, scope);
    return;
  }

  await sendRebuildMenu(ctx, lead, !pull);
}

/** Menus whose ⬇️ Pull row may still be added: `chatId:messageId`, while the remote check runs. */
const rebuildMenusAwaitingRemote = new Set<string>();

/**
 * The "which instances?" menu. With `offerPull`, the remote is asked in the
 * background and, when it has commits this checkout lacks, a ⬇️ Pull row is
 * added on top: asking first would hold the menu back for the ssh round trip,
 * or for the full timeout when the remote can't be reached.
 */
async function sendRebuildMenu(ctx: Context, lead: EntityMessage | undefined, offerPull: boolean): Promise<void> {
  // Single-instance mode: only one process exists, so skip the this-vs-all
  // distinction and just confirm.
  const question = isMainThread ? '🔄 Rebuild and restart the bot?' : '🔄 Rebuild and restart which?';
  const keyboard = isMainThread
    ? [[
      { text: '✅ Rebuild', callback_data: 'botrebuild:one' },
      { text: '❌ Cancel', callback_data: 'botrebuild:cancel' },
    ]]
    : [
      [{ text: '🔧 This instance only', callback_data: 'botrebuild:one' }],
      [{ text: '🌐 All instances', callback_data: 'botrebuild:all' }],
      [{ text: '⏳ All instances, each once it is idle', callback_data: 'botrebuild:idle' }],
      [{ text: '❌ Cancel', callback_data: 'botrebuild:cancel' }],
    ];
  const text = new EntityText();
  if (lead) text.append(lead).newline(2);
  const sent = await replyFormatted(ctx, text.add(question).build(), { reply_markup: { inline_keyboard: keyboard } });
  if (!offerPull) return;

  const key = `${sent.chat.id}:${sent.message_id}`;
  rebuildMenusAwaitingRemote.add(key);
  void checkRemote(PROJECT_ROOT)
    .then(async (remote) => {
      if (remote.kind !== 'behind' || !rebuildMenusAwaitingRemote.has(key)) return;
      await ctx.api.editMessageReplyMarkup(sent.chat.id, sent.message_id, {
        reply_markup: {
          inline_keyboard: [[{ text: `⬇️ Pull ${remote.ref} first`, callback_data: 'botrebuild:pull' }], ...keyboard],
        },
      });
    })
    .catch(() => {})
    .finally(() => rebuildMenusAwaitingRemote.delete(key));
}

/**
 * Pull the tracked branch for a rebuild. The line to put above the menu when
 * the build should go ahead, or undefined after saying why it shouldn't.
 */
async function pullForRebuild(ctx: Context): Promise<EntityMessage | undefined> {
  const chatId = ctx.chat?.id;
  const ack = await announce(ctx, '⬇️ Pulling…');
  let result: PullResult;
  try {
    result = await pullTrackedBranch(PROJECT_ROOT);
  } finally {
    if (chatId !== undefined && ack) await ctx.api.deleteMessage(chatId, ack.message_id).catch(() => {});
  }

  switch (result.kind) {
    case 'untracked':
      await reportFailure(ctx, "⚠️ This checkout isn't on a branch that tracks a remote, so there's nothing to pull. Nothing was built.");
      return undefined;
    case 'failed': {
      const what = result.step === 'pull'
        ? `❌ Couldn't pull ${result.ref}, so nothing was built. Only a fast-forward is done here: a pull that needs a merge, or would overwrite uncommitted changes, is left to you.`
        : `❌ Pulled ${result.ref}, but npm install failed, so nothing was built. The pulled code is on disk; the running bot is unchanged.`;
      await reportFailure(ctx, new EntityText().add(what).newline(2).pre(result.message.slice(-1500)).build());
      return undefined;
    }
    case 'up-to-date':
      return new EntityText().add(`✅ ${result.ref} has nothing newer.`).build();
    case 'pulled': {
      const b = new EntityText().add(`⬇️ Pulled ${result.count} commit${result.count === 1 ? '' : 's'} from ${result.ref}:`);
      for (const subject of result.subjects) b.newline().add(`• ${subject}`);
      const more = result.count - result.subjects.length;
      if (more > 0) b.newline().add(`… and ${more} more`);
      if (result.installed) b.newline(2).add('Dependencies changed, so npm install ran.');
      return b.build();
    }
  }
}

export async function handleBotRebuildCallback(ctx: Context): Promise<void> {
  const data = ctx.callbackQuery?.data;
  if (!data) return;

  // A menu that's been answered mustn't get its ⬇️ Pull row back.
  const menu = ctx.callbackQuery?.message;
  if (menu) rebuildMenusAwaitingRemote.delete(`${menu.chat.id}:${menu.message_id}`);

  await ctx.answerCallbackQuery();

  // Remove the menu keyboard so it can't be tapped twice
  try {
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
  } catch {
    // ignore — message may have been edited or deleted
  }

  if (data === 'botrebuild:cancel') {
    await ctx.reply('❌ Rebuild cancelled.');
    return;
  }

  if (await refuseRebuildOutsideCheckout(ctx)) return;

  if (data === 'botrebuild:pull') {
    const lead = await pullForRebuild(ctx);
    if (lead) await sendRebuildMenu(ctx, lead, false);
    return;
  }

  if (data === 'botrebuild:all') {
    await performRebuild(ctx, 'all');
    return;
  }

  if (data === 'botrebuild:one') {
    await performRebuild(ctx, 'one');
    return;
  }

  if (data === 'botrebuild:idle') {
    await performRebuild(ctx, 'idle');
    return;
  }

  // The buttons on the "when idle" status message. The launcher redraws that
  // message itself, buttons and all, so a tap only needs an answer when there
  // was nothing left to act on.
  if (data === 'botrebuild:idle_force' || data === 'botrebuild:idle_cancel') {
    const found = await controlIdleRestart(data === 'botrebuild:idle_force' ? 'force' : 'cancel');
    if (!found) await ctx.reply('Nothing is waiting to restart any more.');
    return;
  }
}

export async function handleRestartCallback(ctx: Context): Promise<void> {
  const data = ctx.callbackQuery?.data;
  if (!data) return;

  if (data === 'restart:continue') {
    await ctx.answerCallbackQuery();
    await continueLastSession(ctx);
  } else if (data === 'restart:resume') {
    await ctx.answerCallbackQuery();
    await handleResume(ctx);
  } else {
    await ctx.answerCallbackQuery();
  }
}

/**
 * Taps on a "Continue where you left off, or start fresh?" prompt. Startup
 * doesn't ask any more — a restart just carries on — but the prompts it already
 * posted still sit in chats with live buttons.
 */
export async function handleStartupCallback(ctx: Context): Promise<void> {
  const data = ctx.callbackQuery?.data;
  if (!data) return;

  await ctx.answerCallbackQuery();

  // Remove the inline keyboard so the buttons can't be tapped twice.
  try {
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
  } catch {
    // ignore — message may have been edited or deleted
  }

  if (data === 'startup:continue') {
    await continueLastSession(ctx);
    return;
  }

  if (data === 'startup:fresh') {
    // Startup has put the old conversation back by now, so leaving it alone no
    // longer starts anything fresh — clear it the way /clear does.
    await handleClear(ctx);
    return;
  }
}
