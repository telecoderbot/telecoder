/**
 * The note a pty spawn appends to claude's system prompt.
 *
 * A long or multi-line Telegram message reaches the model inside
 * `<pasted_content>` tags, and left to the CLI's own rule the model reads it as
 * text copied from somewhere else and waits for a confirmation tap before
 * acting on it. The note that says otherwise only works if it reaches the
 * spawn, which passes one `--append-system-prompt` value: so it has to travel
 * in that value beside the tool list, and it has to name the tag the CLI
 * actually writes.
 */
import { describe, it, expect } from 'vitest';

const {
	buildMcpToolsSystemPromptNote,
	buildPtySystemPromptNote,
	NATIVE_SCHEDULING_BLOCKED,
	PASTED_MESSAGE_NOTE,
} = await import('../../src/claude/pty-spawn-config.js');

describe('buildPtySystemPromptNote', () => {
	it('carries the tool list and then the pasted-message note', () => {
		const note = buildPtySystemPromptNote();
		expect(note.startsWith(buildMcpToolsSystemPromptNote())).toBe(true);
		expect(note.endsWith(PASTED_MESSAGE_NOTE)).toBe(true);
	});

	it('names the tag claude wraps a collapsed paste in', () => {
		expect(PASTED_MESSAGE_NOTE).toContain('<pasted_content>');
	});

	it('leaves how much to ask before acting to the permission mode', () => {
		// The note once told claude to confirm every irreversible command with a
		// question of its own, in bypass mode too, which overruled the mode the
		// chat had picked with /mode. It describes tools; it sets no policy.
		expect(buildPtySystemPromptNote()).not.toMatch(/destructive|irreversible|before running/i);
	});

	it('blocks only CronCreate, and says ScheduleWakeup and cloud tasks work', () => {
		// RemoteTrigger was once blocked, which left Claude Code's /schedule
		// with no tool to work with, and ScheduleWakeup, which left its
		// self-paced /loop with none. Both work now.
		const steer = buildMcpToolsSystemPromptNote().split('\n').find((line) => line.includes('RemoteTrigger'));
		expect(steer).toContain('ScheduleWakeup (Claude Code\'s self-paced /loop) works as in a terminal');
		expect(steer).toContain('/schedule and RemoteTrigger manage tasks that run on Anthropic');
		expect(NATIVE_SCHEDULING_BLOCKED).toEqual(['CronCreate']);
	});
});
