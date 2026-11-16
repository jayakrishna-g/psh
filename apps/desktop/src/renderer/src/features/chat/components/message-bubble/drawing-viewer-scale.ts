/**
 * Scale rules for the large view of a drawing (`drawing-viewer.tsx`). Pure so
 * node:test can cover them.
 *
 * Scales are relative to the drawing's natural size (its viewBox in CSS
 * pixels): 1 draws it at the size its author laid it out.
 */

export interface Size {
  width: number;
  height: number;
}

export const MIN_DRAWING_SCALE = 0.1;
export const MAX_DRAWING_SCALE = 8;
/** The opening view never enlarges a drawing past this, even a small one that would fit larger. */
export const MAX_OPENING_SCALE = 2;
/**
 * A drawing too big to fit whole opens at most this large (and scrolls), so
 * its labels read a little larger than in the reply without becoming poster-sized.
 */
export const READING_SCALE = 1.25;
/** One zoom-button step or keypress. */
export const DRAWING_ZOOM_STEP = 1.25;

export function clampDrawingScale(scale: number): number {
  return Math.min(MAX_DRAWING_SCALE, Math.max(MIN_DRAWING_SCALE, scale));
}

/** The scale at which the whole drawing fits the stage. */
export function containScale(natural: Size, stage: Size): number {
  if (natural.width <= 0 || natural.height <= 0) return 1;
  return clampDrawingScale(Math.min(stage.width / natural.width, stage.height / natural.height));
}

/**
 * The scale the large view opens at. A drawing that fits whole at a readable
 * size is shown whole, as large as the stage allows up to
 * `MAX_OPENING_SCALE`. One that does not (a long sequence diagram) opens at
 * `READING_SCALE`, or the stage's width if that is narrower, and scrolls,
 * instead of shrinking until its labels are unreadable.
 */
export function openingScale(natural: Size, stage: Size): number {
  if (natural.width <= 0 || natural.height <= 0) return 1;
  const fitWidth = stage.width / natural.width;
  const whole = Math.min(containScale(natural, stage), MAX_OPENING_SCALE);
  return clampDrawingScale(Math.min(fitWidth, Math.max(whole, READING_SCALE)));
}

/**
 * The scroll position that keeps the drawing point under `anchor` (a point in
 * the stage, in CSS pixels) in place when the scale changes. `offset` is how
 * far the drawing is inset in the scrolled content (it is centred while it is
 * smaller than the stage), before and after.
 */
export function scrollAfterZoom(
  scroll: { left: number; top: number },
  anchor: { x: number; y: number },
  from: number,
  to: number,
  offset: { before: { x: number; y: number }; after: { x: number; y: number } },
): { left: number; top: number } {
  const pointX = (scroll.left + anchor.x - offset.before.x) / from;
  const pointY = (scroll.top + anchor.y - offset.before.y) / from;
  return {
    left: Math.max(0, pointX * to + offset.after.x - anchor.x),
    top: Math.max(0, pointY * to + offset.after.y - anchor.y),
  };
}

/** How far a drawing of `drawn` size is inset to sit centred in `stage`. */
export function centredOffset(drawn: Size, stage: Size): { x: number; y: number } {
  return { x: Math.max(0, (stage.width - drawn.width) / 2), y: Math.max(0, (stage.height - drawn.height) / 2) };
}
