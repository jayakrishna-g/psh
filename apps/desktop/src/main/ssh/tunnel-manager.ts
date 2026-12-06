/**
 * SSH Tunnel Manager — establishes and manages SSH port-forward tunnels
 * to remote machines running the Cairnly runtime.
 *
 * Uses system `ssh` so it respects ~/.ssh/config, keys, and ssh-agent.
 * Each tunnel maps a local port to a remote runtime port.
 *
 * Authentication belongs to the retained host session. Runtime forwards use
 * channels on that process and never collect or cache a password.
 */

import { EventEmitter } from 'node:events';

import {
  normalizeSshConnectionIdentity,
  validateSshPort,
} from './validation.js';
import {
  HostRelayManager,
  type HostRelayController,
} from './host-relay.js';
import { desktopHttp } from '../net/desktop-fetch.js';
import { sshSessions } from './sessions.js';
import { createRuntimeForward } from './runtime-forward.js';
import type { SSHConnectionIdentity } from './validation.js';
import type { TerminalSshSession } from './terminal-session.js';

const TUNNEL_HEALTH_CHECK_INTERVAL_MS = 15_000;
const TUNNEL_HEALTH_CHECK_TIMEOUT_MS = 5_000;
const TUNNEL_HEALTH_FAILURE_THRESHOLD = 2;

export type TunnelState = 'connecting' | 'connected' | 'disconnected' | 'error';

export type TunnelInfo = {
  id: string;
  localPort: number;
  host: string;
  user: string;
  sshPort: number;
  remotePort: number;
  state: TunnelState;
  error?: string;
};

type TunnelEntry = {
  id: string;
  closeForward: () => Promise<void>;
  localPort: number;
  host: string;
  user: string;
  sshPort: number;
  remotePort: number;
  sshTarget: string;
  identityFile?: string;
  state: TunnelState;
  error?: string;
  /** Bearer token for the remote runtime when started with --require-auth. */
  authToken?: string;
  consecutiveHealthFailures: number;
  lastHealthFailure?: string;
};

type TunnelHealthProbe = (
  localPort: number,
  authToken: string | undefined,
  timeoutMs?: number,
) => Promise<void>;

export type SSHTunnelManagerOptions = {
  sessions?: {
    get(identity: SSHConnectionIdentity): Pick<TerminalSshSession, 'ready' | 'connected' | 'openSocket' | 'on' | 'off'>;
    closeAll(): void | Promise<void>;
  };
  healthProbe?: TunnelHealthProbe;
  /** Set to 0 to disable the timer, primarily for focused tests. */
  healthCheckIntervalMs?: number;
  healthFailureThreshold?: number;
  relayManager?: HostRelayController;
};

export class TunnelOperationRegistry {
  private readonly generations = new Map<string, number>();

  begin(id: string): number {
    return this.invalidate(id);
  }

  invalidate(id: string): number {
    const generation = (this.generations.get(id) ?? 0) + 1;
    this.generations.set(id, generation);
    return generation;
  }

  invalidateAll(): void {
    for (const id of this.generations.keys()) {
      this.invalidate(id);
    }
  }

  isCurrent(id: string, generation: number): boolean {
    return this.generations.get(id) === generation;
  }
}

/**
 * After the tunnel TCP port is accepting connections, verify that the runtime
 * on the other end actually responds to `/health`. TCP-accept alone doesn't
 * prove the daemon is alive — the SSH forward could be up while the remote
 * process is dead, mid-restart, or hanging on startup. A real HTTP probe
 * eliminates the "tunnel says connected but next request fails" failure mode
 * during connection. The tunnel manager's periodic health check keeps that
 * guarantee throughout the retained host session.
 *
 * Polls every 500ms up to `timeoutMs`. Returns silently on the first 200,
 * throws on timeout. Used both during the ready transition and by the
 * background tunnel monitor.
 */
async function probeRuntimeHealth(
  localPort: number,
  authToken: string | undefined,
  timeoutMs = 8_000,
): Promise<void> {
  const start = Date.now();
  const url = `http://127.0.0.1:${localPort}/health`;
  const headers: Record<string, string> = {};
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  while (Date.now() - start < timeoutMs) {
    try {
      const remainingMs = Math.max(1, timeoutMs - (Date.now() - start));
      const response = await desktopHttp(url, {
        headers,
        signal: AbortSignal.timeout(Math.min(2_000, remainingMs)),
      });
      if (response.ok) {
        return;
      }
    } catch {
      // Daemon still warming or process dead — retry below.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(
    `Tunnel port ${localPort} accepts connections but /health is not responding`,
  );
}

export class SSHTunnelManager extends EventEmitter {
  private tunnels = new Map<string, TunnelEntry>();
  private readonly forwardCleanups = new Set<Promise<void>>();
  private healthMonitorTimer: ReturnType<typeof setInterval> | null = null;
  // Coalesce only within a forward generation; a replacement must be probed
  // with its own port and token even when an old probe is still pending.
  private readonly healthChecksInFlight = new Map<TunnelEntry, Promise<void>>();
  private readonly healthProbe: TunnelHealthProbe;
  private readonly healthCheckIntervalMs: number;
  private readonly healthFailureThreshold: number;
  private readonly relayManager: HostRelayController;
  private readonly operations = new TunnelOperationRegistry();
  private readonly sessions: NonNullable<SSHTunnelManagerOptions['sessions']>;
  constructor(options: SSHTunnelManagerOptions = {}) {
    super();
    this.sessions = options.sessions ?? sshSessions;
    this.healthProbe = options.healthProbe ?? probeRuntimeHealth;
    this.healthCheckIntervalMs = options.healthCheckIntervalMs
      ?? TUNNEL_HEALTH_CHECK_INTERVAL_MS;
    this.healthFailureThreshold = Math.max(
      1,
      options.healthFailureThreshold ?? TUNNEL_HEALTH_FAILURE_THRESHOLD,
    );
    this.relayManager = options.relayManager ?? new HostRelayManager();
  }

  private startHealthMonitor(): void {
    if (this.healthMonitorTimer || this.healthCheckIntervalMs <= 0) return;
    this.healthMonitorTimer = setInterval(() => {
      void this.checkConnectedTunnels();
    }, this.healthCheckIntervalMs);
    this.healthMonitorTimer.unref?.();
  }

  private stopHealthMonitorIfIdle(): void {
    if (this.tunnels.size > 0 || !this.healthMonitorTimer) return;
    clearInterval(this.healthMonitorTimer);
    this.healthMonitorTimer = null;
  }

  private async disconnectUnhealthyTunnel(
    id: string,
    entry: TunnelEntry,
    detail: string,
  ): Promise<void> {
    if (this.tunnels.get(id) !== entry || entry.state !== 'connected') return;
    await this.disconnect(id);
    this.emit('tunnel-disconnected', {
      id,
      error: `Remote runtime health check failed: ${detail}`,
    });
  }

  private async checkConnectedTunnel(
    id: string,
    entry: TunnelEntry,
    failureThreshold = this.healthFailureThreshold,
  ): Promise<void> {
    const existing = this.healthChecksInFlight.get(entry);
    if (existing) {
      await existing;
      if (
        entry.consecutiveHealthFailures >= failureThreshold
        && entry.lastHealthFailure
      ) {
        await this.disconnectUnhealthyTunnel(id, entry, entry.lastHealthFailure);
      }
      return;
    }
    const check = (async () => {
      try {
        await this.healthProbe(
          entry.localPort,
          entry.authToken,
          TUNNEL_HEALTH_CHECK_TIMEOUT_MS,
        );
        entry.consecutiveHealthFailures = 0;
        entry.lastHealthFailure = undefined;
      } catch (error) {
        if (this.tunnels.get(id) !== entry || entry.state !== 'connected') return;
        entry.consecutiveHealthFailures += 1;
        const detail = error instanceof Error ? error.message : String(error);
        entry.lastHealthFailure = detail;
        if (entry.consecutiveHealthFailures < failureThreshold) return;
        await this.disconnectUnhealthyTunnel(id, entry, detail);
      }
    })();
    this.healthChecksInFlight.set(entry, check);
    try {
      await check;
    } finally {
      if (this.healthChecksInFlight.get(entry) === check) {
        this.healthChecksInFlight.delete(entry);
      }
    }
  }

  private async checkConnectedTunnels(): Promise<void> {
    await Promise.all(
      [...this.tunnels.entries()]
        .filter(([, entry]) => entry.state === 'connected')
        .map(([id, entry]) => this.checkConnectedTunnel(id, entry)),
    );
  }

  /** Probe one connected tunnel immediately, coalescing with periodic checks. */
  async checkHealth(
    id: string,
    options: { disconnectOnFailure?: boolean } = {},
  ): Promise<boolean> {
    const entry = this.tunnels.get(id);
    if (!entry || entry.state !== 'connected') return false;
    await this.checkConnectedTunnel(
      id,
      entry,
      options.disconnectOnFailure ? 1 : this.healthFailureThreshold,
    );
    return this.tunnels.get(id) === entry && entry.state === 'connected';
  }

  /**
   * Establish an SSH tunnel: local:{freePort} → remote:{remotePort}.
   *
   * Uses the existing host session and reports when interactive auth is needed.
   */
  async connect(opts: {
    id: string;
    host: string;
    user: string;
    sshPort?: number;
    remotePort: number;
    identityFile?: string;
    /** SSH config Host alias — when set, used instead of user@host so SSH picks up all config. */
    configAlias?: string;
    /**
     * Optional bearer token from the remote runtime's lockfile. When set,
     * it's used for the `/health` probe through the session and stored on
     * the tunnel entry so callers can read it back via `getAuthToken(id)`.
     * Only set when the remote runtime was started with `--require-auth`.
     */
    authToken?: string;
  }): Promise<{ localPort: number; runtimeUrl: string }> {
    const identity = normalizeSshConnectionIdentity({
      host: opts.host,
      user: opts.user,
      sshPort: opts.sshPort,
      identityFile: opts.identityFile,
      configAlias: opts.configAlias,
    });
    const remotePort = validateSshPort(opts.remotePort, 'remote runtime port');

    // If already connected, return existing tunnel
    const existing = this.tunnels.get(opts.id);
    if (
      existing &&
      existing.state === 'connected' &&
      existing.remotePort === remotePort && existing.sshTarget === identity.target
      && existing.sshPort === identity.sshPort && existing.identityFile === identity.identityFile
      && existing.host === identity.host && existing.user === identity.user
      && existing.authToken === opts.authToken
    ) {
      return {
        localPort: this.relayManager.getLocalPort(opts.id) ?? existing.localPort,
        runtimeUrl: this.relayManager.getRuntimeUrl(opts.id)
          ?? `http://127.0.0.1:${existing.localPort}`,
      };
    }

    const operationGeneration = this.operations.begin(opts.id);
    const assertCurrent = (): void => {
      if (!this.operations.isCurrent(opts.id, operationGeneration)) {
        throw new Error('SSH tunnel connection was superseded.');
      }
    };
    const relayEndpoint = await this.relayManager.ensure(opts.id);
    assertCurrent();
    await this.removeTunnel(opts.id);
    assertCurrent();
    const session = this.sessions.get(identity);
    await session.ready();
    assertCurrent();
    const forward = await createRuntimeForward(session, remotePort);
    const entry: TunnelEntry = {
      id: opts.id,
      localPort: forward.localPort, host: identity.host, user: identity.user,
      sshPort: identity.sshPort, remotePort, sshTarget: identity.target,
      identityFile: identity.identityFile, state: 'connecting',
      authToken: opts.authToken, consecutiveHealthFailures: 0,
      closeForward: async () => { session.off('closed', onClosed); await forward.close(); },
    };
    const onClosed = (error: Error) => {
      if (this.tunnels.get(opts.id) !== entry) return;
      void this.removeTunnel(opts.id).then(() => {
        if (this.operations.isCurrent(opts.id, operationGeneration)) {
          this.emit('tunnel-disconnected', { id: opts.id, error: error.message });
        }
      });
    };
    try {
      assertCurrent();
      this.tunnels.set(opts.id, entry);
      session.on('closed', onClosed);
      await this.healthProbe(forward.localPort, opts.authToken, 8_000);
      assertCurrent();
      if (!session.connected || this.tunnels.get(opts.id) !== entry) {
        throw new Error('SSH session closed before runtime validation completed.');
      }
      entry.state = 'connected';
      this.relayManager.setUpstream(opts.id, forward.localPort);
      this.startHealthMonitor();
      this.emit('tunnel-connected', { id: opts.id, localPort: relayEndpoint.localPort });
      return { localPort: relayEndpoint.localPort, runtimeUrl: relayEndpoint.runtimeUrl };
    } catch (error) {
      if (this.tunnels.get(opts.id) === entry) await this.removeTunnel(opts.id);
      else await entry.closeForward();
      throw error;
    }
  }

  /** Remove the port forward. Remote runtime keeps running. */
  async disconnect(id: string): Promise<void> {
    this.operations.invalidate(id);
    await this.removeTunnel(id);
  }

  /** Close the replaceable forward and its stable renderer-facing endpoint. */
  async releaseEndpoint(id: string): Promise<void> {
    await this.disconnect(id);
    await this.relayManager.release(id);
  }

  private async removeTunnel(id: string): Promise<void> {
    const tunnel = this.tunnels.get(id);
    if (!tunnel) return;

    tunnel.state = 'disconnected';
    this.tunnels.delete(id);
    this.relayManager.setUpstream(id, null);
    this.stopHealthMonitorIfIdle();

    const cleanup = tunnel.closeForward();
    this.forwardCleanups.add(cleanup);
    try {
      await cleanup;
    } finally {
      this.forwardCleanups.delete(cleanup);
    }
  }

  /** Check if a tunnel is alive and connected. */
  isConnected(id: string): boolean {
    const tunnel = this.tunnels.get(id);
    return tunnel?.state === 'connected';
  }

  /** Get the local runtimeUrl for a connected tunnel, or null. */
  getRuntimeUrl(id: string): string | null {
    const tunnel = this.tunnels.get(id);
    if (tunnel?.state === 'connected') {
      return this.relayManager.getRuntimeUrl(id)
        ?? `http://127.0.0.1:${tunnel.localPort}`;
    }
    return null;
  }

  /** Get the bearer token for a connected tunnel, or null when not using --require-auth. */
  getAuthToken(id: string): string | null {
    const tunnel = this.tunnels.get(id);
    return tunnel?.authToken ?? null;
  }

  /** Get info about a specific tunnel. */
  getInfo(id: string): TunnelInfo | null {
    const tunnel = this.tunnels.get(id);
    if (!tunnel) return null;
    return {
      id: tunnel.id,
      localPort: this.relayManager.getLocalPort(id) ?? tunnel.localPort,
      host: tunnel.host,
      user: tunnel.user,
      sshPort: tunnel.sshPort,
      remotePort: tunnel.remotePort,
      state: tunnel.state,
      error: tunnel.error,
    };
  }

  /** Get info about all tunnels (for debug/developer page). */
  getAll(): TunnelInfo[] {
    return [...this.tunnels.values()].map((t) => ({
      id: t.id,
      localPort: this.relayManager.getLocalPort(t.id) ?? t.localPort,
      host: t.host,
      user: t.user,
      sshPort: t.sshPort,
      remotePort: t.remotePort,
      state: t.state,
      error: t.error,
    }));
  }

  /** Close all retained host sessions and renderer-facing relays on app quit. */
  async disconnectAll(): Promise<void> {
    this.operations.invalidateAll();
    const sessionsStopped = this.sessions.closeAll();
    await Promise.all([sessionsStopped, ...[...this.tunnels.keys()].map((id) => this.removeTunnel(id))]);
    await Promise.all(this.forwardCleanups);
    await this.relayManager.closeAll();
  }
}

export const sshTunnelManager = new SSHTunnelManager();
