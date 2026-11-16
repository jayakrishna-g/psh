export const COMPLETION_RESIZE_LOCK_FALLBACK_MS = 400;
export const INITIAL_SCROLL_MIN_FRAMES = 4;
export const INITIAL_SCROLL_STABLE_FRAMES = 2;
export const INITIAL_SCROLL_MAX_FRAMES = 60;

type InitialScrollViewport = Pick<
  HTMLElement,
  'clientHeight' | 'scrollHeight' | 'scrollTop'
>;

type InitialScrollFrameOptions = {
  getViewport: () => InitialScrollViewport | null;
  onSettled: () => void;
  requestFrame?: (callback: FrameRequestCallback) => number;
  cancelFrame?: (frameId: number) => void;
  minFrames?: number;
  stableFrames?: number;
  maxFrames?: number;
};

type InitialScrollToEndOptions = InitialScrollFrameOptions & {
  scrollToEnd: () => void;
};

type InitialScrollPositionOptions = InitialScrollFrameOptions & {
  /** Re-applies the opening position; true once the viewport is on it. */
  apply: (viewport: InitialScrollViewport) => boolean;
};

/**
 * Restore a hydrated transcript to its real end after virtual row measurement.
 *
 * The first rendered height is based on TanStack's row estimate. Markdown and
 * tool rows then replace that estimate with their measured heights, which can
 * move the browser back to the top while the virtualizer reconciles. Keep
 * targeting the end for this bounded mount-only window, and finish only after
 * both the content height and the end position have remained stable.
 */
export function scheduleInitialScrollToEnd({
  scrollToEnd,
  ...options
}: InitialScrollToEndOptions): () => void {
  return scheduleInitialScrollPosition({
    ...options,
    apply: (viewport) => {
      scrollToEnd();
      return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 1;
    },
  });
}

/**
 * The same bounded settle loop for any opening position — the transcript end,
 * a remembered reading position, or the latest turn — so a revisited chat
 * lands where the reader left it even while its rows are still measuring.
 */
export function scheduleInitialScrollPosition({
  getViewport,
  apply,
  onSettled,
  requestFrame = requestAnimationFrame,
  cancelFrame = cancelAnimationFrame,
  minFrames = INITIAL_SCROLL_MIN_FRAMES,
  stableFrames = INITIAL_SCROLL_STABLE_FRAMES,
  maxFrames = INITIAL_SCROLL_MAX_FRAMES,
}: InitialScrollPositionOptions): () => void {
  let cancelled = false;
  let frameId: number | null = null;
  let frameCount = 0;
  let stableFrameCount = 0;
  let previousScrollHeight: number | null = null;

  const finish = () => {
    if (cancelled) return;
    cancelled = true;
    onSettled();
  };

  const tick = () => {
    frameId = null;
    if (cancelled) return;

    frameCount += 1;
    const viewport = getViewport();
    if (viewport && viewport.clientHeight > 0) {
      const onTarget = apply(viewport);

      const scrollHeight = viewport.scrollHeight;
      stableFrameCount =
        previousScrollHeight === scrollHeight ? stableFrameCount + 1 : 0;
      previousScrollHeight = scrollHeight;

      if (
        frameCount >= minFrames
        && stableFrameCount >= stableFrames
        && onTarget
      ) {
        finish();
        return;
      }
    }

    if (frameCount >= maxFrames) {
      if (viewport) apply(viewport);
      finish();
      return;
    }

    frameId = requestFrame(tick);
  };

  frameId = requestFrame(tick);

  return () => {
    cancelled = true;
    if (frameId !== null) cancelFrame(frameId);
  };
}

type VirtualScrollSizeChange = {
  isStreamingRow: boolean;
  isCompletingRow?: boolean;
  /** Paged in above the transcript while the reader scrolled up to it. */
  isPagedInRow?: boolean;
  itemStart: number;
  scrollOffset: number;
  scrollDirection: 'forward' | 'backward' | null;
};

/**
 * TanStack Virtual normally compensates when a row above the viewport changes
 * size. That is useful for settled content, but the actively streaming row is
 * expected to grow continuously. Once its start crosses above scrollTop, the
 * default compensation follows every height delta and defeats scroll lock.
 * The completed row stays protected while its Working disclosure collapses.
 * ChatShell owns completion positioning explicitly: it returns to the transcript
 * end after the collapse settles only while the reader remains at the live edge.
 *
 * Earlier turns paged in above arrive with estimated heights exactly while the
 * reader scrolls up towards them; they compensate in either direction, or the
 * rows being read would jump by each estimate's error.
 */
export function shouldAdjustVirtualScrollForSizeChange({
  isStreamingRow,
  isCompletingRow = false,
  isPagedInRow = false,
  itemStart,
  scrollOffset,
  scrollDirection,
}: VirtualScrollSizeChange): boolean {
  if (isStreamingRow || isCompletingRow) return false;
  if (isPagedInRow) return itemStart < scrollOffset;
  return itemStart < scrollOffset && scrollDirection !== 'backward';
}
