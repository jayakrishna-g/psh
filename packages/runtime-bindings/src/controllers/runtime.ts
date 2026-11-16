import { httpFetch } from '../core/http.js';
/**
 * RuntimeController — wraps runtime spawn/lifecycle and publishes on the EventBus.
 *
 * Composes the existing `createLocalRuntimeCliAdapter` (no rewrite) with:
 *   - bootstrap: spawn the daemon, wait for /health, publish runtime.ready
 *   - background health monitor: poll /health every N seconds, publish
 *     runtime.unhealthy on consecutive failures
 *   - graceful stop: publish runtime.stopped
 *
 * The bus is the only state-mutation channel. Subscribers (the desktop main
 * process IPC forwarder, the renderer's TanStack Query for invalidation, etc.)
 * react to events instead of polling controller methods.
 *
 * Designed to be usable from any client that needs runtime lifecycle
 * coordination — desktop main, ACP adapter, CLI, future VS Code extension.
 *
 * **Scope (intentional):** this controller does NOT do chat data flow. The
 * desktop renderer talks directly to the runtime via TanStack Query and
 * Socket.IO. Main process is not in the chat hot path.
 */

import { fetchRuntimeHealth, type RuntimeHealth } from '../runtime-api/runtime.js';
import type { RuntimeCliAdapter } from '../node-runtime/runtime-cli.js';
import type { EventBus, CoreBusEvent } from '../wire/bus.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RuntimeControllerStatus =
  | 'idle'
  | 'starting'
  | 'ready'
  | 'unhealthy'
  | 'crashed'
  | 'stopped';

export type RuntimeControllerOptions = {
  /** Existing CLI adapter (created via `createLocalRuntimeCliAdapter`). */
  adapter: RuntimeCliAdapter;
  /** Event bus to publish lifecycle events on; any bus whose events include CoreBusEvent. */
  bus: Pick<EventBus<CoreBusEvent>, 'publish'>;
  /**
   * Background health-poll interval in milliseconds. Defaults to 5s.
   * Set to 0 to disable polling (controller becomes spawn-only, no monitor).
   */
  healthPollIntervalMs?: number;
  /**
   * Number of consecutive `/health` failures before publishing `runtime.unhealthy`.
   * Defaults to 3 (= ~15s with the default poll interval).
   */
  unhealthyThreshold?: number;
  /** Optional fetch implementation for testing. */
  fetchImpl?: typeof fetch;
  /** Optional logger for diagnostics. */
  log?: (level: 'info' | 'warn' | 'error' | 'debug', message: string) => void;
};

const DEFAULT_HEALTH_POLL_INTERVAL_MS = 5_000;
const DEFAULT_UNHEALTHY_THRESHOLD = 3;

// ---------------------------------------------------------------------------
// RuntimeController
// ---------------------------------------------------------------------------

export class RuntimeController {
  private readonly adapter: RuntimeCliAdapter;
  private readonly bus: Pick<EventBus<CoreBusEvent>, 'publish'>;
  private readonly healthPollIntervalMs: number;
  private readonly unhealthyThreshold: number;
  private readonly fetchImpl: typeof fetch;
  private readonly log: (level: 'info' | 'warn' | 'error' | 'debug', message: string) => void;

  private _status: RuntimeControllerStatus = 'idle';
  private _runtimeUrl: string | null = null;
  private _pid: number | null = null;
  private _port: number | null = null;
  private _version: string | null = null;

  // Background health monitor state
  private healthMonitorTimer: ReturnType<typeof setInterval> | null = null;
  private consecutiveHealthFailures = 0;

  constructor(opts: RuntimeControllerOptions) {
    this.adapter = opts.adapter;
    this.bus = opts.bus;
    this.healthPollIntervalMs = opts.healthPollIntervalMs ?? DEFAULT_HEALTH_POLL_INTERVAL_MS;
    this.unhealthyThreshold = opts.unhealthyThreshold ?? DEFAULT_UNHEALTHY_THRESHOLD;
    this.fetchImpl = opts.fetchImpl ?? httpFetch;
    this.log = opts.log ?? (() => {});
  }

  // -----------------------------------------------------------------
  // Public read-only state (snapshot — for code that needs it without subscribing)
  // -----------------------------------------------------------------

  get status(): RuntimeControllerStatus {
    return this._status;
  }

  get runtimeUrl(): string | null {
    return this._runtimeUrl;
  }

  get pid(): number | null {
    return this._pid;
  }

  get port(): number | null {
    return this._port;
  }

  get version(): string | null {
    return this._version;
  }

  // -----------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------

  /**
   * Spawn the runtime daemon if not already running, wait for `/health`,
   * publish `runtime.ready`, start background health monitoring.
   *
   * Idempotent: if the runtime is already ready, returns its URL without
   * re-spawning. If a previous attempt left state in `crashed`/`stopped`,
   * resets to `starting` and bootstraps fresh.
   */
  async start(): Promise<string> {
    if (this._status === 'ready' && this._runtimeUrl) {
      return this._runtimeUrl;
    }
    this._status = 'starting';
    this.publish({ type: 'runtime.starting' });
    this.log('info', 'Bootstrapping runtime daemon');

    let runtimeUrl: string;
    try {
      runtimeUrl = await this.adapter.ensureReady();
    } catch (err) {
      this._status = 'crashed';
      const message = err instanceof Error ? err.message : String(err);
      this.log('error', `Runtime bootstrap failed: ${message}`);
      this.publish({ type: 'runtime.crashed', pid: 0, exitCode: null });
      throw err;
    }

    // Pull pid/port/version from the adapter status. Best-effort — these
    // are nice-to-haves on the bus payload, not load-bearing.
    try {
      const status = await this.adapter.status();
      this._pid = status.pid;
      this._port = status.port;
      this._version = status.version;
    } catch {
      // Status read failure shouldn't tear down a successfully-bootstrapped runtime.
      // Leave the fields as null and proceed.
    }

    this._runtimeUrl = runtimeUrl;
    this._status = 'ready';
    this.publish({
      type: 'runtime.ready',
      runtimeUrl,
      pid: this._pid ?? 0,
      port: this._port ?? 0,
      version: this._version ?? 'unknown',
    });
    this.startHealthMonitor();
    return runtimeUrl;
  }

  /**
   * Restart the runtime daemon. Stops the current monitor, calls
   * `adapter.restart()`, re-runs the post-bootstrap publish path. Used
   * after applying a runtime update.
   */
  async restart(): Promise<string> {
    this.stopHealthMonitor();
    this._status = 'starting';
    this.publish({ type: 'runtime.starting' });
    this.log('info', 'Restarting runtime daemon');

    let runtimeUrl: string;
    try {
      runtimeUrl = await this.adapter.restart();
    } catch (err) {
      this._status = 'crashed';
      const message = err instanceof Error ? err.message : String(err);
      this.log('error', `Runtime restart failed: ${message}`);
      this.publish({ type: 'runtime.crashed', pid: this._pid ?? 0, exitCode: null });
      throw err;
    }

    try {
      const status = await this.adapter.status();
      this._pid = status.pid;
      this._port = status.port;
      this._version = status.version;
    } catch {
      // Same fallback as start().
    }

    this._runtimeUrl = runtimeUrl;
    this._status = 'ready';
    this.publish({
      type: 'runtime.ready',
      runtimeUrl,
      pid: this._pid ?? 0,
      port: this._port ?? 0,
      version: this._version ?? 'unknown',
    });
    this.startHealthMonitor();
    return runtimeUrl;
  }

  /**
   * Stop the runtime daemon and the background health monitor. Publishes
   * `runtime.stopped`. Safe to call when already stopped — becomes a no-op.
   */
  async stop(): Promise<void> {
    this.stopHealthMonitor();
    if (this._status === 'idle' || this._status === 'stopped') {
      return;
    }
    try {
      await this.adapter.stop();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log('warn', `Runtime stop failed: ${message}`);
    }
    this._status = 'stopped';
    this._runtimeUrl = null;
    this.publish({ type: 'runtime.stopped' });
  }

  // -----------------------------------------------------------------
  // Background health monitor
  // -----------------------------------------------------------------

  /**
   * Start polling `/health` on a fixed interval. Publishes `runtime.unhealthy`
   * after `unhealthyThreshold` consecutive failures. Recovers silently on
   * the next successful poll (publishes `runtime.ready` again).
   *
   * Idempotent — calling start when a monitor is already running is a no-op.
   */
  startHealthMonitor(): void {
    if (this.healthPollIntervalMs <= 0) return;
    if (this.healthMonitorTimer != null) return;
    if (this._runtimeUrl == null) return;

    this.consecutiveHealthFailures = 0;
    this.healthMonitorTimer = setInterval(() => {
      void this.pollOnce();
    }, this.healthPollIntervalMs);
  }

  stopHealthMonitor(): void {
    if (this.healthMonitorTimer != null) {
      clearInterval(this.healthMonitorTimer);
      this.healthMonitorTimer = null;
    }
    this.consecutiveHealthFailures = 0;
  }

  /**
   * Run one health check. Exposed for tests and for the desktop main to
   * trigger a synchronous re-check after a known event (auth scope change,
   * tunnel reconnect, etc).
   */
  async pollOnce(): Promise<RuntimeHealth | null> {
    if (this._runtimeUrl == null) return null;
    const health = await fetchRuntimeHealth(this._runtimeUrl, this.fetchImpl);
    if (health == null || health.ok === false) {
      this.consecutiveHealthFailures += 1;
      if (
        this.consecutiveHealthFailures >= this.unhealthyThreshold &&
        this._status === 'ready'
      ) {
        this._status = 'unhealthy';
        this.publish({
          type: 'runtime.unhealthy',
          runtimeUrl: this._runtimeUrl,
          reason: `${this.consecutiveHealthFailures} consecutive /health failures`,
        });
      }
      return null;
    }

    // Recovery: previously unhealthy, now passing health checks.
    if (this._status === 'unhealthy') {
      this._status = 'ready';
      this.publish({
        type: 'runtime.ready',
        runtimeUrl: this._runtimeUrl,
        pid: this._pid ?? 0,
        port: this._port ?? 0,
        version: this._version ?? 'unknown',
      });
    }
    this.consecutiveHealthFailures = 0;
    return health;
  }

  // -----------------------------------------------------------------
  // Internal
  // -----------------------------------------------------------------

  private publish(event: CoreBusEvent): void {
    this.bus.publish(event);
  }
}
