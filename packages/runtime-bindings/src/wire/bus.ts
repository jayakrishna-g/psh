/**
 * In-process typed event bus.
 *
 * NOT the Socket.IO wire — this is the pub/sub the desktop Electron main
 * process uses to coordinate between in-process subsystems (RuntimeController,
 * AuthController) and forward lifecycle events to the renderer over IPC.
 *
 * The class is **generic** over its event union, so each client can extend
 * the base set with its own client-specific events:
 *
 *   // Shared library:
 *   const bus = new EventBus<CoreBusEvent>();
 *
 *   // Desktop:
 *   type DesktopEvent =
 *     | CoreBusEvent
 *     | { type: 'workspace.activated'; workspaceId: string; runtimeUrl: string }
 *     | { type: 'tunnel.connected'; workspaceId: string; localPort: number };
 *   const bus = new EventBus<DesktopEvent>();
 *
 * The base `CoreBusEvent` only includes events that flow through the desktop
 * main process (runtime spawn/lifecycle, auth flow). It deliberately excludes
 * everything the renderer handles directly via TanStack Query + `socket.io-client`:
 *
 *   - Chat streaming events (the renderer subscribes to Socket.IO directly)
 *   - Chat CRUD (TanStack Query against the runtime HTTP API)
 *   - Per-chat state (TanStack Query owns this)
 *   - MCP errors during streaming (Socket.IO event, renderer handles)
 *
 * Workspace switching, SSH tunnels, and chat tabs are desktop-only multi-window
 * UI concerns and live in `desktop-client/src/main/desktop-bus.ts` as a
 * `DesktopBusEvent` union extending `CoreBusEvent`.
 */

/**
 * Base events that flow through the Electron main process and need to fan out
 * to in-process subsystems and the renderer (via IPC forwarding).
 */
export type CoreBusEvent =
  // Runtime lifecycle — main process spawns and watches the runtime daemon
  | { type: 'runtime.starting' }
  | { type: 'runtime.ready'; runtimeUrl: string; pid: number; port: number; version: string }
  | { type: 'runtime.unhealthy'; runtimeUrl: string; reason: string }
  | { type: 'runtime.crashed'; pid: number; exitCode?: number | null }
  | { type: 'runtime.stopped' }
  // Auth — main process owns the OAuth callback when it requires opening an external browser
  | { type: 'auth.login_started' }
  | { type: 'auth.logged_in'; user: { id: string; username?: string; email?: string } }
  | { type: 'auth.logged_out' }
  | { type: 'auth.error'; reason: string };

/** Constraint for any event type usable with the bus: must have a string `type` discriminator. */
export type BusEventLike = { type: string };

/** A handler receives the narrowed event variant for its subscribed type. */
export type BusHandler<E extends BusEventLike, T extends E['type']> = (
  event: Extract<E, { type: T }>,
) => void;

/** Subscription handle — call to unsubscribe. */
export type Subscription = () => void;

/**
 * Minimal in-process pub/sub. Generic over the event union so clients can
 * extend `CoreBusEvent` with their own variants. No persistence, no async
 * handlers (handlers are sync; if you need async work, kick a Promise from
 * inside).
 *
 * Why not Effect or RxJS: ~80 LOC for the same outcome, no dep, no learning curve.
 *
 * Internal storage uses untyped wrappers so the generic typed `on<T>` API
 * stays type-safe at the boundary without fighting TypeScript's contravariant
 * parameter checking.
 */
export class EventBus<E extends BusEventLike = CoreBusEvent> {
  private handlers = new Map<E['type'], Set<(event: E) => void>>();
  private wildcardHandlers = new Set<(event: E) => void>();

  /** Subscribe to a specific event type. Returns an unsubscribe function. */
  on<T extends E['type']>(type: T, handler: BusHandler<E, T>): Subscription {
    let set = this.handlers.get(type);
    if (!set) {
      set = new Set();
      this.handlers.set(type, set);
    }
    // Wrap so we store a uniform `(event: E) => void` regardless of T.
    // The runtime guarantee that `event.type === type` makes the cast safe.
    const wrapper = (event: E): void => {
      handler(event as Extract<E, { type: T }>);
    };
    set.add(wrapper);
    return () => {
      const current = this.handlers.get(type);
      if (!current) return;
      current.delete(wrapper);
      if (current.size === 0) this.handlers.delete(type);
    };
  }

  /** Subscribe to every event. Used by the IPC layer to forward to the renderer. */
  onAny(handler: (event: E) => void): Subscription {
    this.wildcardHandlers.add(handler);
    return () => {
      this.wildcardHandlers.delete(handler);
    };
  }

  /** Publish an event. Synchronous fan-out; handler exceptions are isolated. */
  publish(event: E): void {
    const set = this.handlers.get(event.type);
    if (set) {
      for (const handler of set) {
        try {
          handler(event);
        } catch (err) {
          // Don't let one handler break the fan-out. Log and continue.
          console.error(`[EventBus] handler for ${event.type} threw:`, err);
        }
      }
    }
    for (const handler of this.wildcardHandlers) {
      try {
        handler(event);
      } catch (err) {
        console.error(`[EventBus] wildcard handler threw on ${event.type}:`, err);
      }
    }
  }

  /** Number of subscribers (mostly for tests). */
  size(): number {
    let total = this.wildcardHandlers.size;
    for (const set of this.handlers.values()) total += set.size;
    return total;
  }

  /** Drop all subscribers. Mostly for tests; production code uses unsubscribe handles. */
  clear(): void {
    this.handlers.clear();
    this.wildcardHandlers.clear();
  }
}
