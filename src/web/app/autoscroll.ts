/**
 * Middle click, then move the mouse up or down to scroll, for browsers that
 * don't have it themselves. Chrome on Linux has it switched off, for one.
 *
 * A Chrome that has it keeps the click: the page gets no `auxclick`. So this
 * starts on that event, and there is nothing to find out about the browser.
 */

import { el } from './dom.js';

/** Around where you clicked, where the mouse can be without anything moving. */
const STILL_PX = 15;
/** How long to see first whether the browser scrolls by itself after all. */
const WATCH_MS = 120;
/** Going up by less a frame doesn't count as you leaving the end of a thread. */
const STEP_PX = 2;
/** After a hitch it goes on from where it was, and doesn't catch up. */
const MAX_FRAME_MS = 50;
/** Where a middle click has a meaning of its own: a new tab, and pasting on Linux. */
const NOT_ON = 'a[href], input, textarea, [contenteditable]';

/** Pixels a second with the mouse this far from where you clicked, about as Chrome has it. */
export function speedAt(distance: number): number {
  const far = Math.abs(distance);
  return far <= STILL_PX ? 0 : Math.sign(distance) * 0.036 * far ** 2.2;
}

function scrollerOf(target: Element): Element | undefined {
  for (let at: Element | null = target; at; at = at.parentElement) {
    if (at.scrollHeight > at.clientHeight + 1 && /^(auto|scroll)$/.test(getComputedStyle(at).overflowY)) return at;
  }
  return undefined;
}

/** Call it before anything else listens for keys: Esc that stops the scrolling does nothing more. */
export function setUpAutoscroll(): void {
  let stop: (() => void) | undefined;
  /** The click that stopped it is for that only. */
  let swallow = false;
  /** Seen that this browser leaves it to us. */
  let ours = false;

  function start(scroller: Element, x: number, y: number): void {
    const marker = el('div', 'autoscroll');
    marker.style.left = `${x}px`;
    marker.style.top = `${y}px`;
    document.body.append(marker);
    document.body.classList.add('autoscrolling');
    let mouseY = y;
    let before = performance.now();
    /** Less than a step, for a later frame. */
    let rest = 0;
    let watched: { since: number; top: number; frames: number; moved: number } | undefined;
    let frame = requestAnimationFrame(function move(now) {
      // You went to another thread, or the list it was in is gone.
      if (!scroller.isConnected || scroller.matches('.away')) return stop?.();
      frame = requestAnimationFrame(move);
      const speed = speedAt(mouseY - y);
      const passed = Math.min(now - before, MAX_FRAME_MS);
      before = now;
      if (!speed) {
        rest = 0;
        return;
      }
      if (!ours) {
        watched ??= { since: now, top: scroller.scrollTop, frames: 0, moved: 0 };
        // By frame: a thread that grows, or gets its older messages on top, moves too, but now and then.
        watched.frames++;
        if ((scroller.scrollTop - watched.top) * speed > 0) watched.moved++;
        watched.top = scroller.scrollTop;
        if (now - watched.since < WATCH_MS) return;
        if (watched.moved > watched.frames / 2) return stop?.();
        ours = true;
      }
      rest += speed * passed / 1000;
      if (Math.abs(rest) < STEP_PX) return;
      const step = Math.trunc(rest);
      rest -= step;
      // From where it is now: the thread can have grown, or got its older messages on top.
      scroller.scrollTop += step;
    });
    const follow = (event: MouseEvent) => { mouseY = event.clientY; };
    window.addEventListener('mousemove', follow, { passive: true });
    stop = () => {
      stop = undefined;
      cancelAnimationFrame(frame);
      window.removeEventListener('mousemove', follow);
      marker.remove();
      document.body.classList.remove('autoscrolling');
    };
  }

  window.addEventListener('mousedown', (event) => {
    swallow = stop !== undefined && event.button !== 2;
    stop?.();
    if (!swallow) return;
    event.preventDefault();
    event.stopPropagation();
  }, { capture: true });

  for (const type of ['click', 'auxclick'] as const) {
    window.addEventListener(type, (event) => {
      if (!swallow) return;
      swallow = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, { capture: true });
  }

  window.addEventListener('auxclick', (event) => {
    if (event.button !== 1 || event.defaultPrevented || !(event.target instanceof Element) || event.target.closest(NOT_ON)) return;
    const scroller = scrollerOf(event.target);
    if (scroller) start(scroller, event.clientX, event.clientY);
  });

  window.addEventListener('keydown', (event) => {
    if (!stop || /^(Shift|Control|Alt|AltGraph|Meta)$/.test(event.key)) return;
    stop();
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, { capture: true });

  window.addEventListener('wheel', () => stop?.(), { passive: true });
  window.addEventListener('blur', () => stop?.());
}
