import { BackoffPolicy } from './backoff-policy.js';
import {
  sameRuntimeConnectivityStatus,
  type RuntimeConnectivityStatus,
} from './connectivity.js';
import type {
  RuntimeProbe,
  RuntimeProbeSnapshot,
} from './runtime-probe.js';

const AUTOMATIC_RETRY_NOTIFICATION_ATTEMPT = 10;

export type RuntimeSupervisorStatus =
  | 'idle'
  | 'monitoring'
  | 'unhealthy'
  | 'restarting'
  | 'repair_required';

export type RuntimeSupervisorState = {
  status: RuntimeSupervisorStatus;
  runtimeUrl: string | null;
  restartAttempt: number;
  nextRetryAt: number | null;
  lastReason: string | null;
  /**
   * Gateway reachability as reported by the runtime's background health check.
   * `true` = reachable, `false` = unreachable, `null` = unknown / not yet checked.
   */
  gatewayReachable: boolean | null;
  connectivity: RuntimeConnectivityStatus | null;
};

export type RuntimeSupervisorIssueAction =
  | 'runtime.restart'
  | 'runtime.repair'
  | 'runtime.rebuildDatabase'
  | 'diagnostics.copy'
  /** User-initiated last resort from Diagnostics; never offered for migration failures. */
  | 'app.reset';

export type RuntimeSupervisorIssue = {
  severity: 'warning' | 'error' | 'critical';
  title: string;
  message: string;
  retryable: boolean;
  details?: unknown;
  requestId?: string | null;
  actions: RuntimeSupervisorIssueAction[];
};

export type RuntimeSupervisorOptions = {
  probe: RuntimeProbe;
  backoff?: BackoffPolicy;
  pollIntervalMs?: number;
  unhealthyThreshold?: number;
  restartRuntime: (reason: string) => Promise<string | null>;
  /** Automatic recovery asks the CLI to ensure readiness without requesting a restart. */
  ensureRuntime: (reason: string) => Promise<string | null>;
  emitIssue: (issue: RuntimeSupervisorIssue) => void;
  onStateChange?: (state: RuntimeSupervisorState) => void;
  /** Desktop app version. When set, the supervisor compares it against the
   *  runtime version from `/health` to detect version mismatch. */
  clientVersion?: string;
  /** Fired when `/health` reports a runtime version that differs from clientVersion. */
  onVersionMismatch?: (runtimeVersion: string, clientVersion: string) => void;
};

export class RuntimeSupervisor {
  private readonly probe: RuntimeProbe;
  private readonly backoff: BackoffPolicy;
  private readonly pollIntervalMs: number;
  private readonly unhealthyThreshold: number;
  private readonly ensureRuntime: (reason: string) => Promise<string | null>;
  private readonly restartRuntime: (reason: string) => Promise<string | null>;
  private readonly emitIssue: (issue: RuntimeSupervisorIssue) => void;
  private readonly onStateChange?: (state: RuntimeSupervisorState) => void;
  private readonly clientVersion: string | null;
  private readonly onVersionMismatch?: (runtimeVersion: string, clientVersion: string) => void;

  private runtimeUrl: string | null = null;
  private status: RuntimeSupervisorStatus = 'idle';
  private restartAttempt = 0;
  private nextRetryAt: number | null = null;
  private lastReason: string | null = null;
  private gatewayReachable: boolean | null = null;
  private connectivity: RuntimeConnectivityStatus | null = null;
  private gatewayEpoch = 0;
  private gatewayRecheckPromise: Promise<boolean> | null = null;
  private consecutiveFailures = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private recovering = false;
  /**
   * Re-entrancy guard for {@link pollOnce}. The poll fires every
   * `pollIntervalMs` (default 5 s) but each `probe.snapshot()` call has a 2 s
   * read timeout — under network stress it can take longer to settle. Without
   * this guard, the next setInterval tick fires while the previous probe is
   * still in flight, wasting connections and racing the consecutive-failure
   * counter.
   */
  private polling = false;
  /**
   * In `repair_required`, we still probe periodically — at 1/12 the normal
   * cadence — so a transient failure that clears externally (user restarts
   * via Activity Monitor, NFS hiccup heals, etc.) is detected without a
   * required user click. `lastBackgroundPollAt` throttles those checks.
   */
  private lastBackgroundPollAt = 0;
  private readonly backgroundPollIntervalMs = 60_000;

  constructor(options: RuntimeSupervisorOptions) {
    this.probe = options.probe;
    this.backoff = options.backoff ?? new BackoffPolicy();
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.unhealthyThreshold = options.unhealthyThreshold ?? 3;
    this.restartRuntime = options.restartRuntime;
    this.ensureRuntime = options.ensureRuntime;
    this.emitIssue = options.emitIssue;
    this.onStateChange = options.onStateChange;
    this.clientVersion = options.clientVersion ?? null;
    this.onVersionMismatch = options.onVersionMismatch;
  }

  start(runtimeUrl: string): void {
    this.runtimeUrl = runtimeUrl;
    this.consecutiveFailures = 0;
    this.status = 'monitoring';
    this.restartAttempt = 0;
    this.nextRetryAt = null;
    this.lastReason = null;
    this.gatewayReachable = null;
    this.connectivity = null;
    this.gatewayEpoch += 1;
    this.gatewayRecheckPromise = null;
    this.backoff.reset();
    this.clearRetryTimer();
    this.emitState();
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.clearRetryTimer();
    this.runtimeUrl = null;
    this.status = 'idle';
    this.restartAttempt = 0;
    this.nextRetryAt = null;
    this.lastReason = null;
    this.gatewayReachable = null;
    this.connectivity = null;
    this.gatewayEpoch += 1;
    this.gatewayRecheckPromise = null;
    this.consecutiveFailures = 0;
    this.emitState();
  }

  state(): RuntimeSupervisorState {
    return {
      status: this.status,
      runtimeUrl: this.runtimeUrl,
      restartAttempt: this.restartAttempt,
      nextRetryAt: this.nextRetryAt,
      lastReason: this.lastReason,
      gatewayReachable: this.gatewayReachable,
      connectivity: this.connectivity,
    };
  }

  async pollOnce(): Promise<void> {
    if (!this.runtimeUrl || this.recovering || this.gatewayRecheckPromise) return;
    if (this.polling) return; // re-entrancy guard — previous tick still in flight
    this.polling = true;
    try {
      await this._pollOnceImpl();
    } finally {
      this.polling = false;
    }
  }

  private async _pollOnceImpl(): Promise<void> {
    const runtimeUrl = this.runtimeUrl;
    if (!runtimeUrl) return;

    // Background self-heal: in `repair_required` the foreground retry budget
    // is exhausted, but the underlying issue may clear on its own. Probe at a
    // reduced cadence so a recovered runtime transitions back to `monitoring`
    // automatically — no user click required for transient outages.
    if (this.status === 'repair_required') {
      const now = Date.now();
      if (now - this.lastBackgroundPollAt < this.backgroundPollIntervalMs) return;
      this.lastBackgroundPollAt = now;
      const gatewayEpoch = this.gatewayEpoch;
      const snapshot = await this.probe.snapshot(runtimeUrl);
      if (
        gatewayEpoch === this.gatewayEpoch
        && runtimeUrl === this.runtimeUrl
        && snapshot.running
        && snapshot.healthOk
        && snapshot.readyOk
      ) {
        if (snapshot.connectionChanged) {
          await this.runRecovery('Adopting the replacement Runtime connection', { emitRestartFailure: false });
          return;
        }
        if (snapshot.gatewayReachable !== null) {
          this.gatewayReachable = snapshot.gatewayReachable;
        }
        if (snapshot.connectivity !== null) {
          this.connectivity = snapshot.connectivity;
        }
        this.backoff.reset();
        this.consecutiveFailures = 0;
        this.restartAttempt = 0;
        this.nextRetryAt = null;
        this.lastReason = null;
        this.status = 'monitoring';
        this.emitState();
      }
      return;
    }

    const gatewayEpoch = this.gatewayEpoch;
    const snapshot = await this.probe.snapshot(runtimeUrl);

    // The daemon may have been stopped, restarted, or replaced while the
    // request was in flight. No part of an old process snapshot may mutate the
    // current process's health, recovery counters, or connectivity facts.
    if (gatewayEpoch !== this.gatewayEpoch || runtimeUrl !== this.runtimeUrl) return;

    // Always update gateway reachability from the runtime's report.
    // Emit state when it changes so the desktop can react immediately.
    let gatewayChanged = false;
    if (
      snapshot.gatewayReachable !== null
    ) {
      gatewayChanged = snapshot.gatewayReachable !== this.gatewayReachable;
      this.gatewayReachable = snapshot.gatewayReachable;
    }
    const connectivityChanged = snapshot.connectivity != null
      && !sameRuntimeConnectivityStatus(snapshot.connectivity, this.connectivity);
    if (snapshot.connectivity != null) {
      this.connectivity = snapshot.connectivity;
    }

    // Check for version mismatch — /health is exempt from version middleware
    // so it returns 200 even when the version is stale. We compare the version
    // reported by /health with the desktop app version.
    if (
      snapshot.runtimeVersion
      && this.clientVersion
      && snapshot.runtimeVersion !== this.clientVersion
      && this.onVersionMismatch
    ) {
      this.onVersionMismatch(snapshot.runtimeVersion, this.clientVersion);
    }

    if (snapshot.running && snapshot.healthOk && snapshot.readyOk) {
      if (snapshot.connectionChanged) {
        await this.runRecovery('Adopting the replacement Runtime connection', { emitRestartFailure: false });
        return;
      }
      if (
        this.status !== 'monitoring'
        || this.consecutiveFailures > 0
        || gatewayChanged
        || connectivityChanged
      ) {
        this.status = 'monitoring';
        this.emitState();
      }
      this.consecutiveFailures = 0;
      return;
    }

    // Terminal migration failure — restarting the same runtime won't fix it.
    // Short-circuit to `repair_required`, but never suggest app.reset: the
    // preservation-first migration path deliberately kept the user's data.
    if (snapshot.readyFailure?.code === 'migration_failed_terminal') {
      this.handleTerminalReadyFailure(snapshot);
      return;
    }

    this.consecutiveFailures += 1;
    this.status = 'unhealthy';
    this.lastReason = reasonFromSnapshot(snapshot);
    this.emitState();

    if (this.consecutiveFailures >= this.unhealthyThreshold && shouldAutoRecover(snapshot)) {
      this.scheduleRecovery(this.lastReason);
    }
  }

  async recheckGateway(): Promise<boolean> {
    if (!this.runtimeUrl) {
      throw new Error('Runtime is not available');
    }
    if (this.gatewayRecheckPromise) return this.gatewayRecheckPromise;

    const runtimeUrl = this.runtimeUrl;
    const gatewayEpoch = this.gatewayEpoch + 1;
    this.gatewayEpoch = gatewayEpoch;
    const connectivityRecheck = typeof this.probe.recheckConnectivity === 'function'
      ? this.probe.recheckConnectivity(runtimeUrl)
      : this.probe.recheckGateway(runtimeUrl).then((gatewayReachable) => ({
        gatewayReachable,
        connectivity: null,
      }));
    const recheck = connectivityRecheck
      .then(({ gatewayReachable: reachable, connectivity }) => {
        if (
          gatewayEpoch === this.gatewayEpoch
          && runtimeUrl === this.runtimeUrl
        ) {
          const connectivityChanged = connectivity != null
            && !sameRuntimeConnectivityStatus(connectivity, this.connectivity);
          const gatewayChanged = reachable !== this.gatewayReachable;
          this.gatewayReachable = reachable;
          if (connectivity != null) this.connectivity = connectivity;
          if (gatewayChanged || connectivityChanged) this.emitState();
        }
        return reachable;
      })
      .finally(() => {
        if (this.gatewayRecheckPromise === recheck) {
          this.gatewayRecheckPromise = null;
        }
      });
    this.gatewayRecheckPromise = recheck;
    return recheck;
  }

  /**
   * Surface a non-retryable readiness failure as a critical
   * `repair_required` state with non-destructive actions only.
   */
  private handleTerminalReadyFailure(snapshot: RuntimeProbeSnapshot): void {
    if (this.status === 'repair_required') return;  // already surfaced
    this.clearRetryTimer();
    this.backoff.reset();
    this.status = 'repair_required';
    this.lastReason = snapshot.readyFailure?.message ?? 'Runtime is in a non-recoverable state.';
    this.emitIssue({
      severity: 'critical',
      title: 'Runtime cannot start',
      message:
        snapshot.readyFailure?.message
        ?? 'The runtime reported a startup migration failure. Your data was preserved.',
      retryable: false,
      details: snapshot.readyFailure?.details,
      requestId: snapshot.readyFailure?.requestId ?? null,
      actions: ['runtime.repair', 'runtime.rebuildDatabase', 'diagnostics.copy'],
    });
    this.emitState();
  }

  async restartNow(reason = 'Manual runtime restart'): Promise<void> {
    this.clearRetryTimer();
    this.backoff.reset();
    this.restartAttempt = 0;
    await this.runRecovery(reason, { emitRestartFailure: true });
  }

  private scheduleRecovery(reason: string): void {
    if (this.retryTimer || this.recovering || this.status === 'repair_required') return;
    const decision = this.backoff.recordFailure();
    this.restartAttempt = decision.attempt;
    this.nextRetryAt = decision.nextRetryAt;
    this.lastReason = reason;

    if (decision.circuitOpen) {
      this.status = 'repair_required';
      this.emitIssue({
        severity: 'critical',
        title: 'Runtime needs repair',
        message: 'The local runtime keeps failing to recover. Repair or restart it before continuing.',
        retryable: true,
        details: { reason, attempts: decision.attempt },
        actions: ['runtime.repair', 'diagnostics.copy'],
      });
      this.emitState();
      return;
    }

    this.status = 'restarting';
    if (decision.attempt >= AUTOMATIC_RETRY_NOTIFICATION_ATTEMPT) {
      this.emitIssue({
        severity: 'warning',
        title: 'Runtime crashed',
        message: `The local runtime stopped responding. Restarting automatically (attempt ${decision.attempt}).`,
        retryable: true,
        details: { reason, attempt: decision.attempt, nextRetryAt: decision.nextRetryAt },
        actions: ['runtime.restart', 'diagnostics.copy'],
      });
    }
    this.emitState();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.runRecovery(reason, { emitRestartFailure: false });
    }, decision.delayMs);
  }

  private async runRecovery(
    reason: string,
    options: { emitRestartFailure: boolean },
  ): Promise<void> {
    if (this.recovering) return;
    this.recovering = true;
    this.status = 'restarting';
    this.lastReason = reason;
    // A restarted process has a new connectivity-monitor lifecycle. Clear the
    // previous process's facts immediately and invalidate any in-flight probe.
    this.gatewayReachable = null;
    this.connectivity = null;
    this.gatewayEpoch += 1;
    this.gatewayRecheckPromise = null;
    this.emitState();
    try {
      const runtimeUrl = await (options.emitRestartFailure ? this.restartRuntime(reason) : this.ensureRuntime(reason));
      if (runtimeUrl) this.runtimeUrl = runtimeUrl;
      this.consecutiveFailures = 0;
      this.backoff.reset();
      this.restartAttempt = 0;
      this.nextRetryAt = null;
      this.status = 'monitoring';
      this.emitState();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (options.emitRestartFailure) {
        this.emitIssue({
          severity: 'error',
          title: 'Runtime restart failed',
          message,
          retryable: true,
          details: { reason },
          actions: ['runtime.restart', 'diagnostics.copy'],
        });
      }
      this.recovering = false;
      this.scheduleRecovery(message);
      return;
    }
    this.recovering = false;
  }

  private clearRetryTimer(): void {
    if (!this.retryTimer) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private emitState(): void {
    this.onStateChange?.(this.state());
  }
}

function reasonFromSnapshot(snapshot: RuntimeProbeSnapshot): string {
  if (snapshot.error) return snapshot.error.message;
  if (!snapshot.running) return 'Runtime process is not running.';
  if (!snapshot.healthOk) return 'Runtime health check failed.';
  if (!snapshot.readyOk) return snapshot.readyFailure?.message ?? 'Runtime readiness check failed.';
  return 'Runtime is unhealthy.';
}

function shouldAutoRecover(snapshot: RuntimeProbeSnapshot): boolean {
  // A live daemon can be temporarily unable to answer 2s HTTP probes while it
  // is busy preparing a chat, waiting on approvals, or running long backend
  // work. Restarting here kills the in-flight lifecycle. Only auto-recover when
  // the CLI/lockfile path succeeds and says the daemon process is actually gone.
  return snapshot.error === null && !snapshot.running;
}
