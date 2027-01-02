/**
 * Middle click and move the mouse up or down to scroll, or hold the button
 * while you do, for browsers that don't have it themselves. Chrome on Linux has
 * it switched off, for one.
 *
 * Nothing says whether a browser has it, but it shows. The page then scrolls
 * while the mouse is away from where you clicked, and Chrome keeps the click:
 * the page gets no `auxclick`. Until that's clear, this stays out of sight.
 */

import { el } from './dom.js';

/** Around where you clicked, where the mouse can be without anything moving. */
const STILL_PX = 15;
/** How long to see first whether the browser scrolls by itself, and how far it would have to get in that time. */
const WATCH_MS = 120;
const WATCH_PX = 8;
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
  /** The middle button came up. */
  let release: (() => void) | undefined;
  /** The click that stopped it is for that only. */
  let swallow = false;
  /** Seen that this browser leaves it to us. */
  let ours = false;
  let gotClick = false;

  function start(scroller: Element, x: number, y: number): void {
    const marker = el('div', 'autoscroll');
    marker.style.left = `${x}px`;
    marker.style.top = `${y}px`;
    const show = () => {
      document.body.append(marker);
      document.body.classList.add('autoscrolling');
    };
    if (ours) show();
    let held = true;
    /** Whether the mouse went far enough to scroll. Letting go is the end of it then. */
    let moved = false;
    let mouseY = y;
    let before = performance.now();
    /** Less than a step, for a later frame. */
    let rest = 0;
    let watched: { since: number; top: number; expected: number; got: number } | undefined;
    let frame = requestAnimationFrame(function move(now) {
      // You went to another thread, or the list it was in is gone.
      if (!scroller.isConnected || scroller.matches('.away')) return stop?.();
      frame = requestAnimationFrame(move);
      const speed = speedAt(mouseY - y);
      const passed = Math.max(0, Math.min(now - before, MAX_FRAME_MS));
      before = now;
      const room = speed < 0 ? scroller.scrollTop > 0 : scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 1;
      if (!speed || !room) {
        rest = 0;
        // Standing still says nothing about the browser here.
        watched = undefined;
        return;
      }
      const wanted = speed * passed / 1000;
      if (!ours) {
        watched ??= { since: now, top: scroller.scrollTop, expected: 0, got: 0 };
        const went = (scroller.scrollTop - watched.top) * Math.sign(speed);
        watched.top = scroller.scrollTop;
        watched.expected += Math.abs(wanted);
        // No more than it would: a thread that grows, or gets its older messages on top, makes one big jump.
        watched.got += Math.max(0, Math.min(went, 2 * Math.abs(wanted) + 1));
        if (now - watched.since < WATCH_MS || watched.expected < WATCH_PX) return;
        if (watched.got > watched.expected / 3) return stop?.();
        ours = true;
        show();
      }
      rest += wanted;
      if (Math.abs(rest) < STEP_PX) return;
      const step = Math.trunc(rest);
      rest -= step;
      // From where it is now: the thread can have grown, or got its older messages on top.
      scroller.scrollTop += step;
    });
    const follow = (event: MouseEvent) => {
      mouseY = event.clientY;
      if (held && speedAt(mouseY - y)) moved = true;
    };
    window.addEventListener('mousemove', follow, { passive: true });
    const end = () => {
      stop = release = undefined;
      cancelAnimationFrame(frame);
      window.removeEventListener('mousemove', follow);
      marker.remove();
      document.body.classList.remove('autoscrolling');
    };
    stop = end;
    release = () => {
      release = undefined;
      held = false;
      gotClick = false;
      if (moved) end();
      // The click comes right after this, if it does.
      setTimeout(() => {
        if (!gotClick) {
          ours = false;
          if (stop === end) end();
        } else if (stop === end) show();
      });
    };
  }

  window.addEventListener('mousedown', (event) => {
    swallow = stop !== undefined && event.button !== 2;
    stop?.();
    if (!swallow) return;
    event.preventDefault();
    event.stopPropagation();
  }, { capture: true });

  window.addEventListener('mousedown', (event) => {
    if (swallow || event.button !== 1 || event.defaultPrevented || !(event.target instanceof Element) || event.target.closest(NOT_ON)) return;
    const scroller = scrollerOf(event.target);
    if (scroller) start(scroller, event.clientX, event.clientY);
  });

  window.addEventListener('mouseup', (event) => {
    if (event.button === 1) release?.();
  }, { capture: true });

  for (const type of ['click', 'auxclick'] as const) {
    window.addEventListener(type, (event) => {
      if (event.button === 1) gotClick = true;
      if (!swallow) return;
      swallow = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, { capture: true });
  }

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
