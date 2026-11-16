import { useEffect, useRef, useState } from 'react';
import type { IDockviewHeaderActionsProps } from 'dockview';
import { useTranslation } from 'react-i18next';
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/ui/tooltip';

/**
 * Chrome-style scroll arrows for the mini-dock tab strip.
 *
 * Chrome's tab strip shrinks tabs to a floor, then horizontally scrolls with
 * edge chevrons that appear only while scrolling is possible in that
 * direction — never a scrollbar. Dockview's strip already shrinks and scrolls
 * (wheel, active-tab-into-view); these arrows add the visible affordance.
 *
 * The strip layout is `[pre-actions][tabs][left-actions][void][right-actions]`,
 * so the left arrow renders through the `prefixHeaderActionsComponent` slot
 * (strip's left edge) and the right arrow through the left-actions slot
 * (immediately after the tabs, before the `+` button).
 */

/** One floor-width tab per press, matching the tab minimum width. */
const SCROLL_STEP = 96;
const REPEAT_INTERVAL_MS = 120;

type Direction = 'left' | 'right';

function findScrollableTabs(slot: HTMLElement): HTMLElement | null {
  const strip = slot.closest<HTMLElement>('.dv-tabs-and-actions-container');
  // Dockview wraps the tabs in a `.dv-scrollable` (its custom scrollbar);
  // the inner `.dv-tabs-container` is the element that actually scrolls.
  return (
    strip?.querySelector<HTMLElement>(
      ':scope > .dv-scrollable > .dv-tabs-container',
    ) ?? null
  );
}

function useTabStripScroll(props: IDockviewHeaderActionsProps) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const tabsRef = useRef<HTMLElement | null>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  useEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    const tabs = findScrollableTabs(slot);
    if (!tabs) return;
    tabsRef.current = tabs;

    const measure = () => {
      // A collapsed (display:none) group measures 0 — treat as no overflow so
      // the arrows drop out while the workbench is hidden.
      const hidden = tabs.clientWidth === 0;
      setCanLeft(!hidden && tabs.scrollLeft > 0);
      setCanRight(
        !hidden && tabs.scrollLeft + tabs.clientWidth < tabs.scrollWidth - 1,
      );
    };

    measure();
    tabs.addEventListener('scroll', measure, { passive: true });
    // Panel resizes change the strip's box; tab add/close and drag-reorder
    // change only its content (`scrollWidth`), which a ResizeObserver on the
    // strip never reports — so watch the tab list too, or the arrows go stale
    // (a dead right chevron after a close, none after a background add).
    const ro = new ResizeObserver(measure);
    ro.observe(tabs);
    const mo = new MutationObserver(measure);
    mo.observe(tabs, { childList: true });
    return () => {
      tabs.removeEventListener('scroll', measure);
      ro.disconnect();
      mo.disconnect();
    };
  }, []);

  const scroll = (direction: Direction) => {
    const tabs = tabsRef.current;
    if (!tabs) return;
    const delta = direction === 'right' ? SCROLL_STEP : -SCROLL_STEP;
    // Instant, not smooth: a smooth scroll gets cancelled the moment the
    // opposite arrow mounts and the strip re-layouts (the overflow state
    // changes mid-flight), leaving the strip parked a few pixels in. A
    // discrete step also matches Chrome's strip arrows.
    tabs.scrollBy({ left: delta, behavior: 'auto' });
  };

  return { slotRef, canLeft, canRight, scroll };
}

/**
 * Held presses repeat, like Chrome's strip arrows.
 *
 * The repeat must always end. A window-level `pointerup` alone is not enough:
 * releasing over a `<webview>` (the browser surface) or alt-tabbing away sends
 * the release to the guest or the OS, and the strip would scroll forever. So
 * the button captures the pointer (its `pointerup` / `lostpointercapture`
 * arrive wherever the release happens), the window losing focus stops it, and
 * so does the arrow unmounting (the group closing or the arrow hiding once the
 * strip cannot scroll further).
 */
function useRepeatPress(direction: Direction, scroll: (d: Direction) => void, canScroll: boolean) {
  const stopRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopRef.current?.(), []);
  // Reaching the end hides the arrow; nothing is left to repeat.
  useEffect(() => {
    if (!canScroll) stopRef.current?.();
  }, [canScroll]);

  return (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    stopRef.current?.();
    const target = event.currentTarget;
    const pointerId = event.pointerId;
    scroll(direction);
    const interval = window.setInterval(() => scroll(direction), REPEAT_INTERVAL_MS);
    const stop = () => {
      window.clearInterval(interval);
      target.removeEventListener('pointerup', stop);
      target.removeEventListener('pointercancel', stop);
      target.removeEventListener('lostpointercapture', stop);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('blur', stop);
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
      if (stopRef.current === stop) stopRef.current = null;
    };
    stopRef.current = stop;
    target.setPointerCapture?.(pointerId);
    target.addEventListener('pointerup', stop);
    target.addEventListener('pointercancel', stop);
    target.addEventListener('lostpointercapture', stop);
    window.addEventListener('pointerup', stop);
    window.addEventListener('blur', stop);
  };
}

function ScrollArrowButton({
  direction,
  visible,
  onPress,
}: {
  direction: Direction;
  visible: boolean;
  onPress: (event: React.PointerEvent<HTMLElement>) => void;
}) {
  const { t } = useTranslation('chat');
  if (!visible) return null;
  const Icon = direction === 'left' ? ChevronLeftIcon : ChevronRightIcon;
  const label = direction === 'left' ? t('scroll_tabs_left') : t('scroll_tabs_right');
  return (
    <TooltipProvider delayDuration={350}>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={label}
              className="text-muted-foreground"
              onPointerDown={onPress}
              tabIndex={-1}
            />
          }
        >
          <Icon aria-hidden />
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * Left-edge arrow. Mounted through `prefixHeaderActionsComponent`; visible only
 * while the strip can scroll further left.
 */
export function TabStripScrollLeft(props: IDockviewHeaderActionsProps) {
  const { slotRef, canLeft, scroll } = useTabStripScroll(props);
  const onPress = useRepeatPress('left', scroll, canLeft);
  return (
    <div ref={slotRef} className="flex h-full shrink-0 items-center">
      <ScrollArrowButton
        direction="left"
        visible={canLeft}
        onPress={onPress}
      />
    </div>
  );
}

/**
 * Right-edge arrow. Rendered by `WorkbenchGroupActions` (the left-actions slot,
 * immediately after the tabs); visible only while the strip can scroll further
 * right.
 */
export function TabStripScrollRightArrow(props: IDockviewHeaderActionsProps) {
  const { slotRef, canRight, scroll } = useTabStripScroll(props);
  const onPress = useRepeatPress('right', scroll, canRight);
  return (
    <div ref={slotRef} className="flex h-full shrink-0 items-center">
      <ScrollArrowButton
        direction="right"
        visible={canRight}
        onPress={onPress}
      />
    </div>
  );
}
