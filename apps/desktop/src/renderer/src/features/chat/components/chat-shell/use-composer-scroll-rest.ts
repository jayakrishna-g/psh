import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createComposerScrollGesture,
  recordComposerScrollGesture,
  wheelDeltaPx,
} from './composer-scroll-gesture';

/**
 * How far from its end the transcript must be before a scroll rests the
 * composer. Resting shrinks the dock, and the transcript's bottom padding with
 * it (about 52px), so a rest closer to the end than that would land the
 * transcript back at its end and wake the composer at once.
 */
const REST_MIN_DISTANCE_FROM_END_PX = 160;

/**
 * T3 Code's minimizing composer: scrolling back through a chat rests the
 * composer to one row, and reaching the end of the transcript again, or
 * turning to the composer (`wake`), restores it.
 */
export function useComposerScrollRest({
  viewportId,
  atEnd,
  enabled,
}: {
  /** The transcript's scrolling element. */
  viewportId: string;
  /** The transcript shows its last row. */
  atEnd: boolean;
  enabled: boolean;
}): { rested: boolean; wake: () => void } {
  const [rested, setRested] = useState(false);
  const gesture = useRef(createComposerScrollGesture());
  const atEndRef = useRef(atEnd);
  // Back at the end, or no longer allowed: restored in this render, so the
  // full composer never paints a frame late.
  if (rested && (atEnd || !enabled)) setRested(false);

  useEffect(() => {
    atEndRef.current = atEnd;
  }, [atEnd]);

  useEffect(() => {
    if (!enabled) return;
    const onWheel = (event: WheelEvent) => {
      const viewport = document.getElementById(viewportId);
      if (!viewport || event.ctrlKey || !(event.target instanceof Node) || !viewport.contains(event.target)) return;
      const up = event.deltaY < 0;
      const canScroll = up
        ? viewport.scrollTop > 0
        : viewport.scrollTop < viewport.scrollHeight - viewport.clientHeight - 1;
      const rest = recordComposerScrollGesture(gesture.current, {
        now: performance.now(),
        deltaPx: wheelDeltaPx(event, viewport.clientHeight),
        canScroll,
        towardShownEnd: !up && atEndRef.current,
      });
      const fromEnd = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
      if (rest && fromEnd > REST_MIN_DISTANCE_FROM_END_PX) setRested(true);
    };
    document.addEventListener('wheel', onWheel, { capture: true, passive: true });
    return () => document.removeEventListener('wheel', onWheel, true);
  }, [enabled, viewportId]);

  const wake = useCallback(() => setRested(false), []);
  return { rested, wake };
}

/**
 * Turning to a rested composer wakes it, as in T3: focus or a press inside
 * it. Not the controls in the strip under the card, which work where they
 * are; not their menus, which React routes here from their portals though
 * they sit outside the composer; and not the focus the editor gets back when
 * the window is activated.
 */
export function useComposerWake(onWake: (() => void) | undefined): {
  onFocusCapture: (event: React.FocusEvent) => void;
  onPointerDownCapture: (event: React.PointerEvent) => void;
} {
  const windowRefocus = useRef(false);
  useEffect(() => {
    let frame = 0;
    const onWindowFocus = () => {
      windowRefocus.current = true;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        windowRefocus.current = false;
      });
    };
    window.addEventListener('focus', onWindowFocus);
    return () => {
      window.removeEventListener('focus', onWindowFocus);
      cancelAnimationFrame(frame);
    };
  }, []);
  const wakeFrom = useCallback((event: React.SyntheticEvent) => {
    const target = event.target;
    if (!onWake || !(target instanceof Element)) return;
    if (!event.currentTarget.contains(target) || target.closest('[data-run-context-strip]')) return;
    onWake();
  }, [onWake]);
  return {
    onFocusCapture: useCallback((event: React.FocusEvent) => {
      if (!windowRefocus.current) wakeFrom(event);
    }, [wakeFrom]),
    onPointerDownCapture: useCallback((event: React.PointerEvent) => wakeFrom(event), [wakeFrom]),
  };
}
