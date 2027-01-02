/** The projects, down the side of the window. */

import { el, setText } from './dom.js';
import type { Project } from './projects.js';

/** Below the chosen project, when it is the last one you see. */
const MARGIN_PX = 8;

interface Tile {
  element: HTMLElement;
  icon: HTMLElement;
  name: HTMLElement;
  badge: HTMLElement;
  picture?: string;
}

export class ProjectRail {
  private readonly tiles = new Map<string, Tile>();
  private mouseOver = false;

  /** `choose` gets a project's directory. */
  constructor(private readonly host: HTMLElement, choose: (path: string) => void) {
    host.addEventListener('mousedown', (event) => {
      const tile = (event.target as Element).closest<HTMLElement>('.tile');
      if (event.button !== 0 || !tile) return;
      event.preventDefault();
      choose(tile.dataset.path!);
    });
    // You can scroll down to look for a project: it goes back up when the mouse leaves.
    host.addEventListener('pointerenter', (event) => { this.mouseOver = event.pointerType === 'mouse'; });
    host.addEventListener('pointerleave', () => {
      if (!this.mouseOver) return;
      this.mouseOver = false;
      this.scrollUp();
    });
    new ResizeObserver(() => this.scrollUp()).observe(host);
  }

  /** `pictures` has the icons that aren't letters, by directory. */
  render(projects: Project[], chosen: string | undefined, pictures: Record<string, string>): void {
    const elements = projects.map((project) => this.tile(project, project.path === chosen, pictures[project.path]));
    const same = elements.length === this.host.childNodes.length && elements.every((element, i) => element === this.host.childNodes[i]);
    if (!same) {
      this.host.replaceChildren(...elements);
      this.scrollUp();
    }
    for (const path of this.tiles.keys()) if (!projects.some((project) => project.path === path)) this.tiles.delete(path);
  }

  showChosen(): void {
    // Not further than it takes: what you just clicked stays under the mouse.
    if (this.mouseOver) this.host.querySelector('.chosen')?.scrollIntoView({ block: 'nearest' });
    else this.scrollUp();
  }

  /** As far up as it goes with the chosen project in view: the ones with the latest activity are on top. */
  private scrollUp(): void {
    if (this.mouseOver) return;
    const bottom = this.host.querySelector('.chosen')?.getBoundingClientRect().bottom;
    const below = bottom === undefined ? 0 : bottom + MARGIN_PX - this.host.getBoundingClientRect().top + this.host.scrollTop - this.host.clientHeight;
    this.host.scrollTop = Math.max(0, below);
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
    const says = [`${project.name}\n${project.path}`, project.needsYou && `${project.needsYou} want something from you`, project.working && 'working'];
    const title = says.filter(Boolean).join('\n');
    if (tile.element.title !== title) tile.element.title = title;
    const className = ['tile', chosen && 'chosen', project.stopped && 'stopped', project.working && 'working'].filter(Boolean).join(' ');
    if (tile.element.className !== className) tile.element.className = className;
    tile.element.setAttribute('aria-selected', String(chosen));
    return tile.element;
  }
}
