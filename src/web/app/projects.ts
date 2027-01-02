/**
 * The projects the threads are in. A project is a directory: the same
 * repository checked out twice is two of them.
 */

import type { ThreadInfo } from '../protocol.js';
import { lastActive } from './search.js';

export interface Project {
  /** Its directory, which is what tells it from another. */
  path: string;
  name: string;
  /** Two letters for its icon. */
  short: string;
  /** Its icon's colour, 0 to 360. */
  hue: number;
  /** Threads that want something from you, and whether Claude is stopped until they get it. */
  needsYou: number;
  stopped: boolean;
  working: boolean;
  /** When something last happened in one of its threads. */
  active: number;
}

const parts = (path: string) => path.split('/').filter(Boolean);

/** The directory's name, with as many of the ones above it as it takes to tell it from the others. */
export function nameProjects(paths: string[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const path of paths) {
    const own = parts(path);
    let depth = 1;
    const name = (of: string[]) => of.slice(-depth).join('/');
    while (depth < own.length && paths.some((other) => other !== path && name(parts(other)) === name(own))) depth++;
    names.set(path, name(own) || path);
  }
  return names;
}

/**
 * What the projects of these threads are called: by the bot that is for it, as in
 * Telegram, or else by directory. Also when the bot's name would fit another one too.
 */
export function namesOfProjects(threads: Iterable<Pick<ThreadInfo, 'projectPath' | 'projectBot'>>): Map<string, string> {
  const bots = new Map([...threads].map((thread) => [thread.projectPath, thread.projectBot]));
  const names = nameProjects([...bots.keys()]);
  const result = new Map(names);
  for (const [path, bot] of bots) {
    if (bot && ![...bots].some(([other, its]) => other !== path && (its === bot || names.get(other) === bot))) result.set(path, bot);
  }
  return result;
}

/** `sjs-ops` is SO, `telecoder` is Te, and `TeleCoder` TC. */
export function abbreviate(name: string): string {
  const words = (name.split('/').at(-1) ?? name).replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const [first = '?', second] = words;
  return second ? (first[0]! + second[0]!).toUpperCase() : first[0]!.toUpperCase() + first.slice(1, 2).toLowerCase();
}

/** A dozen colours: more of them look alike at this size. */
const HUES = 12;

/** A colour for each directory: its own every time, unless another has that one already. */
export function colourProjects(paths: string[]): Map<string, number> {
  const taken = new Set<number>();
  const hues = new Map<string, number>();
  for (const path of [...paths].sort()) {
    let hash = 2166136261;
    for (const char of path) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
    let hue = (hash >>> 0) % HUES;
    if (taken.size === HUES) taken.clear();
    // Five places on is far round the wheel, and gets to all twelve.
    while (taken.has(hue)) hue = (hue + 5) % HUES;
    taken.add(hue);
    hues.set(path, hue * (360 / HUES));
  }
  return hues;
}

/** The projects of these threads, the one with the latest activity first. */
export function projectsOf(threads: Iterable<ThreadInfo>): Project[] {
  const projects = new Map<string, Project>();
  const all = [...threads];
  for (const thread of all) {
    let project = projects.get(thread.projectPath);
    if (!project) {
      project = { path: thread.projectPath, name: '', short: '', hue: 0, needsYou: 0, stopped: false, working: false, active: 0 };
      projects.set(thread.projectPath, project);
    }
    if (thread.state === 'waiting' || thread.state === 'asks') project.needsYou++;
    if (thread.state === 'waiting') project.stopped = true;
    if (thread.state === 'working' || thread.meanwhile) project.working = true;
    // Looking something up in a deleted thread doesn't bring its project up.
    if (!thread.deleted) project.active = Math.max(project.active, lastActive(thread));
  }
  const names = namesOfProjects(all);
  const hues = colourProjects([...projects.keys()]);
  for (const project of projects.values()) {
    project.name = names.get(project.path)!;
    project.short = abbreviate(project.name);
    project.hue = hues.get(project.path)!;
  }
  return [...projects.values()].sort((a, b) => b.active - a.active || a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}
