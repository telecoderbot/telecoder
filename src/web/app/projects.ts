/**
 * The projects the threads are in. A project is a directory: the same
 * repository checked out twice is two of them.
 */

import type { ThreadInfo } from '../protocol.js';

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

/** `sjs-ops` is SO, `telecoder` is Te. */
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

/** The projects of these threads: in the order given, then the others by name. */
export function projectsOf(threads: Iterable<ThreadInfo>, order: string[] = []): Project[] {
  const projects = new Map<string, Project>();
  for (const thread of threads) {
    let project = projects.get(thread.projectPath);
    if (!project) {
      project = { path: thread.projectPath, name: '', short: '', hue: 0, needsYou: 0, stopped: false, working: false };
      projects.set(thread.projectPath, project);
    }
    if (thread.state === 'waiting' || thread.state === 'asks') project.needsYou++;
    if (thread.state === 'waiting') project.stopped = true;
    if (thread.state === 'working') project.working = true;
  }
  const names = nameProjects([...projects.keys()]);
  const hues = colourProjects([...projects.keys()]);
  for (const project of projects.values()) {
    project.name = names.get(project.path)!;
    project.short = abbreviate(project.name);
    project.hue = hues.get(project.path)!;
  }
  const place = (project: Project) => { const at = order.indexOf(project.path); return at === -1 ? Infinity : at; };
  return [...projects.values()].sort((a, b) => {
    const [x, y] = [place(a), place(b)];
    return x === y ? a.name.localeCompare(b.name) || a.path.localeCompare(b.path) : x - y;
  });
}

/** The order with one project moved a place up or down. */
export function moveProject(projects: Project[], path: string, by: 1 | -1): string[] {
  const order = projects.map((project) => project.path);
  const at = order.indexOf(path);
  const to = at + by;
  if (at === -1 || to < 0 || to >= order.length) return order;
  [order[at], order[to]] = [order[to]!, order[at]!];
  return order;
}
