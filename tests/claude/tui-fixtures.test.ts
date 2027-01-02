/**
 * The bot's screen readers against screens a real Claude Code drew.
 *
 * Each fixture is the output of a `claude` pty, recorded by
 * scripts/tui-capture.ts up to the moment a screen was on show, and replayed
 * here into a headless terminal the bot's size. The other tests in this folder
 * build their screens by hand, so they show what the readers do with the
 * layout someone wrote down; these show what they do with the layout the
 * installed CLI draws. After a Claude Code update, capture again: whatever the
 * new release moved fails here instead of in a chat.
 */

import { describe, it, expect } from 'vitest';
import headless from '@xterm/headless';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { hasInputBox, isGenerating, replyFromScreen } from '../../src/claude/tui-state.js';
import { blockingModal, buildChoices, typedInput } from '../../src/claude/modal-relay.js';
import { screenMarks } from '../../src/claude/screen-marks.js';
import { parsePermissionMode, type PermissionModeId } from '../../src/claude/permission-mode.js';
import { scrapeBackgroundHint } from '../../src/claude/background-hint.js';
import { asksToApprovePlan, planFileOn } from '../../src/claude/plan-text.js';
import { scrapeBtwPanel } from '../../src/claude/btw-panel.js';
import { scrapePromptSuggestion } from '../../src/claude/prompt-suggestion-scraper.js';
import { parseTaskDetail, scrapeTasksOverlay } from '../../src/claude/tasks-overlay-scraper.js';
import { TESTED_CLAUDE_VERSION } from '../../src/claude/tested-cli-version.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/tui');

interface Replayed {
  term: headless.Terminal;
  /** The buffer as the provider reads it (_getScreenText): scrollback too, trailing newlines trimmed. */
  text: string;
  marks: string;
}

async function replay(name: string): Promise<Replayed> {
  // The bot's pty (pty-provider.ts).
  const term = new headless.Terminal({ cols: 120, rows: 40, scrollback: 1000, allowProposedApi: true });
  const output = gunzipSync(fs.readFileSync(path.join(DIR, `${name}.ansi.gz`))).toString('utf8');
  await new Promise<void>((resolve) => term.write(output, resolve));
  const buffer = term.buffer.active;
  let text = '';
  for (let i = 0; i < buffer.length; i++) text += `${buffer.getLine(i)?.translateToString(true)}\n`;
  return { term, text: text.replace(/\n+$/, ''), marks: screenMarks(term) };
}

describe('TUI fixtures', () => {
  it('were captured from the version TeleCoder says it was tested with', () => {
    const { version } = JSON.parse(fs.readFileSync(path.join(DIR, 'cli-version.json'), 'utf8')) as { version: string };
    // A fresh capture changes the fixtures' version. Once the tests here pass
    // against it, TESTED_CLAUDE_VERSION follows.
    expect(TESTED_CLAUDE_VERSION).toBe(version);
  });

  it('has no screen a capture failed to reach', () => {
    expect(fs.readdirSync(DIR).filter((f) => f.includes('.failed.'))).toEqual([]);
  });

  it('idle: the input box, nothing running, no dialog', async () => {
    const { text, marks } = await replay('idle');
    expect(hasInputBox(text)).toBe(true);
    expect(isGenerating(text)).toBe(false);
    expect(blockingModal(text, marks)).toBeNull();
  });

  it.each([
    ['mode-manual', 'manual'],
    ['mode-accept-edits', 'acceptEdits'],
    ['mode-plan', 'plan'],
    ['mode-auto', 'auto'],
  ] as const)('%s: the indicator reads %s', async (name, mode: PermissionModeId) => {
    const { text } = await replay(name);
    expect(parsePermissionMode(text)).toBe(mode);
  });

  it('reply: a finished turn, with its answer on screen', async () => {
    const { text, marks } = await replay('reply');
    expect(isGenerating(text)).toBe(false);
    expect(replyFromScreen(text)).toContain('fixture reply ok');
    // Since 2.1.345 a turn in auto mode can end on Claude Code asking to learn
    // the environment, drawn under the input box and taking its keys. That is
    // a dialog the chat gets, like any other; without it, the box is free.
    const modal = blockingModal(text, marks);
    if (modal) {
      expect(modal.title).toBe('Teach auto mode about your environment?');
      expect(modal.options.map((o) => o.label)).toEqual(['Yes', 'Not now', "Don't show again"]);
    } else {
      expect(hasInputBox(text)).toBe(true);
    }
  });

  it('suggestion: the next prompt Claude Code suggests, and none in a box without one', async () => {
    const { term, text, marks } = await replay('suggestion');
    expect(isGenerating(text)).toBe(false);
    expect(blockingModal(text, marks)).toBeNull();
    expect(scrapePromptSuggestion(term)).toMatch(/^\w.{3,}/);
    // An example of Claude Code's own stands there before the first prompt.
    expect(scrapePromptSuggestion((await replay('idle')).term)).toBeNull();
    expect(scrapePromptSuggestion((await replay('running-bash')).term)).toBeNull();
  });

  it('permission-bash: a dialog with Yes first and No last, the cursor on Yes', async () => {
    const { text, marks } = await replay('permission-bash');
    expect(hasInputBox(text)).toBe(false);
    const modal = blockingModal(text, marks);
    expect(modal).not.toBeNull();
    expect(modal!.options.length).toBeGreaterThanOrEqual(2);
    expect(modal!.options[0].label).toMatch(/^Yes/);
    expect(modal!.options.at(-1)!.label).toMatch(/^No/);
    expect(modal!.highlighted).toBe(0);
    expect(modal!.hints.some((h) => /esc/i.test(h.key))).toBe(true);
  });

  it('running-bash: a working turn that offers ctrl+b', async () => {
    const { term, text, marks } = await replay('running-bash');
    expect(isGenerating(text)).toBe(true);
    expect(hasInputBox(text)).toBe(true);
    expect(blockingModal(text, marks)).toBeNull();
    expect(scrapeBackgroundHint(term)).toBe('ctrl+b');
  });

  it('plan-approval: the plan dialog, read as one, with its plan file', async () => {
    const { text, marks } = await replay('plan-approval');
    const modal = blockingModal(text, marks);
    expect(modal).not.toBeNull();
    expect(asksToApprovePlan(modal!)).toBe(true);
    expect(modal!.options.length).toBeGreaterThanOrEqual(3);
    // The whole path, or since 2.1.345 a path cut short with a `…`: from the
    // left on 2.1.345, after the `~` on 2.1.352.
    expect(planFileOn(text)).toMatch(/(?:\.claude\/plans\/|…).+\.md$/);
  });

  it('ask-user-question: the question with its two answers', async () => {
    const { text, marks } = await replay('ask-user-question');
    const modal = blockingModal(text, marks);
    expect(modal).not.toBeNull();
    const labels = modal!.options.map((o) => o.label);
    expect(labels).toEqual(expect.arrayContaining(['Tea', 'Coffee']));
    expect(modal!.highlighted).toBe(labels.indexOf('Tea'));
    // The last row takes a typed answer (`Type something else` since 2.1.345),
    // so a message answers the question and the row gets no button of its own.
    expect(typedInput(modal!)).toBe('row');
    expect(buildChoices(modal!).map((c) => c.label)).not.toContainEqual(expect.stringMatching(/Type something/));
  });

  it('model-picker: the models, the cursor on the one in use', async () => {
    const { text, marks } = await replay('model-picker');
    const modal = blockingModal(text, marks);
    expect(modal).not.toBeNull();
    expect(modal!.title).toMatch(/Select model/);
    const labels = modal!.options.map((o) => o.label);
    expect(labels.some((l) => /Opus/.test(l))).toBe(true);
    expect(labels.some((l) => /Haiku/.test(l))).toBe(true);
    // Captured on Haiku, so the cursor starts there.
    expect(labels[modal!.highlighted]).toMatch(/Haiku/);
  });

  it('btw: the side answer, ready to copy', async () => {
    const { text } = await replay('btw');
    const panel = scrapeBtwPanel(text);
    expect(panel).not.toBeNull();
    expect(panel!.answering).toBe(false);
    expect(panel!.canCopy).toBe(true);
    expect(panel!.text).toMatch(/four/i);
  });

  it('tasks: the running shell, in its detail view', async () => {
    const { text } = await replay('tasks');
    const overlay = scrapeTasksOverlay(text);
    expect(overlay).not.toBeNull();
    expect(overlay!.empty).toBe(false);
    const detail = parseTaskDetail(overlay!.text, overlay!.detail);
    expect(detail).not.toBeNull();
    expect(detail!.fields).toEqual(expect.arrayContaining([
      { label: 'Status', value: 'running' },
      { label: 'Command', value: 'sleep 600' },
    ]));
  });

  it.each([
    ['add-dir', 'Add directory to workspace', '../other-project'],
    ['add-dir-typed', 'Add directory to workspace', '/tmp'],
    ['export-name', 'Export conversation', expect.stringMatching(/^[\d-]+reply-with.*\.txt$/)],
    ['config-search', 'Settings', '⌕ verb'],
    ['permissions', 'Permissions', '⌕ type to search'],
  ])('%s: a dialog with a text field, and what it holds', async (name, title, value) => {
    const { text, marks } = await replay(name);
    const modal = blockingModal(text, marks)!;
    expect(modal.title).toBe(title);
    expect(modal.field).toEqual({ value });
    expect(typedInput(modal)).toBe('field');
    expect(modal.parts).toContainEqual({ kind: 'verbatim', lines: [value], gapBefore: expect.any(Boolean) });
  });

  it('takes nothing but a field for one', async () => {
    for (const name of ['permission-bash', 'plan-approval', 'ask-user-question', 'model-picker', 'tasks']) {
      const { text, marks } = await replay(name);
      expect(blockingModal(text, marks)?.field, name).toBeUndefined();
    }
  });
});
