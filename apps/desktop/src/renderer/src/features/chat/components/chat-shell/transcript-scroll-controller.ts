/**
 * Transcript scroll behavior, modeled on shadcn's Message Scroller:
 *
 * - follow:   stay on the live edge while output streams in.
 * - anchored: a just-sent turn sits near the top with a peek of the previous
 *             turn, and the view holds still while the reply streams into the
 *             room below it. Once the reply fills that room, follow resumes.
 * - free:     the reader scrolled away; nothing moves on its own.
 *
 * shadcn discovers turn anchors from direct children of its content element.
 * The chat transcript is virtualized inside a single sizing element, so this
 * controller does the same geometry against row positions supplied by the
 * virtualizer. It is framework-free: the surface adapts it to the DOM, and
 * tests drive it with plain numbers.
 */

export type TranscriptScrollMode = 'follow' | 'anchored' | 'free';

export type TranscriptScrollSurface = {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  scrollTo(top: number, behavior: ScrollBehavior): void;
  /**
   * Bottom of the real transcript (rows plus trailing padding, spacer
   * excluded) in scroll coordinates. Measured, not derived from
   * scrollHeight: a short chat's scrollHeight is clamped to the viewport.
   */
  contentBottom(): number;
  /** Top of a transcript row in scroll coordinates, or null if unknown. */
  rowTop(key: string): number | null;
  /** Height of the room kept below the transcript for an anchored turn. */
  setSpacer(height: number): void;
};

/** Where to put the reader when a transcript opens or is revisited. */
export type TranscriptScrollPosition =
  | { mode: 'follow' }
  | { mode: 'anchored'; anchorKey: string; scrollTop: number }
  | { mode: 'free'; anchorKey: string | null; anchorOffset: number; scrollTop: number };

/** Space kept above a newly anchored turn so the previous turn peeks in. */
export const TURN_ANCHOR_PEEK_PX = 64;
/** Distance from the end that still counts as the live edge. */
export const SCROLL_EDGE_THRESHOLD_PX = 8;
/**
 * Scrolling back down to within this distance of the end resumes following,
 * as T3 Code's re-arm band: streamed growth can leave the view a few pixels
 * short for a frame, and the reader should not have to hit the exact end.
 */
export const FOLLOW_REARM_THRESHOLD_PX = 40;
/** Scroll events inside this window after our own scroll are not the user's. */
export const PROGRAMMATIC_SCROLL_WINDOW_MS = 180;

type ControllerOptions = {
  now?: () => number;
  peek?: number;
  edgeThreshold?: number;
  initialMode?: TranscriptScrollMode;
};

export class TranscriptScrollController {
  private currentMode: TranscriptScrollMode;
  private anchorKey: string | null = null;
  /** Scroll coordinate the room below the transcript reaches; null = none. */
  private roomBottom: number | null = null;
  private spacer = 0;
  private lastScrollTop = 0;
  private programmaticUntil = 0;
  private readonly now: () => number;
  private readonly peek: number;
  private readonly edge: number;

  constructor(private readonly surface: TranscriptScrollSurface, options: ControllerOptions = {}) {
    this.now = options.now ?? (() => performance.now());
    this.peek = options.peek ?? TURN_ANCHOR_PEEK_PX;
    this.edge = options.edgeThreshold ?? SCROLL_EDGE_THRESHOLD_PX;
    this.currentMode = options.initialMode ?? 'follow';
    this.lastScrollTop = surface.scrollTop;
  }

  get mode(): TranscriptScrollMode {
    return this.currentMode;
  }

  get anchoredKey(): string | null {
    return this.currentMode === 'anchored' ? this.anchorKey : null;
  }

  /** Lift a just-sent turn near the top and hold it while the reply grows. */
  anchorTurn(key: string): void {
    this.anchorKey = key;
    this.currentMode = 'anchored';
    this.roomBottom = null;
    this.layout();
  }

  /** Jump to the live edge and keep following it. */
  scrollToEnd(behavior: ScrollBehavior = 'auto'): void {
    this.currentMode = 'follow';
    this.anchorKey = null;
    this.applyEnd(behavior);
  }

  /**
   * Scroll-away intent from the user always wins. A scroll gesture (wheel,
   * touch, keys) on a transcript too short to scroll moves nothing, and no
   * scroll event would ever follow to resume, so it keeps the live edge:
   * otherwise the reply that later outgrows the view would not be followed.
   * Pressing or selecting on the rows always takes over.
   */
  releaseForUser({ gesture = false }: { gesture?: boolean } = {}): void {
    if (this.currentMode === 'free') return;
    if (gesture && this.currentMode === 'follow' && !this.canScroll()) return;
    this.freezeRoom();
    this.currentMode = 'free';
  }

  /** Content or viewport geometry changed. */
  layout(): void {
    if (this.currentMode === 'anchored') {
      this.applyAnchor();
      return;
    }
    this.updateRoom();
    if (this.currentMode === 'follow') this.applyEnd('auto');
  }

  /** Native scroll event: detects scrolling away from, or back to, the edge. */
  onScroll(): void {
    const top = this.surface.scrollTop;
    const movedUp = top < this.lastScrollTop - 0.5;
    this.lastScrollTop = top;
    if (this.now() < this.programmaticUntil) return;

    if (this.currentMode === 'follow') {
      if (movedUp && this.distanceToEnd() > this.edge) this.currentMode = 'free';
      return;
    }
    if (this.currentMode === 'anchored') {
      const target = this.anchorTarget();
      // A shrinking document (a row measured smaller than its estimate)
      // makes the browser clamp scrollTop to the new end. That is not the
      // reader leaving the turn: rebuild the room and hold the anchor.
      const clamped = target !== null && top < target && this.isAtEnd();
      if (clamped) this.applyAnchor();
      else if (target === null || Math.abs(top - target) > this.edge) this.releaseForUser();
      return;
    }
    // Back near the end on the way down: follow again.
    if (!movedUp && this.distanceToEnd() <= FOLLOW_REARM_THRESHOLD_PX) this.currentMode = 'follow';
  }

  distanceToEnd(): number {
    return Math.max(0, this.maxScrollTop() - this.surface.scrollTop);
  }

  isAtEnd(): boolean {
    return this.distanceToEnd() <= this.edge;
  }

  /** Whether the transcript is long enough to scroll at all. */
  canScroll(): boolean {
    return this.maxScrollTop() > this.edge;
  }

  /** Re-applies a remembered position; unknown rows fall back safely. */
  restore(position: TranscriptScrollPosition): void {
    if (position.mode === 'follow') {
      this.scrollToEnd('auto');
      return;
    }
    if (position.mode === 'anchored' && this.surface.rowTop(position.anchorKey) !== null) {
      this.anchorTurn(position.anchorKey);
      return;
    }
    // A free position, or an anchor whose row is gone: land on the same row
    // when it still exists, else on the same offset.
    this.currentMode = 'free';
    this.anchorKey = null;
    const rowTop = position.mode === 'free' && position.anchorKey
      ? this.surface.rowTop(position.anchorKey)
      : null;
    const top = rowTop !== null && position.mode === 'free'
      ? rowTop + position.anchorOffset
      : position.scrollTop;
    this.scrollTo(Math.min(top, this.maxScrollTop()), 'auto');
    if (this.isAtEnd()) this.currentMode = 'follow';
  }

  private anchorTarget(): number | null {
    if (!this.anchorKey) return null;
    const rowTop = this.surface.rowTop(this.anchorKey);
    return rowTop === null ? null : Math.max(0, rowTop - this.peek);
  }

  private applyAnchor(): void {
    const target = this.anchorTarget();
    if (target === null) {
      // The anchored row vanished (history reloaded); keep the reader live.
      this.scrollToEnd('auto');
      return;
    }
    const needed = Math.max(0, Math.ceil(target + this.surface.clientHeight - this.surface.contentBottom()));
    if (needed <= 0) {
      // The reply filled the room below the turn: follow it from here on.
      this.roomBottom = null;
      this.setSpacer(0);
      this.scrollToEnd('auto');
      return;
    }
    this.roomBottom = target + this.surface.clientHeight;
    this.setSpacer(needed);
    this.scrollTo(target, 'auto');
  }

  /**
   * Keep an existing room stable once the anchor is let go, shrinking it only
   * as real content grows into it. Dropping it at once would yank the view.
   */
  private updateRoom(): void {
    if (this.roomBottom === null) return;
    const needed = Math.max(0, Math.ceil(this.roomBottom - this.surface.contentBottom()));
    if (needed === 0) this.roomBottom = null;
    this.setSpacer(needed);
  }

  private freezeRoom(): void {
    if (this.spacer > 0) this.roomBottom = this.surface.contentBottom() + this.spacer;
  }

  private applyEnd(behavior: ScrollBehavior): void {
    this.updateRoom();
    this.scrollTo(this.maxScrollTop(), behavior);
  }

  private maxScrollTop(): number {
    return Math.max(0, this.surface.scrollHeight - this.surface.clientHeight);
  }

  private setSpacer(height: number): void {
    if (height === this.spacer) return;
    this.spacer = height;
    this.surface.setSpacer(height);
  }

  private scrollTo(top: number, behavior: ScrollBehavior): void {
    const next = Math.max(0, top);
    if (Math.abs(this.surface.scrollTop - next) <= 0.5) return;
    this.programmaticUntil = this.now() + PROGRAMMATIC_SCROLL_WINDOW_MS;
    this.surface.scrollTo(next, behavior);
    this.lastScrollTop = next;
  }
}

/**
 * First visit to a chat: shadcn's "last-anchor" rule. Open at the latest
 * user turn with its reply below, or at the end when that turn already fits.
 */
export function openingTranscriptPosition({
  lastUserKey,
  lastUserTop,
  scrollHeight,
  clientHeight,
  isStreaming,
}: {
  lastUserKey: string | null;
  lastUserTop: number | null;
  scrollHeight: number;
  clientHeight: number;
  isStreaming: boolean;
}): TranscriptScrollPosition {
  // A live turn is worth watching; open it on the live edge.
  if (isStreaming || !lastUserKey || lastUserTop === null) return { mode: 'follow' };
  if (scrollHeight - lastUserTop <= clientHeight) return { mode: 'follow' };
  return {
    mode: 'free',
    anchorKey: lastUserKey,
    anchorOffset: -TURN_ANCHOR_PEEK_PX,
    scrollTop: Math.max(0, lastUserTop - TURN_ANCHOR_PEEK_PX),
  };
}
