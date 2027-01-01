/** The projects, down the side of the window. */

import { el, setText } from './dom.js';
import type { Project } from './projects.js';

interface Tile {
  element: HTMLElement;
  icon: HTMLElement;
  name: HTMLElement;
  badge: HTMLElement;
  picture?: string;
}

export class ProjectRail {
  private readonly tiles = new Map<string, Tile>();

  /** `choose` gets a project's directory, or undefined for all projects. */
  constructor(private readonly host: HTMLElement, choose: (path: string | undefined) => void) {
    host.addEventListener('mousedown', (event) => {
      const tile = (event.target as Element).closest<HTMLElement>('.tile');
      if (event.button !== 0 || !tile) return;
      event.preventDefault();
      choose(tile.dataset.path || undefined);
    });
  }

  /** `pictures` has the icons that aren't letters, by directory. */
  render(projects: Project[], chosen: string | undefined, pictures: Record<string, string>): void {
    const all: Project = {
      path: '', name: 'All', short: '∗', hue: 0,
      needsYou: projects.reduce((sum, project) => sum + project.needsYou, 0),
      stopped: projects.some((project) => project.stopped),
      working: projects.some((project) => project.working),
      active: 0,
    };
    const elements = [all, ...projects].map((project) => this.tile(project, project.path === (chosen ?? ''), pictures[project.path]));
    const same = elements.length === this.host.childNodes.length && elements.every((element, i) => element === this.host.childNodes[i]);
    if (!same) this.host.replaceChildren(...elements);
    for (const path of this.tiles.keys()) if (path && !projects.some((project) => project.path === path)) this.tiles.delete(path);
  }

  showChosen(): void {
    this.host.querySelector('.chosen')?.scrollIntoView({ block: 'nearest' });
  }

  private tile(project: Project, chosen: boolean, picture: string | undefined): HTMLElement {
    let tile = this.tiles.get(project.path);
    if (!tile) {
      const [icon, name, badge] = [el('span', 'icon'), el('span', 'label'), el('span', 'badge')];
      tile = { icon, name, badge, element: el('div', 'tile', icon, badge, name) };
      tile.element.dataset.path = project.path;
      tile.element.setAttribute('role', 'tab');
      this.tiles.set(project.path, tile);
    }
    setText(tile.icon, picture ? '' : project.short);
    if (tile.picture !== picture) {
      tile.picture = picture;
      tile.icon.style.backgroundImage = picture ? `url("${picture}")` : '';
      tile.icon.classList.toggle('picture', Boolean(picture));
    }
    // A new project can take the colour of one that comes after it.
    if (tile.icon.style.getPropertyValue('--hue') !== String(project.hue)) tile.icon.style.setProperty('--hue', String(project.hue));
    setText(tile.name, project.name);
    setText(tile.badge, project.needsYou ? String(project.needsYou) : '');
    const says = [project.path ? `${project.name}\n${project.path}` : 'All projects', project.needsYou && `${project.needsYou} want something from you`, project.working && 'working'];
    const title = says.filter(Boolean).join('\n');
    if (tile.element.title !== title) tile.element.title = title;
    const className = ['tile', !project.path && 'all', chosen && 'chosen', project.stopped && 'stopped', project.working && 'working'].filter(Boolean).join(' ');
    if (tile.element.className !== className) tile.element.className = className;
    tile.element.setAttribute('aria-selected', String(chosen));
    return tile.element;
  }
}
