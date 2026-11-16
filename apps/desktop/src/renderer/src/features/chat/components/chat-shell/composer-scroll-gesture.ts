/**
 * When a scroll through the transcript rests the composer: T3 Code's
 * composerScrollGesture.ts. Wheel events within 120ms of each other are one
 * gesture; once a gesture has moved the transcript 24px the composer rests.
 * A gesture that cannot move the transcript, or that runs on toward the end
 * the transcript already shows, never counts.
 *
 * Portions copyright (c) 2026 T3 Tools Inc., used under the MIT License
 * (https://github.com/pingdotgg/t3code/blob/main/LICENSE).
 */

export const COMPOSER_SCROLL_REST_THRESHOLD_PX = 24;
export const COMPOSER_SCROLL_GESTURE_RESET_MS = 120;

export type ComposerScrollGesture = {
  accumulatedDeltaPx: number;
  lastEventAt: number;
};

export function createComposerScrollGesture(): ComposerScrollGesture {
  return { accumulatedDeltaPx: 0, lastEventAt: Number.NEGATIVE_INFINITY };
}

/** Records one wheel event; true when the gesture should rest the composer now. */
export function recordComposerScrollGesture(
  gesture: ComposerScrollGesture,
  input: {
    now: number;
    deltaPx: number;
    /** The transcript can move in the wheel's direction. */
    canScroll: boolean;
    /** Downward, with the transcript already at its end. */
    towardShownEnd: boolean;
  },
): boolean {
  if (input.now - gesture.lastEventAt > COMPOSER_SCROLL_GESTURE_RESET_MS) {
    gesture.accumulatedDeltaPx = 0;
  }
  gesture.lastEventAt = input.now;
  if (!input.canScroll || input.towardShownEnd) {
    gesture.accumulatedDeltaPx = 0;
    return false;
  }
  gesture.accumulatedDeltaPx += input.deltaPx;
  if (gesture.accumulatedDeltaPx < COMPOSER_SCROLL_REST_THRESHOLD_PX) return false;
  gesture.accumulatedDeltaPx = 0;
  return true;
}

/** A wheel event's distance in pixels, whatever unit the device reports. */
export function wheelDeltaPx(event: Pick<WheelEvent, 'deltaY' | 'deltaMode'>, pageHeight: number): number {
  const lines = event.deltaMode === 1 ? 16 : 1;
  const unit = event.deltaMode === 2 ? pageHeight : lines;
  return Math.abs(event.deltaY) * unit;
}
