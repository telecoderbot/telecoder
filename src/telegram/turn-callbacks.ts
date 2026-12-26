/**
 * How a turn's progress gets from the provider into the chat: the callbacks it
 * calls while Claude works (AgentOptions), each into the turn's live message or
 * a message of its own.
 */

import type { Context } from 'grammy';
import type { AgentOptions, EditDiffEvent, ToolResultEvent } from '../providers/types.js';
import { resolveVerbosityFlags } from '../utils/verbosity.js';
import { messageSender } from './message-sender.js';

type TurnCallbacks = Required<Pick<AgentOptions,
  'onProgress' | 'onTip' | 'onBackgroundHint' | 'onToolStart' | 'onToolEnd' | 'onToolResult' | 'onEditDiff'>>;

export function turnCallbacks(ctx: Context, sessionKey: string): TurnCallbacks {
  const chatId = ctx.chat?.id;
  return {
    onProgress: (progressText: string) => {
      messageSender.updateStream(ctx, progressText);
    },
    onTip: (tip: string | null) => {
      messageSender.updateTip(ctx, tip);
    },
    onBackgroundHint: (offered: boolean) => {
      messageSender.updateBackgroundHint(ctx, offered);
    },
    // The running tool, in the live message's header.
    onToolStart: (toolName: string, input?: Record<string, unknown>) => {
      messageSender.updateToolOperation(sessionKey, toolName, input, ctx);
    },
    onToolEnd: () => {
      messageSender.clearToolOperation(sessionKey);
    },
    // Both look the verbosity up each time, so that a /verbosity change counts
    // from the next tool on, also in the turn that's running.
    onToolResult: (event: ToolResultEvent) => {
      if (chatId === undefined) return;
      const flags = resolveVerbosityFlags(chatId);
      if (!flags.showToolResults) return;
      return messageSender.postToolResult(ctx, event, flags.toolResultMaxLines, flags.toolResultMaxChars);
    },
    onEditDiff: (event: EditDiffEvent) => {
      if (chatId === undefined) return;
      const flags = resolveVerbosityFlags(chatId);
      if (!flags.showDiffs) return;
      return messageSender.postEditDiff(ctx, event, flags.diffMaxLines);
    },
  };
}
