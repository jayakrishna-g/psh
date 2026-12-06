/** Browser-safe SHA-256 used to pin an annotation to the displayed revision. */
export async function sha256Text(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export type AnnotationSelectionPoint = {
  x: number;
  y: number;
};

export type AnnotationSelectionRect = {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
};

const ANNOTATION_HIGHLIGHT_NAME = 'cairnly-annotation';

type CustomHighlightRegistry = {
  delete(name: string): boolean;
  set(name: string, highlight: unknown): void;
};

type CustomHighlightConstructor = new (...ranges: AbstractRange[]) => unknown;

const annotationHighlightRanges = new Map<object, readonly Range[]>();

function syncAnnotationHighlights(): boolean {
  const css = (globalThis as typeof globalThis & {
    CSS?: { highlights?: CustomHighlightRegistry };
  }).CSS;
  const HighlightConstructor = (globalThis as typeof globalThis & {
    Highlight?: CustomHighlightConstructor;
  }).Highlight;
  const registry = css?.highlights;
  if (!registry || !HighlightConstructor) return false;

  const ranges = Array.from(annotationHighlightRanges.values()).flat();
  if (ranges.length === 0) {
    registry.delete(ANNOTATION_HIGHLIGHT_NAME);
  } else {
    registry.set(ANNOTATION_HIGHLIGHT_NAME, new HighlightConstructor(...ranges));
  }
  return true;
}

/**
 * Register submitted text ranges with Chromium's CSS Custom Highlight API.
 * A single shared highlight aggregates every mounted annotation surface so
 * one message cannot overwrite the highlight owned by another message.
 */
export function registerAnnotationHighlightRanges(
  owner: object,
  ranges: readonly Range[],
): boolean {
  if (ranges.length === 0) annotationHighlightRanges.delete(owner);
  else annotationHighlightRanges.set(owner, ranges);
  return syncAnnotationHighlights();
}

export function unregisterAnnotationHighlightRanges(owner: object): void {
  annotationHighlightRanges.delete(owner);
  syncAnnotationHighlights();
}

/**
 * React portal events still bubble through their logical React parent even
 * when their DOM target lives elsewhere. Selection capture must only react to
 * events that originated inside the rendered text surface; otherwise typing
 * in the portalled comment editor clears the browser selection and closes it.
 */
export function isAnnotationSelectionSurfaceEvent(
  root: Pick<Node, 'contains'> | null,
  target: EventTarget | null,
): boolean {
  return root != null && target != null && root.contains(target as Node);
}

function squaredDistanceToRect(
  rect: AnnotationSelectionRect,
  point: AnnotationSelectionPoint,
): number {
  const dx = point.x < rect.left
    ? rect.left - point.x
    : point.x > rect.right
      ? point.x - rect.right
      : 0;
  const dy = point.y < rect.top
    ? rect.top - point.y
    : point.y > rect.bottom
      ? point.y - rect.bottom
      : 0;
  return dx * dx + dy * dy;
}

/**
 * Choose the selected line that should own the contextual comment action.
 *
 * A Range bounding box can span several lines and large empty areas. Anchoring
 * to the line nearest the pointer keeps the action next to the user's release
 * point. Keyboard selections use the final rendered line.
 */
export function selectAnnotationAnchorRectIndex(
  rects: readonly AnnotationSelectionRect[],
  point?: AnnotationSelectionPoint,
): number {
  const candidates = rects
    .map((rect, index) => ({ rect, index }))
    .filter(({ rect }) => rect.width > 0 || rect.height > 0);
  if (candidates.length === 0) return -1;
  if (!point) return candidates[candidates.length - 1]!.index;

  let selected = candidates[0]!;
  let selectedDistance = squaredDistanceToRect(selected.rect, point);
  for (const candidate of candidates.slice(1)) {
    const distance = squaredDistanceToRect(candidate.rect, point);
    if (distance <= selectedDistance) {
      selected = candidate;
      selectedDistance = distance;
    }
  }
  return selected.index;
}
