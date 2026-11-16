/**
 * Who still wants a native browser view.
 *
 * A `WebContentsView` is not in the DOM, so nothing about closing the UI that
 * showed it destroys it. Ownership used to be implicit — a view lived as long as
 * some renderer surface happened to reference it — which meant the main process
 * had to *detect* abandonment from the outside, and every case it could not
 * detect became its own teardown branch (pane closed, panel re-keyed, renderer
 * reloaded, snapshot says it's gone...). Each of those was a guess, and the bugs
 * were the guesses that missed.
 *
 * Here interest is declared instead of inferred: a holder takes a lease and is
 * responsible for dropping it. Destruction then has exactly one cause — the last
 * holder let go.
 *
 * Two deliberate choices:
 *
 * - Holders are **named and idempotent** rather than a plain refcount. A panel
 *   that re-registers (returning to a chat, a React remount) must not add a
 *   second count it will never drop, and when something does leak, the holder
 *   name says who.
 * - Release is **deferred one turn** and re-checked. Handing a view between
 *   surfaces releases the old holder and acquires the new one, in that order; a
 *   synchronous destroy would kill the view in between.
 */

/** Who is holding a view. Named so a leak names its own culprit. */
export type BrowserViewHolder = string;

/** The dock panel showing the view. Dropped when the panel is removed. */
export const PANEL_HOLDER: BrowserViewHolder = 'panel';

/**
 * An agent tool call in flight against the view.
 *
 * Held for the duration so closing the tab mid-call cannot pull the page out
 * from under CDP; the close still happens, just once the call finishes.
 */
export const AGENT_HOLDER: BrowserViewHolder = 'agent';

export class BrowserViewLeases {
  private readonly holders = new Map<string, Set<BrowserViewHolder>>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * @param onRelinquished Invoked once the last holder has let go and nothing
   *   re-acquired in the interim. This is the only place a view should be torn
   *   down.
   */
  constructor(private readonly onRelinquished: (browserId: string) => void) {}

  acquire(browserId: string, holder: BrowserViewHolder): void {
    const existing = this.holders.get(browserId);
    if (existing) existing.add(holder);
    else this.holders.set(browserId, new Set([holder]));
    // Re-acquired before the deferred check ran: the view is wanted after all.
    const timer = this.pending.get(browserId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.pending.delete(browserId);
    }
  }

  release(browserId: string, holder: BrowserViewHolder): void {
    const holders = this.holders.get(browserId);
    if (!holders || !holders.delete(holder)) return;
    if (holders.size > 0) return;
    this.scheduleRelinquish(browserId);
  }

  /** Drop every holder — the window is going away, or the whole app is. */
  releaseAll(browserId: string): void {
    const holders = this.holders.get(browserId);
    if (!holders || holders.size === 0) return;
    holders.clear();
    this.scheduleRelinquish(browserId);
  }

  /** Every id currently holding at least one lease. */
  held(): string[] {
    return Array.from(this.holders.keys()).filter((id) => (this.holders.get(id)?.size ?? 0) > 0);
  }

  holdersOf(browserId: string): readonly BrowserViewHolder[] {
    return Array.from(this.holders.get(browserId) ?? []);
  }

  isHeld(browserId: string): boolean {
    return (this.holders.get(browserId)?.size ?? 0) > 0;
  }

  isHeldBy(browserId: string, holder: BrowserViewHolder): boolean {
    return this.holders.get(browserId)?.has(holder) === true;
  }

  /**
   * Drop all bookkeeping for a view without relinquishing it.
   *
   * For a view that is already gone — the page crashed, or the window took it
   * down — where firing teardown again would be pointless.
   */
  forget(browserId: string): void {
    const timer = this.pending.get(browserId);
    if (timer !== undefined) clearTimeout(timer);
    this.pending.delete(browserId);
    this.holders.delete(browserId);
  }

  private scheduleRelinquish(browserId: string): void {
    if (this.pending.has(browserId)) return;
    const timer = setTimeout(() => {
      this.pending.delete(browserId);
      // A holder may have arrived while this was queued (a view handed from one
      // surface to another releases before the new one acquires).
      if (this.isHeld(browserId)) return;
      this.holders.delete(browserId);
      this.onRelinquished(browserId);
    }, 0);
    // Teardown must not be what keeps the process alive at quit.
    timer.unref?.();
    this.pending.set(browserId, timer);
  }
}
