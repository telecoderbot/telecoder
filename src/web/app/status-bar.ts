/** The line under the message box: what the thread runs on, how full it is, and what runs in the background. */

import type { ThreadInfo, Usage } from '../protocol.js';

const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const many = (n: number | undefined, one: string, more = `${one}s`) => (n ? [`${n} ${n === 1 ? one : more}`] : []);

export interface StatusLine {
  model?: string;
  effort?: string;
  context?: { percent: number; text: string; health: Usage['health'] };
  background?: string;
}

/** What it says. The model is the one that gave the last reply; effort is your own pick, or else what that reply had. */
export function statusLine(thread: Pick<ThreadInfo, 'details'> | undefined, usage: Usage | undefined): StatusLine {
  const details = thread?.details;
  const model = usage?.model ?? details?.model;
  const effort = details?.effort ?? usage?.effort;
  const percent = usage ? Math.round((usage.used / usage.window) * 100) : 0;
  const background = [
    ...many(details?.tasks, 'task'), ...many(details?.monitors, 'monitor'), ...many(details?.shells, 'background process', 'background processes'),
  ].join(', ');
  return {
    ...(model ? { model: details?.ccr ? `${model} through CCR` : model } : {}),
    ...(effort ? { effort: `${effort} effort` } : {}),
    ...(usage ? { context: { percent, text: `${percent}% context, ${tokens(usage.used)} of ${tokens(usage.window)}`, health: usage.health } } : {}),
    ...(background ? { background } : {}),
  };
}

export class StatusBar {
  private readonly model = document.createElement('span');
  private readonly effort = document.createElement('span');
  private readonly context = document.createElement('span');
  private readonly bar = document.createElement('i');
  private readonly amount = document.createElement('span');
  private readonly background = document.createElement('span');
  private shown = '';

  constructor(host: HTMLElement) {
    this.context.className = 'context';
    const gauge = document.createElement('span');
    gauge.className = 'gauge';
    gauge.append(this.bar);
    this.context.append(gauge, this.amount);
    this.model.className = 'model';
    host.append(this.model, this.effort, this.context, this.background);
  }

  show(line: StatusLine): void {
    const now = JSON.stringify(line);
    if (now === this.shown) return;
    this.shown = now;
    for (const [element, text] of [[this.model, line.model], [this.effort, line.effort], [this.background, line.background]] as const) {
      element.textContent = text ?? '';
      element.hidden = !text;
    }
    this.context.hidden = !line.context;
    if (!line.context) return;
    this.context.dataset.health = line.context.health;
    this.amount.textContent = line.context.text;
    this.bar.style.width = `${Math.min(100, line.context.percent)}%`;
  }
}
