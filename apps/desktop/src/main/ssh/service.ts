import { navigationRecord } from '../services/git/legacy-metadata.js';
/**
 * SSHService — consolidates all SSH / remote-workspace logic into a
 * single service class, keeping IPC handlers in index.ts as thin wrappers.
 */

import { EventEmitter } from 'node:events';
import electron from 'electron';
import type Store from 'electron-store';
import {
  configureRuntimeAuthToken,
  fetchLocalProfile,
  fetchRuntimeHealth,
  isCompatibleRuntime,
  isRuntimeError,
  isVersionIncompatibleError,
  listWorkspaces,
  REQUIRED_RUNTIME_API_VERSION,
  variant,
} from 'cairnly-runtime-bindings/node';
import { getWorkspace } from 'cairnly-runtime-bindings/api';
import {
  listsRemoteFolder,
  reconcileWorkspaceIds,
  runtimeMovedTo,
} from '../workspaces/moved-workspaces.js';
import type { SSHTunnelManager } from './tunnel-manager.js';
import {
  activateConnectedRemoteWorkspace,
} from './remote-workspace-activation.js';
import {
  buildRemoteHostId,
  buildRemoteHostRegistryKey,
  HostConnectionCoordinator,
  HostOperationSerializer,
  quietHostRetryDelayMs,
  remoteHostLabel,
  type RemoteHostDescriptor,
  SSH_HOST_CONNECT_ATTEMPTS,
  SSH_HOST_RETRY_BASE_DELAY_MS,
  withHostConnectionBackoff,
} from './host-connection.js';
import { parseSSHConfig, defaultSSHConfigPath, type SSHHost } from './config.js';
import {
  bootstrapRemoteRuntime,
  buildRuntimeStopCommand,
  stageRemoteRuntimeAuth,
  sshExecSafeAsync,
  sshFailureSummary,
  stopRemoteRuntime,
  type BootstrapFailurePhase,
  type SSHExecSafeResult,
  type RemoteBootstrapProgress,
  type RemoteRuntimeBootstrapFailure,
  type RemoteRuntimeDiagnostic,
  type RemoteRuntimeForceStopTarget,
  type SSHOpts,
} from './bootstrap.js';
import {
  buildRemoteWorkspaceKey,
  defaultWorkspaceLabel,
  isRemoteWorkspace,
  isRuntimeWorkspaceId,
  isLocalRemoteWorkspaceId,
  normalizeRemoteWorkspaceRoot,
  type DesktopStoreSchema,
  type StoredRemoteWorkspace,
  type StoredSshSpace,
} from "../config/store.js";
import {
  applyWorkspaceEditPatch,
  type WorkspaceEditPatch,
} from '../../shared/workspace-appearance.js';
import { ensureSshSpace, reconcileStoredSpaces } from '../spaces/space-store.js';
import type { ForceRestartSpaceRequest, SpaceIdentity } from '../../shared/space-types.js';
import { requiredRuntimeVersion } from '../config/version.js';
import { markIssueReported } from '../issues/reported-error.js';
import type { WorkspaceManager } from '../workspaces/workspace-manager.js';
import { normalizeSshConnectionIdentity } from './validation.js';
import { sshSessions, sshAuthenticationViews } from './sessions.js';
import type { RemotePlatform, RemoteRuntimeEnvironment } from './remote-platform.js';
import {
  createSSHConnectionLog,
  flushSSHConnectionLog,
  readSSHConnectionLog,
  writeSSHConnectionLog,
  type SSHConnectionLogReadResult,
  type SSHConnectionLogLevel,
} from './connection-log.js';
import log from 'electron-log/main.js';

// ── Types ────────────────────────────────────────────────────────────────────

export type RemoteWorkspaceConfig = Omit<
  StoredRemoteWorkspace,
  'kind' | 'workspaceRoot' | 'workspaceKey' | 'createdAt' | 'updatedAt' | 'worktree'
>;

export type RemoteWorkspaceWithStatus = StoredRemoteWorkspace & {
  connected: boolean;
  runtimeUrl: string | null;
};

export type RemoteHostConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'unreachable'
  | 'runtime_failed';

export type RemoteHostFailureKind =
  | 'network'
  | 'runtime_install'
  | 'runtime_authentication'
  | 'runtime_startup'
  | 'runtime_incompatible'
  | 'runtime_validation'
  | 'unknown';

export type RemoteHostFailure = {
  kind: RemoteHostFailureKind;
  code: string;
  phase: BootstrapFailurePhase;
  message: string;
  retryable: boolean;
  interactiveAuthRequired?: boolean;
  requestId?: string;
  canForceStop?: boolean;
  forceStopId?: string;
};

export type RemoteHostWithStatus = {
  id: string;
  label: string;
  host: string;
  user: string;
  port: number;
  identityFile?: string;
  configAlias?: string;
  status: RemoteHostConnectionStatus;
  connected: boolean;
  runtimeUrl: string | null;
  localPort: number | null;
  remotePort: number | null;
  generation: number;
  attempts: number;
  error: string | null;
  failure: RemoteHostFailure | null;
  connectedAt: number | null;
  logFilePath: string | null;
  workspaces: RemoteWorkspaceWithStatus[];
};

export type SSHHostStateChanged = {
  hostId: string;
  label: string;
  status: RemoteHostConnectionStatus;
  connected: boolean;
  runtimeUrl: string | null;
  runtimeTransportToken: string | null;
  localPort: number | null;
  remotePort: number | null;
  generation: number;
  workspaceIds: string[];
  attempts: number;
  error: string | null;
  failure: RemoteHostFailure | null;
  connectedAt: number | null;
  logFilePath: string | null;
  notifyUser: boolean;
};

export type PickerSessionConnectResult = {
  sessionId: string;
};

export type ConnectedRemoteWorkspace = {
  config: StoredRemoteWorkspace;
  hostId: string;
  runtimeUrl: string;
  runtimeTransportToken: string;
  generation: number;
  workspaceIds: string[];
};

export type SSHBootstrapProgress = RemoteBootstrapProgress & {
  hostId: string;
};

type PickerSession = {
  id: string;
  host: string;
  user: string;
  port: number;
  identityFile?: string;
  configAlias?: string;
  createdAt: string;
  /** Monotonic deadline (Date.now() + TTL) — entries past this are GC'd. */
  expiresAt: number;
};

/**
 * Picker sessions exist while the user is browsing remote files in the
 * "Add SSH workspace" dialog. The TTL keeps abandoned browsing credentials
 * from living in memory for the rest of the desktop process.
 */
const PICKER_SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes
const PICKER_SESSION_GC_INTERVAL_MS = 60 * 1000; // sweep every minute

type HostConnectionEntry = {
  hostId: string;
  registryKey: string;
  tunnelId: string;
  authScope: string;
  status: RemoteHostConnectionStatus;
  attempts: number;
  error: string | null;
  failure: RemoteHostFailure | null;
  connectedAt: number | null;
  logFilePath: string | null;
  desired: boolean;
  operationGeneration: number;
  endpointGeneration: number;
  runtimeUrl: string | null;
  runtimeTransportToken: string | null;
  localPort: number | null;
  remotePort: number | null;
  quietRetryIndex: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  unreachableNotified: boolean;
  remotePlatform: RemotePlatform | null;
  remoteShell: string | null;
  /** Canonical Space connection used for retries even when it has no projects. */
  descriptor: RemoteHostDescriptor | null;
  forceStopTarget: RemoteRuntimeForceStopTarget | null;
};

type HostTransportConnection = {
  runtimeUrl: string;
  endpointChanged: boolean;
};

type FolderRegistration = {
  entry: HostConnectionEntry;
  generation: number;
  operationGeneration: number;
  promise: Promise<ConnectedRemoteWorkspace>;
};

class RemoteHostConnectionError extends Error {
  readonly failure: RemoteHostFailure;
  readonly diagnosticMessage: string;
  readonly runtimeDiagnostics: readonly RemoteRuntimeDiagnostic[];

  constructor(
    failure: RemoteHostFailure,
    diagnosticMessage: string,
    runtimeDiagnostics: readonly RemoteRuntimeDiagnostic[] = [],
  ) {
    super(failure.message);
    this.name = 'RemoteHostConnectionError';
    this.failure = failure;
    this.diagnosticMessage = diagnosticMessage;
    this.runtimeDiagnostics = runtimeDiagnostics;
  }
}

function remoteHostFailureKind(
  phase: BootstrapFailurePhase,
  runtimeFailure?: RemoteRuntimeBootstrapFailure,
): RemoteHostFailureKind {
  const code = runtimeFailure?.code;
  if (code === 'runtime_validation_failed') return 'runtime_validation';
  if (code === 'remote_python_unavailable') return 'runtime_install';
  if (
    code === 'runtime_too_old_for_data'
    || code === 'runtime_identity_mismatch'
    || code === 'runtime_api_incompatible'
  ) {
    return 'runtime_incompatible';
  }
  if (code === 'runtime_storage_owned' || code === 'runtime_stop_failed' || code === 'runtime_upgrade_refused') {
    return 'runtime_startup';
  }
  if (code?.startsWith('migration_') || code === 'not_ready' || code?.startsWith('runtime_readiness_')) {
    return 'runtime_startup';
  }
  if (phase === 'install') return 'runtime_install';
  if (phase === 'auth') return 'runtime_authentication';
  if (phase === 'start') return 'runtime_startup';
  if (phase === 'check') return 'network';
  return 'unknown';
}

function remoteHostFailureMessage(kind: RemoteHostFailureKind, code: string): string {
  if (kind === 'runtime_validation') {
    return 'The remote runtime responded but could not verify the connection.';
  }
  if (code === 'remote_python_unavailable') {
    return 'Install Python 3.6 or newer on this host, or restore its installed Cairnly runtime, then reconnect.';
  }
  if (code === 'runtime_storage_owned') {
    return 'Another runtime is using this remote data directory. Cairnly could not safely take it over.';
  }
  if (code === 'runtime_stop_failed') return 'The previous remote runtime could not be stopped safely.';
  if (code === 'runtime_upgrade_refused') return 'The remote runtime could not be upgraded safely.';
  if (code === 'runtime_too_old_for_data') {
    return 'This remote runtime requires a newer Cairnly version.';
  }
  if (code === 'not_ready' || code === 'runtime_readiness_unavailable') {
    return 'The remote runtime is still starting.';
  }
  if (code.startsWith('migration_')) {
    return 'The remote runtime could not prepare its local data.';
  }
  if (kind === 'runtime_install') return 'The remote runtime could not be installed.';
  if (kind === 'runtime_authentication') return 'The remote runtime could not authenticate.';
  if (kind === 'runtime_incompatible') {
    return 'The remote runtime is not compatible with this Cairnly version.';
  }
  if (kind === 'runtime_startup') {
    return 'The remote runtime could not start.';
  }
  if (kind === 'network') return 'Could not reach the remote machine.';
  return 'The remote connection failed.';
}

function toRemoteHostFailure(
  phase: BootstrapFailurePhase,
  runtimeFailure?: RemoteRuntimeBootstrapFailure,
  diagnosticMessage?: string,
): RemoteHostFailure {
  const kind = remoteHostFailureKind(phase, runtimeFailure);
  const code = runtimeFailure?.code ?? `bootstrap_${phase}_failed`;
  return {
    kind,
    code,
    phase,
    message: remoteHostFailureMessage(kind, code),
    retryable: runtimeFailure?.retryable ?? true,
    ...(phase === 'check' && sshFailureNeedsInteractiveAuthentication(diagnosticMessage ?? '')
      ? { interactiveAuthRequired: true }
      : {}),
    ...(runtimeFailure?.requestId ? { requestId: runtimeFailure.requestId } : {}),
    ...(code === 'runtime_stop_failed' && runtimeFailure?.forceStopTarget ? { canForceStop: true, forceStopId: crypto.randomUUID() } : {}),
  };
}

export function assertRemoteRuntimeValidation(options: {
  compatible: boolean;
  remoteUserId: string;
  expectedUserId: string;
}): void {
  if (!options.compatible) {
    const diagnosticMessage = 'Remote runtime is not compatible with this desktop client.';
    throw new RemoteHostConnectionError(
      toRemoteHostFailure('start', {
        code: 'runtime_api_incompatible',
        message: diagnosticMessage,
        retryable: false,
      }),
      diagnosticMessage,
    );
  }
  const { remoteUserId, expectedUserId } = options;
  if (!remoteUserId) {
    const diagnosticMessage = 'Remote runtime did not report its owner.';
    throw new RemoteHostConnectionError(
      toRemoteHostFailure('auth', {
        code: 'runtime_session_rejected',
        message: diagnosticMessage,
        retryable: false,
      }),
      diagnosticMessage,
    );
  }
  if (remoteUserId !== expectedUserId) {
    const diagnosticMessage = `Remote runtime is owned by a different local profile (${remoteUserId}).`;
    throw new RemoteHostConnectionError(
      toRemoteHostFailure('auth', {
        code: 'runtime_user_mismatch',
        message: diagnosticMessage,
        retryable: false,
      }),
      diagnosticMessage,
    );
  }
}

/** Whether OpenSSH stopped because it needs a user-owned trust/auth decision. */
export function sshFailureNeedsInteractiveAuthentication(detail: string): boolean {
  return [
    /SSH authentication requires interaction/i,
    /permission denied/i,
    /host key verification failed/i,
    /authenticity of host .* can't be established/i,
    /are you sure you want to continue connecting/i,
    /enter passphrase for key/i,
    /incorrect passphrase supplied to decrypt private key/i,
    /sign_and_send_pubkey: signing failed/i,
    /agent refused operation/i,
    /keyboard-interactive/i,
    /no supported authentication methods available/i,
    /too many authentication failures/i,
  ].some((pattern) => pattern.test(detail));
}

function remoteHostFailureFromError(error: unknown): RemoteHostFailure | null {
  return error instanceof RemoteHostConnectionError ? error.failure : null;
}

export type SSHServiceDependencies = {
  bootstrapRemoteRuntime: typeof bootstrapRemoteRuntime;
  stageRemoteRuntimeAuth: typeof stageRemoteRuntimeAuth;
  getSessionToken: () => Promise<string | null>;
  validateRemoteRuntime: (runtimeUrl: string, expectedUserId: string) => Promise<void>;
  configureRuntimeTransportAuth: (runtimeUrl: string, token: string | null) => void;
  retrySleep: (delayMs: number) => Promise<void>;
  retryBaseDelayMs: number;
  quietRetryDelayMs: (retryIndex: number) => number;
  connectionLogDirectory: string | null;
};

type ElectronWithDialog = {
  dialog?: {
    showOpenDialog(options: {
      title: string;
      defaultPath: string;
      properties: ['openFile'];
      filters: Array<{ name: string; extensions: string[] }>;
    }): Promise<{ canceled: boolean; filePaths: string[] }>;
  };
};

// ── Service ──────────────────────────────────────────────────────────────────

const SSH_CHECK_TIMEOUT_MS = 30_000;
const SSH_CHECK_ATTEMPTS = 2;
const SSH_CHECK_RETRY_DELAY_MS = 1_000;

/**
 * Probe the host, retrying once on a timeout. Only timeouts are retried — a
 * refused connection or an auth failure will not fix itself, and retrying
 * those just doubles how long the user waits for the same error.
 */
async function connectWithRetry(sshOpts: SSHOpts): Promise<SSHExecSafeResult> {
  let last: SSHExecSafeResult | null = null;
  for (let attempt = 1; attempt <= SSH_CHECK_ATTEMPTS; attempt += 1) {
    last = await sshExecSafeAsync(sshOpts, 'echo ok', SSH_CHECK_TIMEOUT_MS);
    if (last.ok) return last;
    if (!last.timedOut) return last;
    if (attempt < SSH_CHECK_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, SSH_CHECK_RETRY_DELAY_MS));
    }
  }
  return last as SSHExecSafeResult;
}

export class SSHService extends EventEmitter {
  private readonly pickerSessions = new Map<string, PickerSession>();
  private readonly hostConnections = new Map<string, HostConnectionEntry>();
  private readonly folderRegistrations = new Map<string, FolderRegistration>();
  private readonly workspaceIdReconciles = new Map<string, Promise<void>>();
  private readonly hostEndpointGenerations = new Map<string, number>();
  private readonly hostConnectionCoordinator = new HostConnectionCoordinator<string>();
  private readonly hostOperationSerializer = new HostOperationSerializer();
  private readonly tunnelOwners = new Map<string, string>();
  private readonly workspaceIdAliases = new Map<string, string>();
  private readonly dependencies: SSHServiceDependencies;
  private resumeRecoveryInFlight: Promise<void> | null = null;
  private pickerGcTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private store: Store<DesktopStoreSchema>,
    private tunnelManager: SSHTunnelManager,
    private workspaceManager: WorkspaceManager,
    dependencies: Partial<SSHServiceDependencies> = {},
  ) {
    super();
    this.dependencies = {
      bootstrapRemoteRuntime: dependencies.bootstrapRemoteRuntime ?? bootstrapRemoteRuntime,
      stageRemoteRuntimeAuth: dependencies.stageRemoteRuntimeAuth ?? stageRemoteRuntimeAuth,
      getSessionToken: dependencies.getSessionToken ?? (async () => null),
      validateRemoteRuntime: dependencies.validateRemoteRuntime
        ?? ((runtimeUrl, expectedUserId) => this.validateRemoteRuntime(runtimeUrl, expectedUserId)),
      configureRuntimeTransportAuth: dependencies.configureRuntimeTransportAuth
        ?? ((runtimeUrl, token) => configureRuntimeAuthToken(token, runtimeUrl)),
      retrySleep: dependencies.retrySleep ?? ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs))),
      retryBaseDelayMs: dependencies.retryBaseDelayMs ?? SSH_HOST_RETRY_BASE_DELAY_MS,
      quietRetryDelayMs: dependencies.quietRetryDelayMs ?? quietHostRetryDelayMs,
      connectionLogDirectory: dependencies.connectionLogDirectory ?? null,
    };
    this.migrateLegacyRemoteWorkspaces();
    this.sanitizeStoredRemoteWorkspaceRecords();
    reconcileStoredSpaces(this.store);

    // Tunnel ids include the authenticated-user scope. This prevents a stale
    // connection attempt from one login from touching a newer user's tunnel.
    this.tunnelManager.on('tunnel-disconnected', ({ id, error }: { id: string; error?: string }) => {
      this.handleTunnelDisconnected(id, error);
    });

    // Background GC for orphaned picker sessions. Without this, a user who
    // opened the SSH browser dialog and then quit the app (or just clicked
    // away) would leak the SSH tunnel until the desktop process exits.
    this.pickerGcTimer = setInterval(() => {
      this.gcExpiredPickerSessions();
    }, PICKER_SESSION_GC_INTERVAL_MS);
    // Don't keep the Node event loop alive solely for the GC tick.
    if (typeof this.pickerGcTimer.unref === 'function') {
      this.pickerGcTimer.unref();
    }
  }

  /** Drop picker sessions whose TTL has expired. */
  private gcExpiredPickerSessions(): void {
    const now = Date.now();
    for (const [id, session] of this.pickerSessions) {
      if (session.expiresAt <= now) {
        this.pickerSessions.delete(id);
      }
    }
  }

  override on(
    event: 'workspace-disconnected',
    listener: (payload: { workspaceId: string; error?: string }) => void,
  ): this;
  override on(
    event: 'bootstrap-progress',
    listener: (payload: SSHBootstrapProgress) => void,
  ): this;
  override on(
    event: 'host-state-changed',
    listener: (payload: SSHHostStateChanged) => void,
  ): this;
  override on(
    event: 'workspace-activation-failed',
    listener: (payload: { workspaceId: string; hostId: string; error: string }) => void,
  ): this;
  override on(event: string, listener: (...args: never[]) => void): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  override emit(
    event: 'workspace-disconnected',
    payload: { workspaceId: string; error?: string },
  ): boolean;
  override emit(event: 'bootstrap-progress', payload: SSHBootstrapProgress): boolean;
  override emit(event: 'host-state-changed', payload: SSHHostStateChanged): boolean;
  override emit(
    event: 'workspace-activation-failed',
    payload: { workspaceId: string; hostId: string; error: string },
  ): boolean;
  override emit(event: string, payload: unknown): boolean {
    return super.emit(event, payload);
  }

  /**
   * The owner id for remote runtimes (`--user-id`): the desktop's local account
   * id, so ownership is the same on every machine. It never depends on a Cairnly
   * Cloud sign-in.
   */
  private getBootstrapUserId(): string {
    const authenticatedUserId = this.store.get('authenticatedUserId');
    if (authenticatedUserId?.trim()) {
      return authenticatedUserId.trim();
    }
    return this.store.get('clientProfileId');
  }

  private readRemoteWorkspaces(): StoredRemoteWorkspace[] {
    return this.store.get('workspaces').filter(isRemoteWorkspace);
  }

  private writeRemoteWorkspace(entry: StoredRemoteWorkspace): StoredRemoteWorkspace {
    const space = ensureSshSpace(this.store, entry);
    const stored = entry.spaceId === space.id ? entry : { ...entry, spaceId: space.id };
    const existing = this.store.get('workspaces');
    const next = existing.some((workspace) => workspace.id === stored.id)
      ? existing.map((workspace) => (workspace.id === stored.id ? stored : workspace))
      : [...existing, stored];
    this.store.set('workspaces', next);
    return stored;
  }

  private rollbackRemoteWorkspaceSave(
    pending: StoredRemoteWorkspace,
    prior: StoredRemoteWorkspace | undefined,
  ): StoredRemoteWorkspace[] {
    const ownedIds = new Set([
      pending.id,
      this.resolveWorkspaceAlias(pending.id),
    ]);
    const current = this.store.get('workspaces');
    const next = current.filter((workspace) => !(
      isRemoteWorkspace(workspace)
      && workspace.workspaceKey === pending.workspaceKey
      && ownedIds.has(workspace.id)
    ));
    if (
      prior
      && !next.some(
        (workspace) => isRemoteWorkspace(workspace)
          && workspace.workspaceKey === prior.workspaceKey,
      )
    ) {
      next.push(prior);
    }
    this.store.set('workspaces', next);
    return next.filter(isRemoteWorkspace);
  }

  private createLocalRemoteWorkspaceId(): string {
    const existingIds = new Set(this.store.get('workspaces').map((workspace) => workspace.id));
    let id: string;
    do {
      id = `ssh_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    } while (existingIds.has(id));
    return id;
  }

  private clearLastActiveWorkspaceIfMatches(workspaceId: string): void {
    if (this.store.get('lastActiveWorkspaceId') === workspaceId) {
      this.store.set('lastActiveWorkspaceId', null);
    }
  }

  private async validateRemoteRuntime(runtimeUrl: string, expectedUserId: string): Promise<void> {
    const health = await fetchRuntimeHealth(runtimeUrl);
    const compatible = isCompatibleRuntime(health, {
      apiVersion: REQUIRED_RUNTIME_API_VERSION,
      runtimeVersion: requiredRuntimeVersion(),
      variant: variant.variant,
    });

    // The remote runtime runs under `--user-id <local account id>` and owns its
    // data as that id; its local profile reports it. A Cairnly Cloud sign-in is not
    // required, so the cloud identity is not part of this check.
    const remoteProfile = await fetchLocalProfile(runtimeUrl);
    const remoteUserId = typeof remoteProfile?.id === 'string' ? remoteProfile.id.trim() : '';
    assertRemoteRuntimeValidation({ compatible, remoteUserId, expectedUserId });
  }

  private async validateHostRuntime(runtimeUrl: string, expectedUserId: string): Promise<void> {
    try {
      await this.dependencies.validateRemoteRuntime(runtimeUrl, expectedUserId);
    } catch (error) {
      // A structured HTTP response proves the Runtime answered through the
      // tunnel. Do not turn its validation failure into an SSH/network error,
      // or publish an endpoint before the identity checks have succeeded.
      if (!isRuntimeError(error)) throw error;
      const { status, code, request_id: requestId, message } = error;
      const incompatible = isVersionIncompatibleError(error);
      const authentication = status === 401 || status === 403;
      const diagnosticMessage = `Runtime validation returned HTTP ${status} (${code}): ${message}`;
      throw new RemoteHostConnectionError(toRemoteHostFailure(authentication ? 'auth' : 'start', {
        code: incompatible ? 'runtime_api_incompatible'
          : authentication ? code : 'runtime_validation_failed',
        message: diagnosticMessage,
        retryable: !incompatible && (status === 408 || status === 429 || (status >= 500 && status < 600)),
        requestId,
      }), diagnosticMessage);
    }
  }

  private readHostWorkspaces(hostId: string): StoredRemoteWorkspace[] {
    return this.readRemoteWorkspaces().filter((workspace) => buildRemoteHostId(workspace) === hostId);
  }

  private findRemoteHostRepresentative(hostId: string): StoredRemoteWorkspace | null {
    return this.readHostWorkspaces(hostId)[0] ?? null;
  }

  private findStoredSshSpace(hostId: string): StoredSshSpace | null {
    return this.store.get('spaces').find(
      (space): space is StoredSshSpace => (
        space.kind === 'ssh' && buildRemoteHostId(space) === hostId
      ),
    ) ?? null;
  }

  private currentAuthScope(): string {
    return this.getBootstrapUserId();
  }

  private registryKeyFor(hostId: string, authScope = this.currentAuthScope()): string {
    return buildRemoteHostRegistryKey(hostId, authScope);
  }

  private getHostConnectionEntry(hostId: string): HostConnectionEntry {
    const authScope = this.currentAuthScope();
    const registryKey = this.registryKeyFor(hostId, authScope);
    const existing = this.hostConnections.get(registryKey);
    if (existing) return existing;
    const entry: HostConnectionEntry = {
      hostId,
      registryKey,
      tunnelId: `ssh-runtime:${registryKey}`,
      authScope,
      status: 'idle',
      attempts: 0,
      error: null,
      failure: null,
      connectedAt: null,
      logFilePath: null,
      desired: false,
      operationGeneration: 0,
      endpointGeneration: this.hostEndpointGenerations.get(hostId) ?? 0,
      runtimeUrl: null,
      runtimeTransportToken: null,
      localPort: null,
      remotePort: null,
      quietRetryIndex: 0,
      retryTimer: null,
      unreachableNotified: false,
      remotePlatform: null,
      remoteShell: null,
      descriptor: null,
      forceStopTarget: null,
    };
    this.hostConnections.set(registryKey, entry);
    this.tunnelOwners.set(entry.tunnelId, registryKey);
    return entry;
  }

  private currentHostConnectionEntry(hostId: string): HostConnectionEntry | null {
    return this.hostConnections.get(this.registryKeyFor(hostId)) ?? null;
  }

  private remoteRuntimeEnvironment(entry: HostConnectionEntry): RemoteRuntimeEnvironment {
    if (!entry.remotePlatform) {
      throw new Error('Remote host platform metadata is unavailable; reconnect the host.');
    }
    return {
      platform: entry.remotePlatform,
      shell: entry.remoteShell,
    };
  }

  private clearQuietRetry(entry: HostConnectionEntry): void {
    if (entry.retryTimer) clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
  }

  private nextEndpointGeneration(hostId: string, entry?: HostConnectionEntry): number {
    const next = Math.max(
      this.hostEndpointGenerations.get(hostId) ?? 0,
      entry?.endpointGeneration ?? 0,
    ) + 1;
    this.hostEndpointGenerations.set(hostId, next);
    if (entry) entry.endpointGeneration = next;
    return next;
  }

  private clearRuntimeTransportAuth(
    entry: HostConnectionEntry,
    additionalRuntimeUrl?: string | null,
  ): void {
    const runtimeUrls = new Set<string>();
    if (entry.runtimeUrl) runtimeUrls.add(entry.runtimeUrl);
    const tunnelRuntimeUrl = this.tunnelManager.getRuntimeUrl(entry.tunnelId);
    if (tunnelRuntimeUrl) runtimeUrls.add(tunnelRuntimeUrl);
    if (additionalRuntimeUrl) runtimeUrls.add(additionalRuntimeUrl);
    for (const runtimeUrl of runtimeUrls) {
      this.dependencies.configureRuntimeTransportAuth(runtimeUrl, null);
    }
  }

  private forgetRemoteRuntime(entry: HostConnectionEntry): void {
    entry.runtimeTransportToken = null;
    entry.remotePort = null;
    entry.remotePlatform = null;
    entry.remoteShell = null;
    entry.connectedAt = null;
  }

  private writeConnectionLog(
    entry: HostConnectionEntry,
    level: SSHConnectionLogLevel,
    event: string,
    detail: Record<string, unknown> = {},
  ): void {
    if (!entry.logFilePath) return;
    void writeSSHConnectionLog(entry.logFilePath, level, event, detail);
  }

  private async startConnectionLog(
    entry: HostConnectionEntry,
    config: RemoteHostDescriptor,
  ): Promise<void> {
    entry.connectedAt = null;
    const directory = this.dependencies.connectionLogDirectory;
    entry.logFilePath = directory
      ? await createSSHConnectionLog(directory, {
        hostId: entry.hostId,
        label: remoteHostLabel(config),
        host: config.host,
        user: config.user,
        port: config.port,
        operationGeneration: entry.operationGeneration,
        workspaceIds: this.readHostWorkspaces(entry.hostId).map((workspace) => workspace.id),
      })
      : null;
  }

  private updateHostState(
    hostId: string,
    patch: Partial<HostConnectionEntry>,
    representative: RemoteHostDescriptor | null = this.findRemoteHostRepresentative(hostId),
    entry = this.getHostConnectionEntry(hostId),
    notifyUser = false,
  ): void {
    Object.assign(entry, patch);
    const logLevel: SSHConnectionLogLevel = entry.status === 'runtime_failed'
      ? 'error'
      : entry.status === 'unreachable'
        ? 'warn'
        : 'info';
    this.writeConnectionLog(entry, logLevel, 'connection.state', {
      status: entry.status,
      attempts: entry.attempts,
      localPort: entry.localPort,
      remotePort: entry.remotePort,
      connectedAt: entry.connectedAt,
      error: entry.error,
      failureCode: entry.failure?.code,
      failurePhase: entry.failure?.phase,
    });
    this.hostEndpointGenerations.set(
      hostId,
      Math.max(this.hostEndpointGenerations.get(hostId) ?? 0, entry.endpointGeneration),
    );
    const workspaceIds = this.readHostWorkspaces(hostId)
      .filter(workspace => entry.status !== 'connected' || !isLocalRemoteWorkspaceId(workspace.id))
      .map(workspace => workspace.id);
    this.emit('host-state-changed', {
      hostId,
      label: representative ? remoteHostLabel(representative) : hostId,
      status: entry.status,
      connected: entry.status === 'connected' && Boolean(entry.runtimeUrl),
      runtimeUrl: entry.runtimeUrl,
      runtimeTransportToken: entry.runtimeUrl ? entry.runtimeTransportToken : null,
      localPort: entry.localPort,
      remotePort: entry.remotePort,
      generation: entry.endpointGeneration,
      workspaceIds,
      attempts: entry.attempts,
      error: entry.error,
      failure: entry.failure,
      connectedAt: entry.connectedAt,
      logFilePath: entry.logFilePath,
      notifyUser,
    });
  }

  private handleTunnelDisconnected(tunnelId: string, error?: string): void {
    const registryKey = this.tunnelOwners.get(tunnelId);
    if (!registryKey) return;
    const entry = this.hostConnections.get(registryKey);
    if (!entry || entry.tunnelId !== tunnelId) return;

    const inFlight = this.hostConnectionCoordinator.current(registryKey);
    // Failed connect attempts are owned by connectHostConfig. Let its retry
    // loop report the final state rather than flashing idle between attempts.
    // Once connected has been published, however, even the tiny interval
    // before the coordinator promise settles must be treated as a real drop.
    if (inFlight && entry.status !== 'connected') return;

    entry.unreachableNotified = false;
    this.writeConnectionLog(entry, 'warn', 'tunnel.disconnected', {
      error: error ?? 'SSH tunnel disconnected.',
    });
    this.updateHostState(entry.hostId, {
      status: entry.desired ? 'connecting' : 'idle',
      attempts: 0,
      error: error ?? 'SSH tunnel disconnected.',
      failure: null,
      connectedAt: null,
    }, entry.descriptor ?? this.findRemoteHostRepresentative(entry.hostId), entry);

    if (entry.desired) {
      const reconnect = (): void => {
        if (
          this.hostConnections.get(entry.registryKey) !== entry
          || !entry.desired
          || (entry.status === 'connected' && Boolean(entry.runtimeUrl))
        ) {
          return;
        }
        const descriptor = entry.descriptor ?? this.findRemoteHostRepresentative(entry.hostId);
        if (!descriptor) return;
        void this.connectHostDescriptor(descriptor).catch(() => {
          // The normal retry path schedules quiet retries after attempt three.
        });
      };
      if (inFlight) {
        void inFlight.then(reconnect, reconnect);
      } else {
        queueMicrotask(reconnect);
      }
    }
  }

  private resolveWorkspaceAlias(workspaceId: string): string {
    let resolved = workspaceId;
    const visited = new Set<string>();
    while (this.workspaceIdAliases.has(resolved) && !visited.has(resolved)) {
      visited.add(resolved);
      resolved = this.workspaceIdAliases.get(resolved)!;
    }
    return resolved;
  }

  /**
   * Once a machine connects, re-register by folder each of its projects whose
   * id its runtime does not list but whose folder it still lists under
   * another id, or whose id it forwards to another (a fold), so the record
   * takes the id its chats live under (the runtime folds duplicate
   * registrations of a folder at startup). A folder the runtime knows nothing
   * of is left alone: registering it would mint an empty workspace, possibly
   * for a folder removed from the machine, and there is no cheap way to check
   * from here. Never blocks the connection; a
   * project that cannot be re-registered now is healed when it is opened.
   */
  private scheduleWorkspaceIdReconcile(hostId: string, entry: HostConnectionEntry): void {
    const runtimeUrl = entry.runtimeUrl;
    if (!runtimeUrl || this.workspaceIdReconciles.has(hostId)) return;
    const generation = entry.endpointGeneration;
    const isCurrent = () => entry.status === 'connected' && entry.runtimeUrl === runtimeUrl
      && entry.endpointGeneration === generation;
    const records = this.readHostWorkspaces(hostId).filter((workspace) => !isLocalRemoteWorkspaceId(workspace.id));
    const reconcile = reconcileWorkspaceIds(
      records,
      () => listWorkspaces(runtimeUrl),
      async (workspace) => {
        if (!isCurrent()) throw new Error('The connection changed before the project was re-registered.');
        const activated = await this.activateConnectedWorkspace(workspace.id);
        if (!activated) throw new Error('The Space disconnected before the project was re-registered.');
        if (activated.config.id !== workspace.id) {
          this.workspaceManager.replaceWorkspaceRecordId(workspace.id, activated.config.id);
        }
        return activated.config.id;
      },
      (workspace, error) => {
        log.warn(`[ssh] host=${hostId} could not re-register project ${workspace.id}: ${error instanceof Error ? error.message : String(error)}`);
      },
      // The runtime stores a folder resolved (symlinks, ~), the record keeps
      // it as typed, so a fold forward from the runtime also counts.
      async (workspace, registered) => listsRemoteFolder(registered, workspace.remoteRoot)
        || await runtimeMovedTo(workspace.id, (id) => getWorkspace(runtimeUrl, id)) !== null,
    )
      .then((moves) => {
        if (moves.length === 0) return;
        log.info(`[ssh] host=${hostId} re-registered projects under the ids their chats live under: ${moves.map(({ from, to }) => `${from} -> ${to}`).join(', ')}`);
      })
      .catch((error) => {
        log.warn(`[ssh] host=${hostId} project id re-check failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        if (this.workspaceIdReconciles.get(hostId) === reconcile) this.workspaceIdReconciles.delete(hostId);
      });
    this.workspaceIdReconciles.set(hostId, reconcile);
  }

  private recordWorkspaceAlias(previousId: string, currentId: string): void {
    if (previousId === currentId) return;

    // A remote database reset or restore can legitimately produce A -> B -> A
    // for the same workspace key. Make the newly returned id canonical and
    // retarget every older alias directly to it so the map cannot form a cycle.
    const aliasesToRetarget = [...this.workspaceIdAliases.keys()].filter(
      (alias) => alias !== currentId && this.resolveWorkspaceAlias(alias) === previousId,
    );
    this.workspaceIdAliases.delete(currentId);
    for (const alias of aliasesToRetarget) {
      this.workspaceIdAliases.set(alias, currentId);
    }
    this.workspaceIdAliases.set(previousId, currentId);
  }

  /**
   * Hand every connected remote runtime the local runtime's current access
   * token. Only the local runtime refreshes the Supabase session (refresh
   * tokens rotate, and replaying a spent one signs out every holder), so a
   * remote runtime only ever holds access tokens and gets each new one from
   * here. A failure is logged; that host's runtime signs out when its token
   * expires and reconnecting stages a fresh one.
   */
  async restageSessionToken(): Promise<void> {
    const connected = [...this.hostConnections.values()].filter(
      (entry) => entry.status === 'connected' && entry.descriptor,
    );
    if (connected.length === 0) return;
    const sessionToken = await this.dependencies.getSessionToken();
    if (!sessionToken) return;
    await Promise.all(connected.map(async (entry) => {
      const config = entry.descriptor as RemoteHostDescriptor;
      const result = await this.dependencies.stageRemoteRuntimeAuth({
        host: config.host,
        user: config.user,
        sshPort: config.port,
        identityFile: config.identityFile,
        configAlias: config.configAlias,
        userId: entry.authScope,
        sessionToken,
      });
      if (!result.ok) {
        this.writeConnectionLog(entry, 'warn', 'auth.restage_failed', { error: result.error });
      }
    }));
  }

  private async bootstrapAndConnectHost(
    config: RemoteHostDescriptor,
    entry: HostConnectionEntry,
    operationGeneration: number,
  ): Promise<HostTransportConnection> {
    if (!this.isCurrentConnectionOperation(entry, operationGeneration)) {
      throw new Error('SSH connection attempt was superseded.');
    }
    // Cairnly Cloud is optional: stage its session on the remote only when the
    // user is connected. Without it the remote runtime still starts and works
    // with local providers and BYO keys.
    const sessionToken = await this.dependencies.getSessionToken();
    const bootstrap = await this.dependencies.bootstrapRemoteRuntime({
      host: config.host,
      user: config.user,
      sshPort: config.port,
      userId: entry.authScope,
      ...(sessionToken ? { sessionToken } : {}),
      identityFile: config.identityFile,
      configAlias: config.configAlias,
      onProgress: (progress) => {
        if (!this.isCurrentConnectionOperation(entry, operationGeneration)) return;
        this.writeConnectionLog(entry, 'info', 'bootstrap.progress', progress);
        this.emit('bootstrap-progress', { ...progress, hostId: entry.hostId });
      },
    });
    if (!bootstrap.ok) {
      if (this.isCurrentConnectionOperation(entry, operationGeneration)) {
        entry.forceStopTarget = bootstrap.runtimeFailure?.forceStopTarget ?? null;
      }
      const failure = toRemoteHostFailure(
        bootstrap.phase,
        bootstrap.runtimeFailure,
        bootstrap.error,
      );
      throw new RemoteHostConnectionError(
        failure,
        `Remote bootstrap failed (${bootstrap.phase}): ${bootstrap.error}`,
        bootstrap.runtimeDiagnostics,
      );
    }
    const runtimeTransportToken = bootstrap.runtimeTransportToken;
    if (!runtimeTransportToken) {
      const diagnosticMessage = 'Remote bootstrap did not return a transport-auth token.';
      throw new RemoteHostConnectionError(
        toRemoteHostFailure('auth', {
          code: 'runtime_transport_auth_missing',
          message: diagnosticMessage,
          retryable: false,
        }),
        diagnosticMessage,
      );
    }
    if (!this.isCurrentConnectionOperation(entry, operationGeneration)) {
      throw new Error('SSH connection attempt was superseded.');
    }
    const previousRuntimeUrl = entry.runtimeUrl;
    const previousRuntimeTransportToken = entry.runtimeTransportToken;
    entry.remotePlatform = bootstrap.platform;
    entry.remoteShell = bootstrap.shell;
    entry.remotePort = bootstrap.runtimePort;
    entry.runtimeTransportToken = runtimeTransportToken;

    const { runtimeUrl } = await this.tunnelManager.connect({
      id: entry.tunnelId,
      host: config.host,
      user: config.user,
      sshPort: config.port,
      remotePort: bootstrap.runtimePort,
      identityFile: config.identityFile,
      configAlias: config.configAlias,
      authToken: runtimeTransportToken,
    });
    this.dependencies.configureRuntimeTransportAuth(runtimeUrl, runtimeTransportToken);

    try {
      await this.validateHostRuntime(runtimeUrl, entry.authScope);
      if (!this.isCurrentConnectionOperation(entry, operationGeneration)) {
        this.clearRuntimeTransportAuth(entry, runtimeUrl);
        await this.tunnelManager.disconnect(entry.tunnelId);
        throw new Error('SSH connection attempt was superseded.');
      }
    } catch (error) {
      this.clearRuntimeTransportAuth(entry, runtimeUrl);
      await this.tunnelManager.disconnect(entry.tunnelId);
      throw error;
    }

    return {
      runtimeUrl,
      endpointChanged: previousRuntimeUrl !== runtimeUrl
        || previousRuntimeTransportToken !== runtimeTransportToken,
    };
  }

  private async reconnectKnownRemoteRuntime(
    config: RemoteHostDescriptor,
    entry: HostConnectionEntry,
    operationGeneration: number,
  ): Promise<HostTransportConnection> {
    if (!entry.remotePort || !entry.runtimeTransportToken || !entry.remotePlatform) {
      throw new Error('No reusable remote runtime endpoint is available.');
    }
    const { runtimeUrl } = await this.tunnelManager.connect({
      id: entry.tunnelId,
      host: config.host,
      user: config.user,
      sshPort: config.port,
      remotePort: entry.remotePort,
      identityFile: config.identityFile,
      configAlias: config.configAlias,
      authToken: entry.runtimeTransportToken,
    });
    this.dependencies.configureRuntimeTransportAuth(runtimeUrl, entry.runtimeTransportToken);
    try {
      await this.validateHostRuntime(runtimeUrl, entry.authScope);
      if (!this.isCurrentConnectionOperation(entry, operationGeneration)) {
        throw new Error('SSH connection attempt was superseded.');
      }
    } catch (error) {
      await this.tunnelManager.disconnect(entry.tunnelId);
      throw error;
    }
    return {
      runtimeUrl,
      endpointChanged: entry.runtimeUrl !== runtimeUrl,
    };
  }

  private assertTunnelStillConnected(entry: HostConnectionEntry, runtimeUrl: string): void {
    if (this.tunnelManager.getRuntimeUrl(entry.tunnelId) !== runtimeUrl) {
      throw new Error('SSH tunnel disconnected while validating the remote runtime.');
    }
  }

  private isCurrentConnectionOperation(
    entry: HostConnectionEntry,
    operationGeneration: number,
  ): boolean {
    return this.hostConnections.get(entry.registryKey) === entry
      && entry.operationGeneration === operationGeneration
      && entry.desired;
  }

  private scheduleQuietRetry(entry: HostConnectionEntry, config: RemoteHostDescriptor): void {
    if (!entry.desired || entry.retryTimer) return;
    const operationGeneration = entry.operationGeneration;
    const delayMs = this.dependencies.quietRetryDelayMs(entry.quietRetryIndex);
    entry.quietRetryIndex += 1;
    this.writeConnectionLog(entry, 'info', 'connection.retry_scheduled', {
      retryIndex: entry.quietRetryIndex,
      delayMs,
    });
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      if (!this.isCurrentConnectionOperation(entry, operationGeneration)) return;
      void this.connectHostConfig(config, true).catch(() => {
        // connectHostConfig keeps the host unavailable and schedules the next
        // capped, jittered retry while demand remains active.
      });
    }, delayMs);
    if (typeof entry.retryTimer.unref === 'function') entry.retryTimer.unref();
  }

  private connectHostConfig(config: RemoteHostDescriptor, quietRetry = false): Promise<string> {
    const hostId = buildRemoteHostId(config);
    const entry = this.getHostConnectionEntry(hostId);
    const operationGeneration = entry.operationGeneration;
    return this.hostConnectionCoordinator.run(
      entry.registryKey,
      () => this.hostOperationSerializer.run(hostId, async (): Promise<string> => {
        if (!this.isCurrentConnectionOperation(entry, operationGeneration)) {
          throw new Error('SSH connection attempt was superseded.');
        }

        const existingRuntimeUrl = this.tunnelManager.getRuntimeUrl(entry.tunnelId);
        if (existingRuntimeUrl) {
          const existingRuntimeTransportToken = this.tunnelManager.getAuthToken(entry.tunnelId);
          if (existingRuntimeTransportToken) {
            entry.runtimeTransportToken = existingRuntimeTransportToken;
            this.dependencies.configureRuntimeTransportAuth(
              existingRuntimeUrl,
              existingRuntimeTransportToken,
            );
            try {
              await this.validateHostRuntime(existingRuntimeUrl, entry.authScope);
              if (!this.isCurrentConnectionOperation(entry, operationGeneration)) {
                throw new Error('SSH connection attempt was superseded.');
              }
              this.assertTunnelStillConnected(entry, existingRuntimeUrl);
              const info = this.tunnelManager.getInfo(entry.tunnelId);
              this.clearQuietRetry(entry);
              entry.quietRetryIndex = 0;
              this.updateHostState(hostId, {
                status: 'connected',
                runtimeUrl: existingRuntimeUrl,
                localPort: info?.localPort ?? null,
                remotePort: info?.remotePort ?? null,
                endpointGeneration: entry.runtimeUrl === existingRuntimeUrl
                  ? entry.endpointGeneration
                  : this.nextEndpointGeneration(hostId, entry),
                error: null,
                failure: null,
                connectedAt: entry.connectedAt ?? Date.now(),
                unreachableNotified: false,
              }, config, entry);
              this.scheduleWorkspaceIdReconcile(hostId, entry);
              return existingRuntimeUrl;
            } catch (error) {
              // A cached endpoint can outlive its runtime or SSH transport.
              // Rebuild the forward when authenticated validation fails.
              await this.tunnelManager.disconnect(entry.tunnelId);
              if (!this.isCurrentConnectionOperation(entry, operationGeneration)) {
                throw error;
              }
            }
          } else {
            await this.tunnelManager.disconnect(entry.tunnelId);
          }
          this.updateHostState(hostId, {
            status: 'connecting',
            error: null,
            failure: null,
            connectedAt: null,
          }, config, entry);
        }

        try {
          let attemptKnownRuntimeRecovery = Boolean(
            entry.runtimeUrl
            && entry.remotePort
            && entry.runtimeTransportToken
            && entry.remotePlatform,
          );
          const connection = await withHostConnectionBackoff(
            async () => {
              let connected: HostTransportConnection | null = null;
              if (attemptKnownRuntimeRecovery) {
                attemptKnownRuntimeRecovery = false;
                try {
                  connected = await this.reconnectKnownRemoteRuntime(
                    config,
                    entry,
                    operationGeneration,
                  );
                } catch {
                  // The daemon may have restarted or rotated its token. The
                  // idempotent bootstrap path below discovers the new endpoint.
                }
              }
              connected ??= await this.bootstrapAndConnectHost(
                config,
                entry,
                operationGeneration,
              );
              if (!this.isCurrentConnectionOperation(entry, operationGeneration)) {
                throw new Error('SSH connection attempt was superseded.');
              }
              this.assertTunnelStillConnected(entry, connected.runtimeUrl);
              return connected;
            },
            {
              maxAttempts: quietRetry ? 1 : SSH_HOST_CONNECT_ATTEMPTS,
              baseDelayMs: this.dependencies.retryBaseDelayMs,
              sleep: this.dependencies.retrySleep,
              onAttempt: (attempt) => {
                if (quietRetry) return;
                this.updateHostState(hostId, {
                  status: 'connecting',
                  attempts: attempt,
                  error: null,
                  failure: null,
                  connectedAt: null,
                }, config, entry);
              },
              shouldRetry: (error) => {
                const failure = remoteHostFailureFromError(error);
                return failure?.retryable !== false
                  && failure?.interactiveAuthRequired !== true;
              },
            },
          );
          if (!this.isCurrentConnectionOperation(entry, operationGeneration)) {
            this.clearRuntimeTransportAuth(entry, connection.runtimeUrl);
            await this.tunnelManager.disconnect(entry.tunnelId);
            throw new Error('SSH connection attempt was superseded.');
          }
          const info = this.tunnelManager.getInfo(entry.tunnelId);
          this.clearQuietRetry(entry);
          entry.quietRetryIndex = 0;
          this.updateHostState(hostId, {
            status: 'connected',
            runtimeUrl: connection.runtimeUrl,
            localPort: info?.localPort ?? null,
            remotePort: info?.remotePort ?? null,
            endpointGeneration: connection.endpointChanged
              ? this.nextEndpointGeneration(hostId, entry)
              : entry.endpointGeneration,
            error: null,
            failure: null,
            connectedAt: entry.connectedAt ?? Date.now(),
            unreachableNotified: false,
          }, config, entry);
          this.scheduleWorkspaceIdReconcile(hostId, entry);
          return connection.runtimeUrl;
        } catch (error) {
          await this.tunnelManager.disconnect(entry.tunnelId);
          if (!this.isCurrentConnectionOperation(entry, operationGeneration)) throw error;
          const failure = remoteHostFailureFromError(error);
          const runtimeFailed = Boolean(failure && failure.kind !== 'network');
          const diagnosticMessage = error instanceof RemoteHostConnectionError
            ? error.diagnosticMessage
            : error instanceof Error
              ? error.message
              : String(error);
          log.warn(
            `[ssh] host=${remoteHostLabel(config)} connection failed`
              + ` code=${failure?.code ?? 'unknown'} phase=${failure?.phase ?? 'unknown'}`
              + ` error=${diagnosticMessage}`,
          );
          if (error instanceof RemoteHostConnectionError) {
            for (const diagnostic of error.runtimeDiagnostics) {
              this.writeConnectionLog(entry, 'error', 'runtime.log.tail', {
                source: diagnostic.source,
                content: diagnostic.content,
                truncated: diagnostic.truncated,
                ...(diagnostic.sizeBytes !== undefined
                  ? { sizeBytes: diagnostic.sizeBytes }
                  : {}),
              });
            }
          }
          this.writeConnectionLog(entry, 'error', 'connection.failed', {
            code: failure?.code ?? 'unknown',
            phase: failure?.phase ?? 'unknown',
            diagnosticMessage,
            ...(failure?.requestId ? { requestId: failure.requestId } : {}),
          });
          if (runtimeFailed) {
            const hadRuntimeUrl = Boolean(entry.runtimeUrl);
            this.clearRuntimeTransportAuth(entry);
            this.forgetRemoteRuntime(entry);
            entry.runtimeUrl = null;
            entry.localPort = null;
            if (hadRuntimeUrl) this.nextEndpointGeneration(hostId, entry);
          }
          const notifyUser = !quietRetry
            && !entry.unreachableNotified
            && failure?.interactiveAuthRequired !== true;
          if (notifyUser) entry.unreachableNotified = true;
          this.updateHostState(hostId, {
            status: runtimeFailed ? 'runtime_failed' : 'unreachable',
            error: failure?.message ?? 'Could not reach the remote machine.',
            failure,
            connectedAt: null,
          }, config, entry, notifyUser);
          if (
            failure?.retryable !== false
            && failure?.interactiveAuthRequired !== true
          ) {
            this.scheduleQuietRetry(entry, config);
          }
          throw markIssueReported(error);
        }
      }),
    );
  }

  private sanitizeStoredRemoteWorkspaceRecords(): void {
    const workspaces = this.store.get('workspaces');
    const keyTargets = new Map<string, Set<string>>();
    let changed = false;
    const sanitized = workspaces.map((workspace) => {
      if (!isRemoteWorkspace(workspace)) return workspace;
      const { runtimePort: _runtimePort, ...withoutRuntimePort } =
        workspace as StoredRemoteWorkspace & { runtimePort?: number };
      const workspaceKey = buildRemoteWorkspaceKey(withoutRuntimePort);
      const targets = keyTargets.get(workspace.workspaceKey) ?? new Set<string>();
      targets.add(workspaceKey);
      keyTargets.set(workspace.workspaceKey, targets);
      if ('runtimePort' in workspace || workspace.workspaceKey !== workspaceKey) {
        changed = true;
        return { ...withoutRuntimePort, workspaceKey } as StoredRemoteWorkspace;
      }
      return workspace;
    });

    if (changed) {
      this.store.set('workspaces', sanitized);
    }

    // Re-key only a selection with one provable folder/login owner. An old key
    // shared by multiple logins cannot safely authorize either cached chat.
    // This forgets ambiguous UI selection, not any Runtime chat or project data.
    const chatIds = this.store.get('chatIds') ?? {};
    const nextChatIds = { ...chatIds };
    let selectionsChanged = false;
    for (const [oldKey, targets] of keyTargets) {
      if ((targets.size === 1 && targets.has(oldKey)) || !Object.hasOwn(chatIds, oldKey)) continue;
      if (targets.size === 1) {
        const [newKey] = targets;
        if (!Object.hasOwn(nextChatIds, newKey)) nextChatIds[newKey] = chatIds[oldKey];
      }
      delete nextChatIds[oldKey];
      selectionsChanged = true;
    }
    if (selectionsChanged) this.store.set('chatIds', nextChatIds);
  }

  private migrateLegacyRemoteWorkspaces(): void {
    const legacy = this.store.get('remoteWorkspaces');
    if (!Array.isArray(legacy) || legacy.length === 0) {
      return;
    }

    const workspaces = this.store.get('workspaces');
    const existingIds = new Set(workspaces.map((workspace) => workspace.id));
    const now = new Date().toISOString();
    const migrated = legacy
      .filter((workspace) => !existingIds.has(workspace.id))
      .map((workspace) => {
        const { runtimePort: _runtimePort, ...rest } = workspace as StoredRemoteWorkspace & { runtimePort?: number };
        return {
          ...rest,
          kind: 'ssh' as const,
          workspaceRoot: normalizeRemoteWorkspaceRoot(rest.remoteRoot),
          workspaceKey: buildRemoteWorkspaceKey(rest),
          createdAt: now,
          updatedAt: now,
        };
      });

    if (migrated.length > 0) {
      this.store.set('workspaces', [...workspaces, ...migrated]);
    }
    this.store.set('remoteWorkspaces', []);
  }

  // ── SSH Config ────────────────────────────────────────────────────────────

  async loadHosts(configPath?: string): Promise<SSHHost[]> {
    return parseSSHConfig(configPath);
  }

  async selectConfigFile(): Promise<string | null> {
    const dialog = typeof electron === 'object' && electron !== null
      ? (electron as ElectronWithDialog).dialog
      : null;
    if (!dialog?.showOpenDialog) {
      throw new Error('SSH config selection is only available in the desktop app.');
    }
    const result = await dialog.showOpenDialog({
      title: 'Select SSH Config File',
      defaultPath: defaultSSHConfigPath(),
      properties: ['openFile'],
      filters: [{ name: 'SSH Config', extensions: ['*'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  }

  // ── Remote Workspaces (persisted) ─────────────────────────────────────────

  /**
   * Add a remote SSH workspace to local desktop state.
   *
   * Folder browsing is handled by picker sessions, but saving the selected
   * workspace should not depend on that temporary session still being alive.
   * Opening/connecting the saved SSH workspace is handled separately.
   */
  async addWorkspace(config: Omit<RemoteWorkspaceConfig, 'id'> & { spacePreferences?: SpaceIdentity }, options: { shouldPersist?: () => boolean } = {}): Promise<StoredRemoteWorkspace> {
    const ownerIsCurrent = options.shouldPersist ?? (() => true);
    if (!ownerIsCurrent()) throw new Error('Workspace attachment was superseded.');
    const identity = normalizeSshConnectionIdentity({
      host: config.host,
      user: config.user,
      sshPort: config.port,
      identityFile: config.identityFile,
      configAlias: config.configAlias,
    });
    const remoteRoot = normalizeRemoteWorkspaceRoot(config.remoteRoot);
    const workspaceKey = buildRemoteWorkspaceKey({
      ...config,
      host: identity.host,
      user: identity.user,
      port: identity.sshPort,
      identityFile: identity.identityFile,
      configAlias: identity.configAlias,
      remoteRoot,
    });

    const now = new Date().toISOString();
    const prior = this.readRemoteWorkspaces().find((workspace) => workspace.workspaceKey === workspaceKey);
    // Save presentation once, before either connected or deferred registration.
    // Reusing a connection must never rename an existing Space.
    const space = ensureSshSpace(this.store, {
      host: identity.host, user: identity.user, port: identity.sshPort,
      identityFile: identity.identityFile, configAlias: identity.configAlias,
    }, { preferences: config.spacePreferences });
    const pending: StoredRemoteWorkspace = {
      id: prior?.id ?? this.createLocalRemoteWorkspaceId(),
      kind: 'ssh',
      spaceId: space.id,
      label: config.label?.trim() || prior?.label || defaultWorkspaceLabel(remoteRoot),
      host: identity.host,
      user: identity.user,
      port: identity.sshPort,
      remoteRoot,
      workspaceRoot: remoteRoot,
      workspaceKey,
      identityFile: identity.identityFile,
      configAlias: identity.configAlias,
      worktree: prior?.worktree,
      ...(prior?.appearance ? { appearance: prior.appearance } : {}),
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
    };
    const hostId = buildRemoteHostId(pending);
    const entry = this.currentHostConnectionEntry(hostId);

    // A connected host endpoint is valid only for workspace ids already
    // registered with that remote runtime. Register first so listHosts() and
    // host-state-changed can never expose a temporary ssh_* id as connected.
    if (entry?.status === 'connected' && entry.runtimeUrl) {
      const activated = await activateConnectedRemoteWorkspace({
        workspaceManager: this.workspaceManager,
        config: pending,
        runtimeUrl: entry.runtimeUrl,
        environment: this.remoteRuntimeEnvironment(entry),
        shouldPersist: () => (
          ownerIsCurrent()
          && this.hostConnections.get(entry.registryKey) === entry
          && entry.status === 'connected'
          && entry.runtimeUrl !== null
          && this.tunnelManager.getRuntimeUrl(entry.tunnelId) === entry.runtimeUrl
        ),
      });
      if (!ownerIsCurrent()) throw new Error('Workspace attachment was superseded.');
      if (pending.id !== activated.id) {
        this.recordWorkspaceAlias(pending.id, activated.id);
      }
      this.updateHostState(hostId, {}, activated, entry);
      return navigationRecord(activated);
    }

    if (!ownerIsCurrent()) throw new Error('Workspace attachment was superseded.');
    const saved = this.writeRemoteWorkspace(pending);
    this.updateHostState(hostId, {}, saved);
    return navigationRecord(saved);
  }

  renameWorkspace(id: string, label: string): RemoteWorkspaceWithStatus {
    if (!label.trim()) throw new Error('Workspace name is required.');
    return this.updateWorkspace(id, { label });
  }

  updateWorkspace(id: string, patch: WorkspaceEditPatch): RemoteWorkspaceWithStatus {
    const resolvedId = this.resolveWorkspaceAlias(id);
    const workspace = this.findRemoteWorkspaceById(resolvedId);
    if (!workspace) throw new Error(`Remote workspace ${id} was not found.`);

    const updated = this.writeRemoteWorkspace(
      applyWorkspaceEditPatch(workspace, patch, new Date().toISOString()),
    );
    const hostId = buildRemoteHostId(updated);
    const entry = this.currentHostConnectionEntry(hostId);
    this.updateHostState(hostId, {}, updated, entry ?? undefined);
    return {
      ...navigationRecord(updated),
      connected: entry?.status === 'connected' && Boolean(entry.runtimeUrl),
      runtimeUrl: entry?.runtimeUrl ?? null,
    };
  }

  async removeWorkspace(id: string): Promise<void> {
    this.disposePickerSession(id);
    const resolvedId = this.resolveWorkspaceAlias(id);
    const workspace = this.findRemoteWorkspaceById(resolvedId);
    if (!workspace) return;
    this.folderRegistrations.delete(workspace.workspaceKey);
    const hostId = buildRemoteHostId(workspace);
    this.clearLastActiveWorkspaceIfMatches(id);
    this.clearLastActiveWorkspaceIfMatches(resolvedId);
    const existing = this.store.get('workspaces');
    this.store.set('workspaces', existing.filter((item) => item.id !== resolvedId));
    this.workspaceIdAliases.delete(id);
    for (const [oldId, newId] of this.workspaceIdAliases) {
      if (newId === resolvedId) this.workspaceIdAliases.delete(oldId);
    }

    const remaining = this.readHostWorkspaces(hostId);
    if (remaining.length === 0) {
      const entry = this.currentHostConnectionEntry(hostId);
      // A Space outlives its projects. Removing its last project must not tear
      // down the runtime or erase the execution environment the user selected.
      this.updateHostState(hostId, {}, workspace, entry ?? undefined);
    } else {
      this.updateHostState(hostId, {}, remaining[0]);
    }
    this.emit('workspace-disconnected', { workspaceId: resolvedId });
  }

  listWorkspaces(): RemoteWorkspaceWithStatus[] {
    return this.listHosts()
      .flatMap((host) => host.workspaces);
  }

  listHosts(): RemoteHostWithStatus[] {
    const groups = new Map<string, {
      descriptor: RemoteHostDescriptor;
      workspaces: StoredRemoteWorkspace[];
    }>();
    for (const space of reconcileStoredSpaces(this.store)) {
      if (space.kind !== 'ssh') continue;
      groups.set(buildRemoteHostId(space), { descriptor: space, workspaces: [] });
    }
    for (const workspace of this.readRemoteWorkspaces()) {
      const hostId = buildRemoteHostId(workspace);
      const group = groups.get(hostId) ?? { descriptor: workspace, workspaces: [] };
      group.workspaces.push(workspace);
      groups.set(hostId, group);
    }

    return [...groups.entries()]
      .map(([hostId, group]) => {
        const { descriptor, workspaces } = group;
        const entry = this.currentHostConnectionEntry(hostId);
        const runtimeUrl = entry?.runtimeUrl ?? null;
        const connected = entry?.status === 'connected' && Boolean(runtimeUrl);
        const status: RemoteHostConnectionStatus = connected
          ? 'connected'
          : entry?.status ?? 'idle';
        const hostWorkspaces = [...workspaces]
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          .map((workspace) => ({
            ...navigationRecord(workspace),
            connected: connected && !isLocalRemoteWorkspaceId(workspace.id),
            runtimeUrl: isLocalRemoteWorkspaceId(workspace.id) ? null : runtimeUrl,
          }));
        return {
          id: hostId,
          label: remoteHostLabel(descriptor),
          host: descriptor.host,
          user: descriptor.user,
          port: descriptor.port,
          identityFile: descriptor.identityFile,
          configAlias: descriptor.configAlias,
          status,
          connected,
          runtimeUrl,
          localPort: entry?.localPort ?? null,
          remotePort: entry?.remotePort ?? null,
          generation: entry?.endpointGeneration
            ?? this.hostEndpointGenerations.get(hostId)
            ?? 0,
          attempts: entry?.attempts ?? 0,
          error: entry?.error ?? null,
          failure: entry?.failure ?? null,
          connectedAt: connected ? entry?.connectedAt ?? null : null,
          logFilePath: entry?.logFilePath ?? null,
          workspaces: hostWorkspaces,
        };
      })
      .sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
  }

  async readHostConnectionLog(hostId: string): Promise<SSHConnectionLogReadResult> {
    const entry = this.currentHostConnectionEntry(hostId);
    if (!entry?.logFilePath) {
      throw new Error('No connection log is available for this SSH host.');
    }
    return readSSHConnectionLog(entry.logFilePath);
  }

  // ── Connections ───────────────────────────────────────────────────────────

  /** Populate process-local host entries without opening sockets or spawning SSH. */
  initializeConnectionRegistry(): void {
    for (const space of reconcileStoredSpaces(this.store)) {
      if (space.kind !== 'ssh') continue;
      const entry = this.getHostConnectionEntry(buildRemoteHostId(space));
      entry.descriptor = { ...space };
    }
    for (const workspace of this.readRemoteWorkspaces()) {
      const entry = this.getHostConnectionEntry(buildRemoteHostId(workspace));
      entry.descriptor = { ...workspace };
    }
  }

  /** Disconnect every auth-scoped host and invalidate any stale async result. */
  async resetConnectionsForAuthScope(): Promise<void> {
    sshAuthenticationViews.clear();
    const entries = [...this.hostConnections.values()];
    // Runtime workspace ids belong to the authenticated user's remote data
    // scope. Keeping aliases across a scope change can form cycles when user A
    // and user B assign different ids to the same workspace key.
    this.workspaceIdAliases.clear();
    this.folderRegistrations.clear();
    for (const entry of entries) {
      entry.desired = false;
      entry.operationGeneration += 1;
      this.clearQuietRetry(entry);
      this.clearRuntimeTransportAuth(entry);
      this.writeConnectionLog(entry, 'info', 'connection.disconnected', {
        reason: 'auth_scope_reset',
      });
      this.forgetRemoteRuntime(entry);
    }
    const sessionsStopped = sshSessions.closeAll();
    await Promise.all([
      sessionsStopped,
      ...entries.map((entry) => this.tunnelManager.releaseEndpoint(entry.tunnelId)),
      ...entries.flatMap((entry) => (
        entry.logFilePath ? [flushSSHConnectionLog(entry.logFilePath)] : []
      )),
    ]);
    for (const entry of entries) {
      this.tunnelOwners.delete(entry.tunnelId);
      const generation = this.nextEndpointGeneration(entry.hostId, entry);
      const workspaceIds = this.readHostWorkspaces(entry.hostId).map((workspace) => workspace.id);
      this.emit('host-state-changed', {
        hostId: entry.hostId,
        label: remoteHostLabel(this.findRemoteHostRepresentative(entry.hostId) ?? { host: entry.hostId, user: '', port: 22 }),
        status: 'idle',
        connected: false,
        runtimeUrl: null,
        runtimeTransportToken: null,
        localPort: null,
        remotePort: null,
        generation,
        workspaceIds,
        attempts: 0,
        error: null,
        failure: null,
        connectedAt: null,
        logFilePath: entry.logFilePath,
        notifyUser: false,
      });
      for (const workspaceId of workspaceIds) {
        this.emit('workspace-disconnected', { workspaceId });
      }
    }
    this.hostConnections.clear();
  }

  /** Clear registry state and close Desktop's forwards and retained SSH sessions. */
  async shutdownConnections(): Promise<void> {
    await this.resetConnectionsForAuthScope();
    await this.tunnelManager.disconnectAll();
  }

  private async requestHostConnection(config: RemoteHostDescriptor): Promise<string> {
    const hostId = buildRemoteHostId(config);
    const entry = this.getHostConnectionEntry(hostId);
    entry.descriptor = { ...config };
    // A manual request while the host is in its quiet retry phase should get
    // the full visible three-attempt sequence. Invalidating the quiet attempt
    // also prevents its eventual result from racing the user's reconnect.
    const startsFreshOperation = !entry.desired
      || entry.status === 'unreachable'
      || entry.status === 'runtime_failed'
      || Boolean(entry.retryTimer);
    if (startsFreshOperation) {
      entry.operationGeneration += 1;
    }
    entry.desired = true;
    this.clearQuietRetry(entry);
    if (startsFreshOperation) entry.quietRetryIndex = 0;

    if (startsFreshOperation) {
      const previous = this.hostConnectionCoordinator.current(entry.registryKey);
      if (previous) {
        try {
          await previous;
        } catch {
          // A superseded attempt must settle before another bootstrap can
          // write the same remote runtime installation.
        }
      }
      if (!this.isCurrentConnectionOperation(entry, entry.operationGeneration)) {
        throw new Error('SSH connection attempt was superseded.');
      }
      await this.startConnectionLog(entry, config);
    }
    return this.connectHostConfig(config);
  }

  async connectHost(hostId: string): Promise<{
    hostId: string;
    runtimeUrl: string;
    runtimeTransportToken: string;
    environment: RemoteRuntimeEnvironment;
    generation: number;
    workspaceIds: string[];
  }> {
    const representative = this.findRemoteHostRepresentative(hostId)
      ?? this.findStoredSshSpace(hostId);
    if (!representative) {
      throw new Error(`Remote host ${hostId} not found`);
    }
    return this.connectHostDescriptor(representative);
  }

  /** Connect one Space by connection identity; no workspace representative is required. */
  async connectHostDescriptor(config: RemoteHostDescriptor): Promise<{
    hostId: string;
    runtimeUrl: string;
    runtimeTransportToken: string;
    environment: RemoteRuntimeEnvironment;
    generation: number;
    workspaceIds: string[];
  }> {
    const hostId = buildRemoteHostId(config);
    const runtimeUrl = await this.requestHostConnection(config);
    const entry = this.currentHostConnectionEntry(hostId);
    const runtimeTransportToken = entry?.runtimeTransportToken ?? null;
    if (!runtimeTransportToken) {
      throw new Error('Connected SSH runtime did not retain its transport-auth token.');
    }
    if (
      entry?.status !== 'connected'
      || entry.runtimeUrl !== runtimeUrl
      || this.tunnelManager.getRuntimeUrl(entry.tunnelId) !== runtimeUrl
    ) {
      throw new Error('SSH runtime endpoint changed before the connection result was published.');
    }
    return {
      hostId,
      runtimeUrl,
      runtimeTransportToken,
      environment: this.remoteRuntimeEnvironment(entry),
      generation: entry.endpointGeneration,
      workspaceIds: this.readHostWorkspaces(hostId)
        .filter(workspace => !isLocalRemoteWorkspaceId(workspace.id))
        .map(workspace => workspace.id),
    };
  }

  /**
   * Probe a connected host's forwarded runtime immediately. A failed probe
   * emits the normal tunnel-disconnected event, which owns silent recovery.
   */
  async checkHostHealth(hostId: string): Promise<{ healthy: boolean }> {
    const entry = this.currentHostConnectionEntry(hostId);
    if (
      !entry
      || !entry.desired
      || entry.status !== 'connected'
      || !entry.runtimeUrl
    ) {
      return { healthy: false };
    }
    return { healthy: await this.tunnelManager.checkHealth(entry.tunnelId) };
  }

  /** Revalidate only hosts already requested in this app session after system sleep. */
  recoverConnectionsAfterSystemResume(): Promise<void> {
    if (this.resumeRecoveryInFlight) return this.resumeRecoveryInFlight;

    const authScope = this.currentAuthScope();
    const connectedEntries = [...this.hostConnections.values()].filter((entry) => (
      entry.authScope === authScope
      && entry.desired
      && entry.status === 'connected'
      && Boolean(entry.runtimeUrl)
    ));
    const recovery = Promise.all(connectedEntries.map((entry) => (
      this.tunnelManager.checkHealth(entry.tunnelId, { disconnectOnFailure: true })
    )))
      .then(() => undefined)
      .finally(() => {
        if (this.resumeRecoveryInFlight === recovery) {
          this.resumeRecoveryInFlight = null;
        }
      });
    this.resumeRecoveryInFlight = recovery;
    return recovery;
  }

  async connectWorkspace(
    id: string,
  ): Promise<ConnectedRemoteWorkspace> {
    const resolvedId = this.resolveWorkspaceAlias(id);
    const config = this.readRemoteWorkspaces().find((workspace) => workspace.id === resolvedId);
    if (!config) throw new Error(`Remote workspace ${id} not found`);
    await this.connectHost(buildRemoteHostId(config));
    const activated = await this.activateConnectedWorkspace(id);
    if (!activated) throw new Error('The Space disconnected before opening the project.');
    return activated;
  }

  /** Register one folder on an already connected machine. Never starts or retries SSH. */
  async activateConnectedWorkspace(id: string): Promise<ConnectedRemoteWorkspace | null> {
    const resolvedId = this.resolveWorkspaceAlias(id);
    const config = this.readRemoteWorkspaces().find((workspace) => workspace.id === resolvedId);
    if (!config) throw new Error(`Remote workspace ${id} not found`);
    const hostId = buildRemoteHostId(config);
    const entry = this.currentHostConnectionEntry(hostId);
    if (entry?.status !== 'connected' || !entry.runtimeUrl || !entry.runtimeTransportToken) return null;
    const runtimeUrl = entry.runtimeUrl;
    const runtimeTransportToken = entry.runtimeTransportToken;
    const generation = entry.endpointGeneration;
    const operationGeneration = entry.operationGeneration;
    const isCurrent = () => this.isCurrentConnectionOperation(entry, operationGeneration)
      && entry.status === 'connected'
      && entry.runtimeUrl === runtimeUrl
      && entry.endpointGeneration === generation
      && entry.runtimeTransportToken === runtimeTransportToken
      && this.tunnelManager.getRuntimeUrl(entry.tunnelId) === runtimeUrl;
    if (!isCurrent()) return null;
    const retained = this.folderRegistrations.get(config.workspaceKey);
    if (retained?.entry === entry && retained.generation === generation
      && retained.operationGeneration === operationGeneration) {
      const registered = await retained.promise;
      if (!isCurrent()) return null;
      // Reuse verification, not a stale copy of Desktop names or project ids.
      const currentConfig = this.readRemoteWorkspaces().find(workspace => workspace.workspaceKey === config.workspaceKey);
      if (!currentConfig) return null;
      return { ...registered, config: currentConfig, workspaceIds: this.readHostWorkspaces(hostId)
        .filter(workspace => !isLocalRemoteWorkspaceId(workspace.id)).map(workspace => workspace.id) };
    }
    const registration = (async (): Promise<ConnectedRemoteWorkspace> => {
      try {
        const activatedConfig = await activateConnectedRemoteWorkspace({
          workspaceManager: this.workspaceManager,
          config,
          runtimeUrl,
          environment: this.remoteRuntimeEnvironment(entry),
          shouldPersist: () => isCurrent() && this.readRemoteWorkspaces().some(
            workspace => workspace.id === config.id && workspace.workspaceKey === config.workspaceKey,
          ),
        });
        if (!isCurrent()) throw new Error('Project registration was superseded by a Space connection change.');
        this.recordWorkspaceAlias(config.id, activatedConfig.id);
        this.updateHostState(hostId, {}, activatedConfig, entry);
        return {
          config: activatedConfig,
          hostId,
          runtimeUrl,
          runtimeTransportToken,
          generation,
          workspaceIds: this.readHostWorkspaces(hostId)
            .filter(workspace => !isLocalRemoteWorkspaceId(workspace.id))
            .map(workspace => workspace.id),
        };
      } catch (error) {
        // A folder error belongs to this project, not to the validated machine.
        this.emit('workspace-activation-failed', {
          workspaceId: config.id, hostId, error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    })().catch(error => {
      // Successful registration remains verified for this connection. Failed
      // or superseded work must be retryable rather than becoming a cached error.
      if (this.folderRegistrations.get(config.workspaceKey)?.promise === registration) {
        this.folderRegistrations.delete(config.workspaceKey);
      }
      throw error;
    });
    this.folderRegistrations.set(config.workspaceKey, { entry, generation, operationGeneration, promise: registration });
    return registration;
  }

  private async releaseHostConnection(
    hostId: string,
    reason: 'explicit' | 'promotion',
  ): Promise<{ workspaceIds: string[] }> {
    const representative = this.findRemoteHostRepresentative(hostId)
      ?? this.findStoredSshSpace(hostId);
    const workspaceIds = this.readHostWorkspaces(hostId).map((workspace) => workspace.id);
    const entry = this.getHostConnectionEntry(hostId);
    entry.desired = false;
    entry.operationGeneration += 1;
    for (const [key, registration] of this.folderRegistrations) {
      if (registration.entry === entry) this.folderRegistrations.delete(key);
    }
    this.clearQuietRetry(entry);
    this.clearRuntimeTransportAuth(entry);
    this.writeConnectionLog(entry, 'info', 'connection.disconnected', {
      reason,
    });
    this.forgetRemoteRuntime(entry);
    // Promotion keeps the authenticated transport; an auth-scope reset closes it separately.
    if (reason === 'explicit' && representative) {
      sshSessions.close({ ...representative, sshPort: representative.port });
    }
    await this.tunnelManager.releaseEndpoint(entry.tunnelId);
    // Cleanup can outlive an account reset. Its old host event must not revoke
    // a replacement account's endpoint or overwrite that account's Space state.
    if (this.currentHostConnectionEntry(hostId) !== entry) return { workspaceIds };
    this.updateHostState(hostId, {
      status: 'idle',
      runtimeUrl: null,
      localPort: null,
      remotePort: null,
      endpointGeneration: this.nextEndpointGeneration(hostId, entry),
      attempts: 0,
      error: null,
      failure: null,
      connectedAt: null,
      unreachableNotified: false,
    }, representative, entry);
    for (const workspaceId of workspaceIds) {
      this.emit('workspace-disconnected', { workspaceId });
    }
    return { workspaceIds };
  }

  async disconnectHost(hostId: string): Promise<{ workspaceIds: string[] }> {
    return this.releaseHostConnection(hostId, 'explicit');
  }

  async disconnectWorkspace(id: string): Promise<void> {
    const workspace = this.findRemoteWorkspaceById(id);
    if (!workspace) return;
    await this.disconnectHost(buildRemoteHostId(workspace));
  }

  /** User-confirmed recovery of one failed machine. Never broad-kill by name or folder. */
  async forceStopHostRuntime(hostId: string, confirmation: ForceRestartSpaceRequest): Promise<void> {
    const entry = this.currentHostConnectionEntry(hostId);
    const config = this.findStoredSshSpace(hostId) ?? this.findRemoteHostRepresentative(hostId);
    const ownsSpace = () => this.store.get('spaces').some(space => space.id === confirmation.spaceId
      && space.kind === 'ssh' && buildRemoteHostId(space) === hostId);
    if (!entry || !config || this.store.get('authenticatedUserId') !== confirmation.accountId
      || entry.authScope !== confirmation.accountId || entry.endpointGeneration !== confirmation.generation
      || this.store.get('lastActiveSpaceId') !== confirmation.spaceId || !ownsSpace()
      || entry.status !== 'runtime_failed' || entry.failure?.code !== 'runtime_stop_failed' || !entry.forceStopTarget
      || !confirmation.forceStopId || confirmation.forceStopId !== entry.failure.forceStopId) {
      throw new Error('Force stop is no longer available: the account, connection or verified Runtime changed.');
    }
    const target = entry.forceStopTarget;
    this.clearQuietRetry(entry);
    entry.operationGeneration += 1;
    entry.desired = true;
    const operation = entry.operationGeneration;
    const isCurrent = () => this.isCurrentConnectionOperation(entry, operation)
      && this.store.get('authenticatedUserId') === confirmation.accountId
      && ownsSpace();
    this.updateHostState(hostId, { status: 'connecting', error: null, failure: null }, config, entry);
    await this.hostOperationSerializer.run(hostId, async () => {
      try {
        if (!isCurrent() || this.store.get('lastActiveSpaceId') !== confirmation.spaceId) throw new Error('Force stop confirmation was superseded; no Runtime was stopped.');
        this.writeConnectionLog(entry, 'warn', 'runtime.force_stop_requested');
        this.emit('bootstrap-progress', { hostId, phase: 'starting', message: 'Force-stopping the previous remote runtime…' });
        const result = await stopRemoteRuntime({
          host: config.host, user: config.user, sshPort: config.port, identityFile: config.identityFile,
          configAlias: config.configAlias, userId: confirmation.accountId, forceStopTarget: target,
        });
        if (!isCurrent()) throw new Error('Force stop completion was superseded.');
        if (!result.ok) {
          entry.forceStopTarget = result.runtimeFailure?.forceStopTarget ?? null;
          throw new RemoteHostConnectionError(toRemoteHostFailure(result.phase, result.runtimeFailure), result.error);
        }
        this.writeConnectionLog(entry, 'info', 'runtime.force_stop_completed');
        entry.forceStopTarget = null;
        // Keep the authenticated SSH command channel; only retire this Runtime endpoint.
        await this.releaseHostConnection(hostId, 'promotion');
      } catch (error) {
        if (isCurrent()) {
          const failure = remoteHostFailureFromError(error) ?? toRemoteHostFailure('start', {
            code: 'runtime_stop_failed', message: 'Force stop failed.', retryable: false,
          });
          this.writeConnectionLog(entry, 'error', 'runtime.force_stop_failed', {
            diagnosticMessage: error instanceof RemoteHostConnectionError ? error.diagnosticMessage : String(error),
          });
          this.updateHostState(hostId, { status: 'runtime_failed', error: failure.message, failure }, config, entry);
        }
        throw markIssueReported(error);
      }
    });
  }

  // ── Phase 4.8: Promote remote runtime on auth scope change ──────────────────

  /**
   * Re-bootstrap a remote host with a fresh `--user-id`. Used when the
   * desktop user logs in or out and the remote daemon needs to be restarted
   * with new data-dir scoping. Tears down the existing tunnel, asks the
   * remote daemon to shut down (best effort), waits a beat, then re-runs
   * the bootstrap-and-connect path against the same workspace config.
   *
   * Returns the new runtimeUrl on success. Caller is responsible for
   * updating any cached runtime URL on the workspace.
   */
  async promoteRemoteRuntime(workspaceId: string): Promise<string> {
    const workspace = this.findRemoteWorkspaceById(workspaceId);
    if (!workspace) {
      throw new Error(`Remote workspace not found: ${workspaceId}`);
    }
    // Best-effort graceful shutdown of the remote daemon. We don't care if
    // it fails — the bootstrap below will start a fresh one anyway.
    try {
      const sshOpts: SSHOpts = {
        host: workspace.host,
        user: workspace.user,
        sshPort: workspace.port,
        identityFile: workspace.identityFile,
        configAlias: workspace.configAlias,
      };
      await sshExecSafeAsync(
        sshOpts,
        buildRuntimeStopCommand(this.getBootstrapUserId()),
        10_000,
      );
    } catch {
      // Best effort.
    }
    // Tear down the shared host tunnel and reconnect all workspaces against
    // the newly scoped runtime.
    const hostId = buildRemoteHostId(workspace);
    await this.releaseHostConnection(hostId, 'promotion');
    const { runtimeUrl } = await this.connectHost(hostId);
    return runtimeUrl;
  }

  // ── Phase 4.9: Kill remote runtime command ─────────────────────────────────

  /**
   * Force-stop the remote runtime daemon for a workspace and tear down the
   * local tunnel. Used as the "nuclear reset" escape hatch — VS Code
   * Remote-SSH ships an equivalent `Kill VS Code Server on Host` command.
   *
   * Wraps the existing runtime `stop` subcommand (no new runtime hook
   * required). The next connect attempt will re-bootstrap the daemon
   * fresh.
   */
  async killRemoteRuntime(workspaceId: string): Promise<void> {
    const workspace = this.findRemoteWorkspaceById(workspaceId);
    if (!workspace) {
      throw new Error(`Remote workspace not found: ${workspaceId}`);
    }
    const sshOpts: SSHOpts = {
      host: workspace.host,
      user: workspace.user,
      sshPort: workspace.port,
      identityFile: workspace.identityFile,
      configAlias: workspace.configAlias,
    };
    await sshExecSafeAsync(
      sshOpts,
      buildRuntimeStopCommand(this.getBootstrapUserId() ?? undefined),
      10_000,
    );
    await this.disconnectHost(buildRemoteHostId(workspace));
  }

  /** Helper to look up a stored remote workspace by ID. */
  private findRemoteWorkspaceById(id: string): StoredRemoteWorkspace | null {
    const resolvedId = this.resolveWorkspaceAlias(id);
    const workspaces = this.store.get('workspaces');
    const found = workspaces.find(
      (workspace): workspace is StoredRemoteWorkspace =>
        isRemoteWorkspace(workspace) && workspace.id === resolvedId,
    );
    return found ?? null;
  }

  // ── Picker Sessions ───────────────────────────────────────────────────────

  getPickerSessionSSHOpts(sessionId: string): SSHOpts | null {
    const session = this.pickerSessions.get(sessionId);
    if (!session) return null;
    return {
      host: session.host,
      user: session.user,
      sshPort: session.port,
      identityFile: session.identityFile,
      configAlias: session.configAlias,
    };
  }

  async connectPickerSession(opts: {
    host: string;
    user: string;
    port: number;
    identityFile?: string;
    configAlias?: string;
  }): Promise<PickerSessionConnectResult> {
    const sessionId = crypto.randomUUID();
    const identity = normalizeSshConnectionIdentity({
      host: opts.host,
      user: opts.user,
      sshPort: opts.port,
      identityFile: opts.identityFile,
      configAlias: opts.configAlias,
    });
    const sshOpts: SSHOpts = {
      host: identity.host, user: identity.user, sshPort: identity.sshPort,
      identityFile: identity.identityFile, configAlias: identity.configAlias,
    };
    // The picker and eventual Runtime bootstrap use the same authenticated session.
    const check = await connectWithRetry(sshOpts);
    if (!check.ok) throw new Error(`SSH connection failed: ${sshFailureSummary(check, SSH_CHECK_TIMEOUT_MS)}`);

    this.pickerSessions.set(sessionId, {
      id: sessionId,
      host: identity.host,
      user: identity.user,
      port: identity.sshPort,
      identityFile: identity.identityFile,
      configAlias: identity.configAlias,
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + PICKER_SESSION_TTL_MS,
    });

    return { sessionId };
  }

  async savePickerSession(opts: {
    sessionId: string;
    label: string;
    remoteRoot: string;
  }): Promise<StoredRemoteWorkspace> {
    const session = this.pickerSessions.get(opts.sessionId);
    if (!session) {
      throw new Error(`SSH picker session ${opts.sessionId} not found`);
    }

    const remoteRoot = normalizeRemoteWorkspaceRoot(opts.remoteRoot);
    const workspaceKey = buildRemoteWorkspaceKey({
      host: session.host,
      user: session.user,
      port: session.port,
      remoteRoot,
      identityFile: session.identityFile,
      configAlias: session.configAlias,
    });

    const now = new Date().toISOString();
    const prior = this.readRemoteWorkspaces().find(
      (workspace) => workspace.workspaceKey === workspaceKey,
    );
    const pending: StoredRemoteWorkspace = {
      id: prior?.id ?? this.createLocalRemoteWorkspaceId(),
      kind: 'ssh',
      label: opts.label.trim() || prior?.label || session.host,
      host: session.host,
      user: session.user,
      port: session.port,
      remoteRoot,
      workspaceRoot: remoteRoot,
      workspaceKey,
      identityFile: session.identityFile,
      configAlias: session.configAlias,
      ...(prior?.appearance ? { appearance: prior.appearance } : {}),
      createdAt: prior?.createdAt ?? session.createdAt,
      updatedAt: now,
    };
    // Stage only this folder. The machine connects independently; folder
    // registration and any rollback remain scoped to this workspace key.
    this.writeRemoteWorkspace(pending);
    const hostId = buildRemoteHostId(pending);
    try {
      await this.requestHostConnection(pending);
      const activated = (await this.activateConnectedWorkspace(pending.id))?.config;
      if (!activated || !isRuntimeWorkspaceId(activated.id)) {
        throw new Error('The project could not be registered on the connected Space.');
      }
      this.pickerSessions.delete(session.id);
      return navigationRecord(activated);
    } catch (error) {
      const restoredWorkspaces = this.rollbackRemoteWorkspaceSave(pending, prior);
      const restoredIds = new Set(restoredWorkspaces.map((workspace) => workspace.id));
      for (const [oldId, newId] of this.workspaceIdAliases) {
        const restored = restoredWorkspaces.find((workspace) => workspace.id === oldId);
        if (
          oldId === pending.id
          || !restoredIds.has(newId)
          || (restored && isRemoteWorkspace(restored) && buildRemoteHostId(restored) === hostId)
        ) {
          this.workspaceIdAliases.delete(oldId);
        }
      }
      // Even a failed first folder leaves its machine available with zero projects.
      this.updateHostState(hostId, {}, this.findStoredSshSpace(hostId) ?? pending);
      throw error;
    }
  }

  disposePickerSession(sessionId: string): void {
    if (!this.pickerSessions.has(sessionId)) {
      return;
    }
    this.pickerSessions.delete(sessionId);
  }
}

// ── Factory ──────────────────────────────────────────────────────────────────

export function createSSHService(
  store: Store<DesktopStoreSchema>,
  tunnelManager: SSHTunnelManager,
  workspaceManager: WorkspaceManager,
): SSHService {
  return new SSHService(store, tunnelManager, workspaceManager);
}
