import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isAnchorObscured, subscribeOverlayChanges } from '../lib/surface-occlusion';

export type NativeSurfaceBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
};

type NativeSurfaceAnchorProps = {
  surfaceId: string;
  rendererInstanceId: string;
  kind: string;
  visible?: boolean;
  layoutRevision?: number;
  placeholderImage?: string | null;
  /**
   * The surface stacks with the app by CSS (a `<webview>`), so overlays cover it
   * on their own and it must not yield the slot to them.
   */
  ignoreOverlays?: boolean;
  className?: string;
  onBounds: (bounds: NativeSurfaceBounds) => void | Promise<void>;
  onDetach: () => void | Promise<void>;
  onBeforeHide?: () => void | Promise<void>;
  onError?: (error: unknown) => void;
};

const HIDDEN_BOUNDS: NativeSurfaceBounds = {
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  visible: false,
};
const ANCHOR_DETACH_GRACE_MS = 500;

function domIdSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '-');
}

function isElementRenderable(element: HTMLElement): boolean {
  let current: HTMLElement | null = element;
  while (current) {
    const style = window.getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    current = current.parentElement;
  }
  return true;
}

function isRectInViewport(rect: DOMRect): boolean {
  const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
  return (
    rect.right > 0 &&
    rect.bottom > 0 &&
    rect.left < viewportWidth &&
    rect.top < viewportHeight
  );
}

function pixelSnap(value: number): number {
  const factor = window.visualViewport?.scale ?? 1;
  if (!Number.isFinite(factor) || factor <= 0) return value;
  return Math.floor(value * factor) / factor;
}

export function NativeSurfaceAnchor({
  surfaceId,
  rendererInstanceId,
  kind,
  visible = true,
  layoutRevision = 0,
  placeholderImage,
  ignoreOverlays = false,
  className = 'absolute inset-0',
  onBounds,
  onDetach,
  onBeforeHide,
  onError,
}: NativeSurfaceAnchorProps) {
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const anchorDetachTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const boundsRetryTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const wasVisibleRef = useRef(false);
  // Queued observers and retries must read the latest presentation intent,
  // even if they were scheduled before the tab became inactive.
  const visibleRef = useRef(visible);
  const ignoreOverlaysRef = useRef(ignoreOverlays);
  useLayoutEffect(() => {
    visibleRef.current = visible;
    ignoreOverlaysRef.current = ignoreOverlays;
  });
  const lastReportedBoundsRef = useRef<NativeSurfaceBounds | null>(null);
  const callbacksRef = useRef({
    onBounds,
    onDetach,
    onBeforeHide,
    onError,
  });
  const [anchorElement, setAnchorElement] = useState<HTMLDivElement | null>(null);
  const anchorId = useMemo(
    () => `native-surface-anchor-${domIdSegment(kind)}-${domIdSegment(surfaceId)}-${domIdSegment(rendererInstanceId)}`,
    [kind, rendererInstanceId, surfaceId],
  );

  useLayoutEffect(() => {
    callbacksRef.current = {
      onBounds,
      onDetach,
      onBeforeHide,
      onError,
    };
  }, [onBeforeHide, onBounds, onDetach, onError]);

  const reportBounds = useCallback((bounds: NativeSurfaceBounds) => {
    // Skip identical consecutive reports: scrolling any container re-runs the
    // rAF bounds pass every frame, and the settle-retry timers re-report too,
    // but the native view only needs to move when the rect actually changes.
    const last = lastReportedBoundsRef.current;
    if (
      last
      && last.x === bounds.x
      && last.y === bounds.y
      && last.width === bounds.width
      && last.height === bounds.height
      && last.visible === bounds.visible
    ) {
      return;
    }
    lastReportedBoundsRef.current = bounds;
    const { onBounds: report, onError: handleError } = callbacksRef.current;
    Promise.resolve(report(bounds)).catch((error) => handleError?.(error));
  }, []);

  const reportHidden = useCallback(() => {
    wasVisibleRef.current = false;
    reportBounds(HIDDEN_BOUNDS);
  }, [reportBounds]);

  const hideSurface = useCallback((deferForPlaceholder: boolean) => {
    if (deferForPlaceholder && wasVisibleRef.current) {
      const { onBeforeHide: beforeHide, onError: handleError } = callbacksRef.current;
      Promise.resolve(beforeHide?.()).catch((error) => handleError?.(error));
    }
    reportHidden();
  }, [reportHidden]);

  const reportBoundsNow = useCallback(() => {
    if (!visibleRef.current) {
      hideSurface(true);
      return;
    }
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const renderable = isElementRenderable(anchor);
    const inViewport = isRectInViewport(rect);
    // The page is composited above the window, so anything the app draws over
    // this slot would be painted over rather than covering it. Yield the space.
    const obscured = !ignoreOverlaysRef.current && isAnchorObscured(anchor, rect);
    const canShow = rect.width >= 2 && rect.height >= 2 && renderable && inViewport && !obscured;
    if (!canShow) {
      hideSurface(true);
      return;
    }
    wasVisibleRef.current = true;
    reportBounds({
      x: pixelSnap(rect.x),
      y: pixelSnap(rect.y),
      width: pixelSnap(rect.width),
      height: pixelSnap(rect.height),
      visible: true,
    });
  }, [hideSurface, reportBounds]);

  const scheduleBoundsReport = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      reportBoundsNow();
    });
  }, [reportBoundsNow]);

  const queueBoundsReport = useCallback((delayMs = 0) => {
    if (delayMs <= 0) {
      reportBoundsNow();
      return;
    }
    const timer = setTimeout(() => {
      boundsRetryTimersRef.current.delete(timer);
      reportBoundsNow();
    }, delayMs);
    boundsRetryTimersRef.current.add(timer);
  }, [reportBoundsNow]);

  const clearAnchorDetachTimer = useCallback(() => {
    if (anchorDetachTimerRef.current === null) return;
    clearTimeout(anchorDetachTimerRef.current);
    anchorDetachTimerRef.current = null;
  }, []);

  const detachSurface = useCallback(() => {
    reportHidden();
    const { onDetach: detach, onError: handleError } = callbacksRef.current;
    Promise.resolve(detach()).catch((error) => handleError?.(error));
  }, [reportHidden]);

  const setAnchorNode = useCallback((node: HTMLDivElement | null) => {
    anchorRef.current = node;
    setAnchorElement(node);
    if (!node) {
      reportHidden();
      return;
    }
    clearAnchorDetachTimer();
    queueBoundsReport();
    queueBoundsReport(50);
    queueBoundsReport(250);
  }, [clearAnchorDetachTimer, queueBoundsReport, reportHidden]);

  useEffect(() => {
    const body = document.body;
    if (!body) return;
    let disposed = false;
    let pendingFrame: number | null = null;

    const checkAnchorPresence = () => {
      if (disposed) return;
      if (document.getElementById(anchorId)) {
        clearAnchorDetachTimer();
        return;
      }
      reportHidden();
      if (anchorDetachTimerRef.current !== null) return;
      anchorDetachTimerRef.current = setTimeout(() => {
        anchorDetachTimerRef.current = null;
        if (disposed || document.getElementById(anchorId)) return;
        detachSurface();
      }, ANCHOR_DETACH_GRACE_MS);
    };

    const scheduleCheck = () => {
      if (pendingFrame !== null) return;
      pendingFrame = window.requestAnimationFrame(() => {
        pendingFrame = null;
        checkAnchorPresence();
      });
    };

    const observer = new MutationObserver(scheduleCheck);
    observer.observe(body, { childList: true, subtree: true });
    return () => {
      disposed = true;
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
      observer.disconnect();
      clearAnchorDetachTimer();
    };
  }, [anchorId, clearAnchorDetachTimer, detachSurface, reportHidden]);

  useEffect(() => {
    const anchor = anchorElement;
    if (!anchor) return;
    const observer = new ResizeObserver(scheduleBoundsReport);
    observer.observe(anchor);
    const visualViewport = window.visualViewport;
    window.addEventListener('resize', scheduleBoundsReport);
    window.addEventListener('scroll', scheduleBoundsReport, true);
    visualViewport?.addEventListener('resize', scheduleBoundsReport);
    visualViewport?.addEventListener('scroll', scheduleBoundsReport);
    // Overlays open and close without moving or resizing this anchor, so none of
    // the above would fire for a dialog appearing on top of it.
    const unsubscribeOverlays = ignoreOverlaysRef.current
      ? () => {}
      : subscribeOverlayChanges(reportBoundsNow);
    scheduleBoundsReport();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', scheduleBoundsReport);
      window.removeEventListener('scroll', scheduleBoundsReport, true);
      visualViewport?.removeEventListener('resize', scheduleBoundsReport);
      visualViewport?.removeEventListener('scroll', scheduleBoundsReport);
      unsubscribeOverlays();
    };
  }, [anchorElement, reportBoundsNow, scheduleBoundsReport]);

  useLayoutEffect(() => {
    for (const timer of boundsRetryTimersRef.current) clearTimeout(timer);
    boundsRetryTimersRef.current.clear();
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (!visible) {
      reportBoundsNow();
      return;
    }
    scheduleBoundsReport();
    queueBoundsReport(50);
    queueBoundsReport(150);
    queueBoundsReport(300);
  }, [layoutRevision, queueBoundsReport, reportBoundsNow, scheduleBoundsReport, visible]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      for (const timer of boundsRetryTimersRef.current) clearTimeout(timer);
      boundsRetryTimersRef.current.clear();
      clearAnchorDetachTimer();
      detachSurface();
    };
  }, [clearAnchorDetachTimer, detachSurface]);

  return (
    <div
      id={anchorId}
      ref={setAnchorNode}
      data-native-surface-anchor={kind}
      data-native-surface-id={surfaceId}
      className={className}
    >
      {placeholderImage ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-background bg-cover bg-top-left"
          style={{ backgroundImage: `url("${placeholderImage}")` }}
        />
      ) : null}
    </div>
  );
}
