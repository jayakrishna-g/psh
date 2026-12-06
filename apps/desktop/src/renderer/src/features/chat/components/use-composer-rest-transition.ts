import { useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * The composer's minimize, as T3 Code's useComposerRestingTransition draws it
 * (FLIP): the new layout applies at once, then
 * - the dock under the transcript is held at its new height, its content
 *   anchored to the bottom, so the transcript lays out once instead of every
 *   frame (T3 pins its overlay the same way);
 * - the card eases between its old and new heights with its rows packed to
 *   its bottom edge, so they hold still while its top edge travels;
 * - the prompt and the send button slide from where they were to where they
 *   land, and the mode and model row fades in at its new place with a 4px drift.
 * 200ms on T3's drawer curve.
 */
const DURATION_MS = 200;
const EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';
const DRIFT_PX = 4;

/** Where an element sits: its top from the card's bottom edge, its left from the card's left. */
type Place = { top: number; left: number };

type Geometry = {
  height: number;
  prompt: Place | null;
  actions: Place | null;
};

function measure(frame: HTMLElement): Geometry {
  const rect = frame.getBoundingClientRect();
  const place = (selector: string): Place | null => {
    const element = frame.querySelector(selector);
    if (!element) return null;
    const box = element.getBoundingClientRect();
    return { top: box.top - rect.bottom, left: box.left - rect.left };
  };
  // What the eye follows, not the boxes around it: their padding differs
  // between the two layouts.
  return {
    height: rect.height,
    prompt: place('.cairnly-composer-rich > *'),
    actions: place('.cairnly-chat-composer-send'),
  };
}

/** Drops what a transition pinned: the card's packing and the dock's height. */
function release(frame: HTMLElement, dock: HTMLElement | null): void {
  frame.style.removeProperty('align-content');
  for (const property of ['height', 'display', 'flex-direction', 'justify-content']) {
    dock?.style.removeProperty(property);
  }
}

export function useComposerRestTransition(
  frameRef: RefObject<HTMLElement | null>,
  resting: boolean,
): void {
  const last = useRef<Geometry | null>(null);
  const lastResting = useRef(resting);
  const animating = useRef(false);
  // This hook's own animations: cancelling every animation under the card
  // would also stop its CSS ones (a spinner), which then stay stopped.
  const running = useRef<Animation[]>([]);
  // Each transition's number, so a superseded one's cleanup leaves the next alone.
  const generation = useRef(0);

  // The card's geometry whenever it settles, so a change starts from it.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const remember = () => {
      if (!animating.current) last.current = measure(frame);
    };
    remember();
    const observer = new ResizeObserver(remember);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [frameRef]);

  useLayoutEffect(() => {
    if (lastResting.current === resting) return;
    lastResting.current = resting;
    const frame = frameRef.current;
    if (!frame) return;
    const dock = frame.closest<HTMLElement>('[data-composer-dock]');
    // Reversed mid-flight: start from where it is now, then drop the old pins
    // so the new layout is measured as it really is.
    const interrupted = animating.current ? measure(frame) : null;
    for (const animation of running.current) animation.cancel();
    running.current = [];
    release(frame, dock);
    animating.current = false;
    generation.current += 1;
    const from = interrupted ?? last.current;
    const to = measure(frame);
    last.current = to;
    if (!from || Math.abs(from.height - to.height) < 0.5) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const timing = { duration: DURATION_MS, easing: EASING };
    const animations: Animation[] = [];

    // Hold the dock at its new height, overflowing upward over the transcript
    // while the card is still taller than its new size.
    if (dock) {
      dock.style.height = `${dock.getBoundingClientRect().height}px`;
      dock.style.display = 'flex';
      dock.style.flexDirection = 'column';
      dock.style.justifyContent = 'flex-end';
    }
    frame.style.alignContent = 'end';

    animations.push(frame.animate(
      [
        { height: `${from.height}px`, overflow: 'clip' },
        { height: `${to.height}px`, overflow: 'clip' },
      ],
      timing,
    ));
    const slide = (selector: string, previous: Place | null, next: Place | null) => {
      const element = frame.querySelector<HTMLElement>(selector);
      if (!element || !previous || !next) return;
      const x = previous.left - next.left;
      const y = previous.top - next.top;
      if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5) return;
      animations.push(element.animate(
        [{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }],
        timing,
      ));
    };
    slide('[data-composer-editor]', from.prompt, to.prompt);
    slide('[data-composer-input-actions]', from.actions, to.actions);

    // The mode and model row sits in the strip under the card when resting,
    // and back in the card otherwise; it fades in where it lands.
    const composer = frame.closest('.cairnly-chat-composer') ?? frame;
    const fade = composer.querySelector<HTMLElement>('[data-composer-lower-controls]')?.animate(
      [
        { opacity: 0, transform: `translateY(${resting ? -DRIFT_PX : DRIFT_PX}px)` },
        { opacity: 1, transform: 'none' },
      ],
      {
        duration: resting ? DURATION_MS : DURATION_MS / 2,
        delay: resting ? 0 : DURATION_MS / 2,
        fill: 'backwards',
        easing: EASING,
      },
    );
    running.current = fade ? [...animations, fade] : [...animations];

    animating.current = true;
    const current = ++generation.current;
    const settle = (cancel: boolean) => {
      if (generation.current !== current) return;
      generation.current += 1;
      // The timer ends what the timeline never finished, so the natural layout is measured.
      if (cancel) for (const animation of animations) animation.cancel();
      animating.current = false;
      release(frame, dock);
      last.current = measure(frame);
    };
    // A paused document timeline (a hidden window) can leave `finished`
    // pending; the timer makes the natural layout win in the end anyway.
    const timer = window.setTimeout(() => settle(true), DURATION_MS + 50);
    void Promise.all(animations.map((animation) => animation.finished)).then(
      () => {
        window.clearTimeout(timer);
        settle(false);
      },
      () => undefined,
    );
  }, [frameRef, resting]);
}
