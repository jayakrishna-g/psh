export interface ReviewRevealElement {
  isConnected: boolean;
  getClientRects(): { length: number };
  scrollIntoView(options: ScrollIntoViewOptions): void;
  focus(options: FocusOptions): void;
}

export interface ReviewRevealScheduler {
  requestFrame(callback: FrameRequestCallback): number;
  cancelFrame(handle: number): void;
}

export interface ReviewNavigationSelectionState {
  selectedPath: string | null;
  handledRequestKey: string | null;
}

export function applyReviewNavigationSelection(
  state: ReviewNavigationSelectionState,
  requestKey: string,
  targetPath: string | null,
): ReviewNavigationSelectionState {
  if (state.handledRequestKey === requestKey) return state;
  return {
    selectedPath: targetPath ?? state.selectedPath,
    handledRequestKey: requestKey,
  };
}

export function revealReviewElementWhenReady(
  getElement: () => ReviewRevealElement | null,
  scheduler: ReviewRevealScheduler = {
    requestFrame: (callback) => requestAnimationFrame(callback),
    cancelFrame: (handle) => cancelAnimationFrame(handle),
  },
  maxAttempts = 600,
): () => void {
  let cancelled = false;
  let frame: number | null = null;
  let attempts = 0;

  const reveal = () => {
    if (cancelled) return;
    const element = getElement();
    if (element?.isConnected && element.getClientRects().length > 0) {
      element.scrollIntoView({ behavior: 'smooth', block: 'center' });
      element.focus({ preventScroll: true });
      frame = null;
      return;
    }

    attempts += 1;
    if (attempts >= maxAttempts) {
      frame = null;
      return;
    }
    frame = scheduler.requestFrame(reveal);
  };

  reveal();
  return () => {
    cancelled = true;
    if (frame !== null) scheduler.cancelFrame(frame);
  };
}
