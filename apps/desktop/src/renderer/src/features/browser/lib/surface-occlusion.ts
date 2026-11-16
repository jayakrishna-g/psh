/**
 * Is something painted over the native surface's slot?
 *
 * A `WebContentsView` is composited by the OS above the whole window, so it
 * cannot be clipped or z-ordered by CSS: every dialog, popover, dropdown and
 * toast the app draws over the browser area gets covered by the page instead.
 * The only remedy is to notice and hide the view, which is what this decides.
 *
 * It keys off structure rather than a list of component selectors, because a
 * list goes stale the moment someone adds an overlay. Every overlay in this app
 * is portalled — Base UI renders dialogs, sheets, popovers, selects, menus and
 * tooltips into `document.body` — so anything that is a direct child of `body`
 * and does *not* contain the anchor is, by construction, drawn over the app
 * rather than within it. That covers overlays nobody has written yet.
 *
 * Deliberately geometric, not a hit test. `document.elementFromPoint` answers
 * "what would receive this click", and tooltips and several overlay
 * wrappers `pointer-events: none` — they occlude visually while being invisible
 * to hit testing, which is exactly the case that must not be missed.
 */

/** Overlays mid exit-animation still have a box; ignore ones that cannot paint. */
function isPainting(element: Element): boolean {
  const style = window.getComputedStyle(element);
  return (
    style.display !== 'none'
    && style.visibility !== 'hidden'
    && style.opacity !== '0'
  );
}

function intersects(a: DOMRect, b: DOMRect): boolean {
  return (
    a.left < b.right
    && a.right > b.left
    && a.top < b.bottom
    && a.bottom > b.top
  );
}

/**
 * Whether any portalled overlay covers part of `rect`.
 *
 * Partial overlap counts: a dropdown clipping the top of the page still leaves
 * the page painted over the app's own menu, which is the bug.
 */
export function isAnchorObscured(anchor: HTMLElement, rect: DOMRect): boolean {
  for (const child of [...Array.from(document.body.children), ...inlineOverlays]) {
    // The app's own tree — the anchor lives inside it, so it is not an overlay.
    if (child.contains(anchor)) continue;
    if (!(child instanceof HTMLElement)) continue;
    if (!isPainting(child)) continue;
    if (paintedBoxes(child).some((box) => intersects(box, rect))) return true;
  }
  return false;
}

const hasArea = (box: DOMRect) => box.width >= 1 && box.height >= 1;

/**
 * What a body child paints. A Base UI portal is a wrapper whose overlays
 * (backdrop, positioner, popup) are fixed-positioned, so the wrapper itself
 * measures nothing; its own children are what cover the page. An empty
 * portal root has neither.
 */
function paintedBoxes(child: HTMLElement): DOMRect[] {
  const own = child.getBoundingClientRect();
  if (hasArea(own)) return [own];
  return Array.from(child.children ?? [])
    .filter((inner): inner is HTMLElement => inner instanceof HTMLElement && isPainting(inner))
    .map((inner) => inner.getBoundingClientRect())
    .filter(hasArea);
}

// ── Change notification ──────────────────────────────────────────────────────
//
// One observer for every anchor rather than one each: with several browser tabs
// open the per-anchor cost would otherwise multiply, and they all care about the
// same event. Observe portal descendants and painting attributes as well as
// body children, then filter out unrelated app-tree mutations so streaming
// replies do not trigger a native-layout pass for every token.

type OverlayListener = () => void;

const listeners = new Set<OverlayListener>();
let observer: MutationObserver | null = null;

export function subscribeOverlayChanges(listener: OverlayListener): () => void {
  listeners.add(listener);
  if (!observer) {
    observer = new MutationObserver((mutations) => {
      const relevant = mutations.some(mutation => {
        if (mutation.target === document.body) return true;
        if (!(mutation.target instanceof HTMLElement)) return false;
        if (Array.from(inlineOverlays).some(overlay => overlay.contains(mutation.target) || mutation.target.contains(overlay))) return true;
        if (mutation.target.closest('[data-native-surface-anchor]')) return false;
        let top = mutation.target;
        while (top.parentElement && top.parentElement !== document.body) top = top.parentElement;
        // Portal changes matter even when an existing node merely changes
        // opacity/class/data-state. Streaming changes inside the app tree do not.
        if (!top.querySelector('[data-native-surface-anchor]')) return true;
        return mutation.type === 'attributes' && Boolean(mutation.target.querySelector('[data-native-surface-anchor]'));
      });
      if (!relevant) return;
      for (const notify of listeners) notify();
    });
    // Base UI marks open, closed and mid-animation overlays with data-open,
    // data-closed and data-starting/ending-style (Radix used data-state).
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'data-state', 'data-open', 'data-closed', 'data-starting-style', 'data-ending-style', 'hidden', 'aria-hidden'],
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && observer) {
      observer.disconnect();
      observer = null;
    }
  };
}

// In-tree overlays (a floating panel, say) need the same native-view
// protection as portals, without moving or remounting their React contents.
const inlineOverlays = new Set<HTMLElement>();
export function registerInlineSurfaceOverlay(element: HTMLElement): () => void {
  inlineOverlays.add(element);
  for (const notify of listeners) notify();
  return () => {
    inlineOverlays.delete(element);
    for (const notify of listeners) notify();
  };
}
