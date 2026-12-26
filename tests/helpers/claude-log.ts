import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * A session log that grows the way Claude Code writes one around a tool call
 * (2.1.358): the call, its result once its hooks are done, and what those hooks
 * added behind that, twice.
 */
export function claudeLog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-log-'));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, '');
  const add = (...records: object[]): void => {
    fs.appendFileSync(file, records.map((rec) => `${JSON.stringify(rec)}\n`).join(''));
  };
  const says = (id: string, content: object[]): object => ({ type: 'assistant', isSidechain: false, message: { id, role: 'assistant', content } });
  return {
    file,
    add,
    /** What a hook has in its payload for this call. */
    hookBody: (toolUseId: string) => ({ transcript_path: file, tool_use_id: toolUseId }),
    /** Claude calls a tool, as part of its answer `answerId`. */
    calls: (toolUseId: string, answerId = `msg_${toolUseId}`) => add(says(answerId, [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: {} }])),
    /** The tool is done and its hooks are too, with `added` what the bot's answered. */
    ends(toolUseId: string, added?: string) {
      add({ type: 'user', isSidechain: false, message: { role: 'user', content: [{ tool_use_id: toolUseId, type: 'tool_result', content: 'ok' }] } });
      if (added === undefined) return;
      const hook = { hookName: 'PostToolUse:Bash', toolUseID: toolUseId, hookEvent: 'PostToolUse' };
      const stdout = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: added } });
      add(
        { type: 'attachment', isSidechain: false, attachment: { type: 'hook_success', ...hook, content: '', stdout } },
        { type: 'attachment', isSidechain: false, attachment: { type: 'hook_additional_context', content: [added], ...hook } },
      );
    },
    /** Claude says something, in an answer of its own. */
    says: (text: string) => add(says(`msg_${text}`, [{ type: 'text', text }])),
    remove: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
