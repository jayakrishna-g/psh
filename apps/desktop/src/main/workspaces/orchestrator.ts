import { customLlmProvidersEnabled } from '../config/llm-providers';
/**
 * Orchestrator — thin system coordinator for the Electron desktop.
 *
 * Responsibilities:
 * - Runtime process lifecycle (start, stop, restart)
 * - Workspace activation (local + SSH)
 * - Auth flow (login/logout with shell.openExternal)
 * - Broadcasting workspace/runtime/user state to the renderer
 *
 * Chat and streaming are handled directly by the renderer using
 * runtime-bindings' ChatStreamManager + HTTP API (no IPC on the streaming hot path).
 */

import { app, BrowserWindow, shell, session as electronSession } from 'electron';
import { Mutex } from 'async-mutex';
import Store from 'electron-store';
import log from 'electron-log/main.js';
import { randomUUID } from 'node:crypto';
import { buildChatDeepLink, parseChatDeepLink, parseChatRoute, type ChatNavigationReference,
  type OpenChatDeepLinkRequest, type OpenChatDeepLinkResult } from '../../shared/chat-route.js';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  AuthManager,
  finalizeAuthScope,
  fetchModels,
  fetchStoreLlms,
  fetchStoreMcpServers,
  fetchWhoami,
  disposeWorkspace,
  isVersionIncompatibleError,
  resolveComposerPreferences,
  runtimeAuthHeaders,
  runtimeJson,
  isRuntimeError,
  createEmptyClientViewState,
  type AppLifecycleState,
  type ClientViewState,
  type UiToHostMessage,
  type HostToUiMessage,
  type AuthUser,
  type ComposerPreferences,
  RuntimeProbe,
  RuntimeSupervisor,
  RuntimeInstallError,
  type RuntimeEnsureEvent,
  type RuntimeSupervisorIssue,
  type RuntimeSupervisorIssueAction,
  type RuntimeSupervisorState,
  type RuntimeSupervisorStatus,
  type WorkspaceDisposeResult,
} from 'zod-runtime-bindings/node';

import { WorkspaceManager } from "./workspace-manager";
import type { ManagedWorkspaceBinding } from "./workspace-manager";
import type { RuntimeLogEntry } from '../lib/log-buffer.js';
import { isRemoteWorkspace } from "../config/store.js";
import type { DesktopStoreSchema } from "../config/store.js";
import { recordActiveWorkspaceSpace } from '../spaces/space-store.js';
import type { SpaceSummary, SpacesSnapshot } from '../../shared/space-types.js';
import { IPC } from '../../shared/channels.js';
import { ExperimentalFeaturesService } from '../experimental-features/service.js';
import type { IssueStore } from '../issues/issue-store.js';
import { runtimeIssue } from '../issues/issue-normalizer.js';
import { writeOnboardingLog } from '../services/onboarding/log.js';
import { runtimeDataDir } from '../runtime/runtime-paths.js';
import type { AppIssueAction, AppIssueInput, AppIssuePresentation } from '../../shared/app-issues.js';
import {
  connectivityState,
  type ConnectivityMessageKey,
  type DesktopConnectivityStatus,
} from '../../shared/connectivity.js';
import type {
  DeleteLocalWorkspaceResult,
  DesktopRemovedWorkspaceSummary,
  DesktopWorkspaceSummary,
  ExplorationWorkspaceCategory,
} from '../../shared/workspace-types.js';
import type { WorkspaceEditPatch } from '../../shared/workspace-appearance.js';
import { ptyManager } from '../pty/pty-manager.js';
import type { ConnectedRemoteWorkspace } from '../ssh/service.js';
import {
  DEFAULT_EXPERIMENTAL_FEATURES,
  type ExperimentalFeatureId,
  type ExperimentalFeaturesSnapshot,
} from '../../shared/experimental-features.js';
import {
  authCallbackFailureMessage,
  isAuthConnectivityFailureReason,
} from '../../shared/auth-failure.js';
import { desktopHttp } from '../net/desktop-fetch.js';
import type { WorkspaceIdMove } from './moved-workspaces.js';
import { createRuntimeSetupLogLine } from './runtime-setup-log.js';
import type {
  RuntimeHostControlAction,
  RuntimeHostStatus,
  TrayUserIdentity,
} from '../../shared/runtime-host-types.js';
import { reconcileManagerNavigation, type ManagerWorkspaceChange } from './manager-navigation.js';
import { isWorkspaceArchivedError } from './archived-workspace.js';

/* ─── Types ─── */

export type AppLifecyclePhase = 'uninitialized' | 'runtime_installing' | 'runtime_starting' | 'runtime_ready' | 'authenticated' | 'runtime_error';

export type AuthFlowStatus =
  | 'idle'              // No login flow in progress
  | 'starting_runtime'  // Runtime bootstrap needed before login
  | 'opening_browser'   // Fetching auth URL / opening OAuth page
  | 'waiting'           // Waiting for OAuth callback
  | 'timeout'           // OAuth timed out
  | 'error';            // Login flow failed

export type AuthFlowState = {
  status: AuthFlowStatus;
  message: string | null;
};

export type RuntimeSetupProgress = {
  delayed?: boolean;
  startupPhase?: string;
  phase: 'idle' | 'staging' | 'warming' | 'spawning' | 'waiting_for_process' | 'checking_health' | 'checking_ready' | 'ready' | 'failed';
  message: string;
  updatedAt: number;
};

export type DesktopExtendedState = {
  lifecyclePhase: AppLifecyclePhase;
  experimentalFeatures: ExperimentalFeaturesSnapshot;
  customLlmProvidersSupported: boolean;
  sshAvailable: boolean;
  isFullScreen: boolean;
  runtimeSupervisorStatus: RuntimeSupervisorStatus;
  runtimeRestartAttempt: number;
  runtimeNextRetryAt: number | null;
  runtimeLastIssue: string | null;
  gatewayReachable: boolean;
  connectivity: DesktopConnectivityStatus | null;
  /** Set when the runtime rejects us with client_version_incompatible (409). */
  updateRequired: string | null;
  /** Host-owned auth flow state — source of truth for login progress/errors. */
  authFlow: AuthFlowState;
  webClientUrl: string | null;
  /** In-flight packaged runtime setup progress surfaced during onboarding. */
  runtimeSetupProgress: RuntimeSetupProgress;
};

export type IpcLogEntry = {
  ts: number;
  dir: 'in' | 'out';
  type: string;
};

export type DebugInfo = {
  runtime: {
    phase: AppLifecyclePhase;
    runtimeUrl: string | null;
    runtimeStatus: string;
    runtimeError: string | null;
    runtimeErrorCode: string | null;
  };
  workspaceSessions: Array<{
    workspaceId: string;
    kind: 'local' | 'ssh';
    runtimeUrl: string | null;
    connected: boolean;
    label: string;
    workspacePath: string;
  }>;
  chatStates: Array<{
    key: string;
    chatId: string;
    workspaceId: string;
    messageCount: number;
    lineCount: number;
    isStreaming: boolean;
    streamId: string | null;
    lastSeq: number;
    idleMs: number;
  }>;
  stream: {
    activeStreamKeys: string[];
    socketConnections: Array<{ runtimeUrl: string; connected: boolean }>;
  };
  user: { id: string; username: string } | null;
  mcpServers: unknown[];
  ipcLog: IpcLogEntry[];
  runtimeLog: RuntimeLogEntry[];
};

export type RuntimeDatabaseRebuildResult = {
  preserved_database_path: string | null;
  recovered_workspace_count: number;
  recovered_chat_count: number;
  recovered_segment_count: number;
  skipped_chat_count: number;
  chat_recovery_deferred: boolean;
};

type EnsureAppRuntimeOptions = {
  freshInstall?: boolean;
};

const AUTO_PREFERENCES: ComposerPreferences = {
  mode: null,
  llm_id: null,
  extra_tool_server_ids: [],
};

const RUNTIME_SUPERVISOR_ACTION_LABELS: Record<RuntimeSupervisorIssueAction, string> = {
  'runtime.restart': 'Restart runtime',
  'runtime.repair': 'Repair runtime',
  'runtime.rebuildDatabase': 'Start fresh from chat files',
  'diagnostics.copy': 'Copy diagnostics',
  'app.reset': 'Reset & restart',
};

const RUNTIME_SUPERVISOR_ISSUE_KEY_PREFIX = 'runtime-supervisor:';

const WEBCLIENT_SESSION_PARTITION = 'persist:webclient';
const WEBCLIENT_AUTH_COOKIE = 'auth_token';
const AUTH_FOCUS_IDLE_THRESHOLD_MS = 5 * 60_000;
const AUTH_EXPIRY_VERIFICATION_LEAD_MS = 60_000;
const AUTH_VERIFICATION_RETRY_MS = 5 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_000_000;
const UPDATE_QUIT_WAIT_MS = 30_000;
/**
 * Web-client URL for the embedded Chat-mode webview.
 *
 * Packaged builds get this baked in by `scripts/release.mjs`, which replaces
 * the `__ZOD_WEB_CLIENT_URL__` placeholder with `WEB_CLIENT_URL` (or the
 * production default). Dev builds read `WEB_CLIENT_URL` / `ZOD_WEB_CLIENT_URL`
 * from the environment (see `infra.env`); when neither is set we fall back
 * to localhost so `npm run dev` against a local web client just works.
 */
const EMBEDDED_WEB_CLIENT_URL = '__ZOD_WEB_CLIENT_URL__';
const DEV_FALLBACK_WEB_CLIENT_URL = 'http://127.0.0.1:3000';

function defaultWebClientUrl(): string {
  // The release script substitutes the placeholder verbatim. If the
  // substitution didn't run (dev / unbuilt binary), we get the literal
  // sentinel back and fall through to the dev fallback.
  if (EMBEDDED_WEB_CLIENT_URL && !EMBEDDED_WEB_CLIENT_URL.startsWith('__')) {
    return EMBEDDED_WEB_CLIENT_URL;
  }
  return DEV_FALLBACK_WEB_CLIENT_URL;
}

function normalizeWebClientUrl(raw: string | null | undefined): string | null {
  const value = (raw || defaultWebClientUrl()).trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    url.search = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

function runtimeSupervisorIssueKey(issue: RuntimeSupervisorIssue): string {
  switch (issue.title) {
    case 'Runtime crashed':
      return `${RUNTIME_SUPERVISOR_ISSUE_KEY_PREFIX}crashed`;
    case 'Runtime restart failed':
      return `${RUNTIME_SUPERVISOR_ISSUE_KEY_PREFIX}restart-failed`;
    case 'Runtime needs repair':
      return `${RUNTIME_SUPERVISOR_ISSUE_KEY_PREFIX}repair-required`;
    case 'Runtime cannot start':
      return `${RUNTIME_SUPERVISOR_ISSUE_KEY_PREFIX}cannot-start`;
    default:
      return `${RUNTIME_SUPERVISOR_ISSUE_KEY_PREFIX}${issue.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'issue'}`;
  }
}

function runtimeStartupErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.trim() ? code.trim() : null;
}

function parseDatabaseRebuildResult(stdout: string): RuntimeDatabaseRebuildResult {
  const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  if (!line) throw new Error('Runtime database rebuild returned no result.');
  const payload = JSON.parse(line) as Partial<RuntimeDatabaseRebuildResult> & { ok?: unknown };
  if (payload.ok !== true) throw new Error('Runtime database rebuild did not report success.');
  return {
    preserved_database_path:
      typeof payload.preserved_database_path === 'string' ? payload.preserved_database_path : null,
    recovered_workspace_count: Number(payload.recovered_workspace_count ?? 0),
    recovered_chat_count: Number(payload.recovered_chat_count ?? 0),
    recovered_segment_count: Number(payload.recovered_segment_count ?? 0),
    skipped_chat_count: Number(payload.skipped_chat_count ?? 0),
    chat_recovery_deferred: payload.chat_recovery_deferred === true,
  };
}

function runtimeSupervisorIssuePresentation(issue: RuntimeSupervisorIssue): AppIssuePresentation | undefined {
  switch (issue.title) {
    case 'Runtime cannot start':
    case 'Runtime needs repair':
      return { surface: 'global_blocker', kind: 'runtime_unrecoverable' };
    case 'Runtime crashed':
      return { surface: 'diagnostic' };
    case 'Runtime restart failed':
      return { surface: 'toast' };
    default:
      return issue.severity === 'critical'
        ? { surface: 'global_blocker', kind: 'runtime_unrecoverable' }
        : undefined;
  }
}

function connectivityIssueCopy(stage: ConnectivityMessageKey): { title: string; message: string } {
  switch (stage) {
    case 'checking':
      return {
        title: 'Checking Zod services',
        message: 'Zod is confirming that the services needed for chat are available.',
      };
    case 'network_offline':
      return {
        title: 'This device is offline',
        message: 'No active Wi-Fi or Ethernet connection was detected.',
      };
    case 'network_access_blocked':
      return {
        title: 'Zod network access is blocked',
        message: 'The operating system or security software denied Zod access to the network.',
      };
    case 'internet_unreachable':
      return {
        title: 'The Internet cannot be reached',
        message: 'The device is connected to a network, but Zod could not reach its public connectivity check.',
      };
    case 'auth_unreachable':
      return {
        title: 'Zod sign-in is not responding',
        message: 'The Zod authentication health check did not succeed.',
      };
    case 'gateway_unreachable':
      return {
        title: 'Zod services are not responding',
        message: 'The Zod gateway health check did not succeed.',
      };
    case 'reachable':
      return {
        title: 'Zod services are reachable',
        message: 'The required Zod service is available.',
      };
  }
}

function webClientOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Project a {@link ClientViewState} snapshot into the canonical
 * {@link AppLifecycleState}. This is the single point where lifecycle is
 * derived — the orchestrator calls it on every patch so the wire payload
 * always carries a fresh, internally-consistent value. Renderer code can
 * branch on `lifecycle.phase` and trust the older flat fields are mere
 * shortcuts for the same information.
 */
function deriveLifecycle(
  snapshot: ClientViewState,
  lifecyclePhase: AppLifecyclePhase,
): AppLifecycleState {
  // Hard-error path takes precedence — any code that sets ``runtimeStatus =
  // 'error'`` is signalling a non-recoverable problem the user must address.
  if (snapshot.runtimeStatus === 'error') {
    return {
      phase: 'error',
      reason: snapshot.runtimeError ?? 'Runtime is in an error state.',
      retryable: true,
      recoveryAction: 'runtime.restart',
    };
  }

  // Steady state: runtime ready and a user is signed in.
  if (snapshot.runtimeStatus === 'ready' && snapshot.runtimeUrl && snapshot.user?.id) {
    return {
      phase: 'ready',
      userId: String(snapshot.user.id),
      runtimeUrl: snapshot.runtimeUrl,
    };
  }

  // Runtime is up but no user yet → authenticating.
  if (snapshot.runtimeStatus === 'ready' && !snapshot.user) {
    return { phase: 'authenticating', substep: 'waiting' };
  }

  // Pre-runtime — distinguish onboarding (uninitialized lifecycle) from
  // actively-bootstrapping. The orchestrator's lifecyclePhase is the
  // most reliable signal; fall back to bootstrapping when in doubt.
  if (lifecyclePhase === 'uninitialized') {
    return { phase: 'onboarding' };
  }
  const substep: 'install' | 'start' | 'attach' =
    lifecyclePhase === 'runtime_installing'
      ? 'install'
      : lifecyclePhase === 'runtime_starting'
        ? 'start'
        : 'attach';
  return { phase: 'bootstrapping', substep, attempt: 0 };
}

/* ─── Orchestrator ─── */

export type WorkspaceSessionResult = {
  workspaceId: string;
  kind: 'local' | 'ssh';
  hostId: string | null;
  runtimeUrl: string | null;
  runtimeTransportToken: string | null;
  generation: number;
  workspaceIds: string[];
  connected: boolean;
};

export class Orchestrator {
  private win: BrowserWindow | null = null;
  private readonly auxiliaryWindows = new Set<BrowserWindow>();
  private readonly store: Store<DesktopStoreSchema>;
  private readonly ws: WorkspaceManager;
  private readonly auth: AuthManager;
  private readonly issueStore: IssueStore;
  private readonly experimentalFeatures: ExperimentalFeaturesService;
  private readonly runtimeSupervisor: RuntimeSupervisor;
  private activeWorkspace: ManagedWorkspaceBinding | null = null;
  private activeRemoteWorkspaceId: string | null = null;
  private resetRemoteConnections: (() => Promise<void>) | null = null;
  private sessionTokenRefreshed: (() => Promise<void>) | null = null;
  private activateRemoteFolder: ((workspaceId: string) => Promise<ConnectedRemoteWorkspace | null>) | null = null;
  private workspaceActivationSequence = 0;
  /** Activations awaiting registration; a recovery must not supersede one. */
  private workspaceActivationsInFlight = 0;
  private readonly runtimeSetupLogLine = createRuntimeSetupLogLine();
  private managerNavigationFlight: { key: string; promise: Promise<boolean>; followUp?: Promise<boolean> } | null = null;
  private managerNavigationFailures = new Set<string>();
  private chatLinkResolutionSequence = 0;
  private authenticatedSessionGeneration = 0;
  private localRuntimeUrl: string | null = null;
  private runtimeManuallyStopped = false;
  private runtimeShutdownRequested = false;
  private readonly runtimeStartOperations = new Set<Promise<unknown>>();
  private readonly runtimeHostControlMutex = new Mutex();
  private readonly runtimeHostControlPromises = new Map<
    RuntimeHostControlAction | 'repair' | 'resume',
    Promise<void>
  >();
  private readonly localRuntimeConnectionListeners = new Set<() => void>();
  private publishedLocalRuntimeConnection: ReturnType<Orchestrator['getLocalRuntimeConnection']> | null = null;

  /** Local runtime URL — source of the on-device PATs we mirror to SSH hosts. */
  getLocalRuntimeUrl(): string | null {
    return this.localRuntimeUrl;
  }

  /** Unique connected runtimes that may own user-visible chat activity. */
  getRuntimeActivityUrls(): string[] {
    return [...new Set([
      this.localRuntimeUrl,
      ...this.workspaceRuntimeUrls.values(),
    ].filter((url): url is string => Boolean(url)))];
  }

  private readonly authenticatedUserListeners = new Set<() => void>();

  getAuthenticatedUserId(): string | null {
    return this.state.user?.id ?? null;
  }

  onAuthenticatedUserChanged(listener: () => void): () => void {
    this.authenticatedUserListeners.add(listener);
    return () => this.authenticatedUserListeners.delete(listener);
  }

  /** Authenticated identity suitable for display in trusted desktop chrome. */
  getTrayUserIdentity(): TrayUserIdentity | null {
    const user = this.state.user;
    if (!user) return null;
    return {
      name: user.name ?? null,
      username: user.username ?? null,
      email: user.email ?? null,
    };
  }

  async getRuntimeHostStatus(): Promise<RuntimeHostStatus> {
    const supervisor = this.runtimeSupervisor.state();
    let pid: number | null = null;
    let port: number | null = null;
    let version: string | null = null;
    try {
      const status = await this.ws.getRuntimeCli().status();
      pid = status.pid;
      port = status.port;
      version = status.version;
    } catch {
      // Tray/status reporting is best-effort and must not perturb supervision.
    }

    const lifecycle: RuntimeHostStatus['lifecycle'] = this.runtimeManuallyStopped
      ? 'stopped'
      : supervisor.status === 'restarting'
        ? 'restarting'
        : this.localRuntimeUrl && this.state.runtimeStatus === 'ready'
          ? 'running'
          : this.state.runtimeStatus === 'error'
              || supervisor.status === 'unhealthy'
              || supervisor.status === 'repair_required'
            ? 'error'
            : 'starting';

    return {
      lifecycle,
      runtimeUrl: this.localRuntimeUrl,
      pid,
      port,
      version,
      restartAttempt: supervisor.restartAttempt,
      manuallyStopped: this.runtimeManuallyStopped,
    };
  }

  /** Live Space capability; the retained recovery URL alone is not usable. */
  getLocalRuntimeConnection(): Pick<SpaceSummary, 'connected' | 'runtimeUrl' | 'status' | 'generation' | 'error'> {
    const connected = this.isRuntimeTrulyReady();
    return {
      connected,
      runtimeUrl: connected ? this.localRuntimeUrl : null,
      status: this.state.runtimeStatus === 'error' ? 'runtime_failed'
        : this.state.runtimeStatus === 'starting' || this.state.runtimeStatus === 'updating' ? 'connecting'
          : connected ? 'connected' : 'idle',
      generation: this.localRuntimeGeneration,
      error: this.state.runtimeError,
    };
  }

  onLocalRuntimeChanged(listener: () => void): () => void {
    this.localRuntimeConnectionListeners.add(listener);
    return () => { this.localRuntimeConnectionListeners.delete(listener); };
  }

  private publishLocalRuntimeConnection(): void {
    const current = this.getLocalRuntimeConnection();
    const previous = this.publishedLocalRuntimeConnection;
    if (previous && previous.runtimeUrl === current.runtimeUrl && previous.generation === current.generation
      && previous.status === current.status && previous.error === current.error) return;
    this.publishedLocalRuntimeConnection = current;
    this.localRuntimeConnectionListeners.forEach(listener => listener());
  }


  // Workspace-scoped routing. ClientViewState.runtimeUrl remains the local
  // app runtime even while an SSH workspace is active.
  private readonly workspaceRuntimeUrls = new Map<string, string | null>();
  private readonly movedWorkspaceFollows = new Map<string, Promise<string | null>>();
  private localWorkspaceReconcile: Promise<void> | null = null;
  private localWorkspaceReconcileOwner: string | null = null;
  private localWorkspaceReconcileAgain = false;
  private readonly workspaceRuntimeTransportTokens = new Map<string, string>();
  private readonly workspaceRuntimeHostIds = new Map<string, string>();
  private readonly workspaceRuntimeGenerations = new Map<string, number>();
  private readonly remoteHostWorkspaceIds = new Map<string, string[]>();
  private readonly remoteHostGenerations = new Map<string, number>();

  private state: ClientViewState = createEmptyClientViewState();
  private webviewReady = false;
  private localInitialization:
    | { workspaceId: string; promise: Promise<{ workspaceId: string }> }
    | null = null;
  private appRuntimeInitialization:
    | Promise<{ authenticated: boolean; runtimeUrl: string | null }>
    | null = null;
  private appRuntimeAssetWarmup: Promise<void> | null = null;
  private appRuntimeAssetWarmupFailed = false;
  private onboardingRuntimeInitialization:
    | Promise<{ authenticated: boolean; runtimeUrl: string | null }>
    | null = null;
  private databaseRebuildPromise: Promise<RuntimeDatabaseRebuildResult> | null = null;
  private lastRuntimeStartupErrorCode: string | null = null;
  private embeddedVersionMismatchRepairInFlight: Promise<boolean> | null = null;
  private embeddedVersionMismatchRepairActive = false;
  private localRuntimeGeneration = 0;
  private authenticatedUserGeneration = 0;
  private loginFlowPromise: Promise<void> | null = null;
  /**
   * AbortController for the in-flight login polling loop. Logout aborts this
   * before it acquires the mutex, so a logout request never deadlocks behind
   * a 5-minute OAuth wait. Same controller signals the `Cancel sign-in`
   * action from the LoginPage. A fresh controller is created at every
   * `runLoginFlow` start.
   */
  private loginAbort: AbortController | null = null;
  /**
   * Serialises auth-state mutations (login finalize, logout, scope promote).
   * Without this, a concurrent finalize-scope + logout (or two logouts from
   * a double-clicked button) could interleave and leave the runtime + Electron
   * cookie + electron-store in inconsistent states.
   */
  private readonly authMutex = new Mutex();
  private metadataRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private metadataRetryAttempts = 0;
  /**
   * A gateway-recovery metadata refresh is in flight.
   *
   * The gateway flaps: during the 2026-09-07 CorpLink incident it went
   * false → true → false five times in six minutes, because the runtime's probe
   * loop retries every 3 s while unhealthy and a single lucky probe flips the
   * state. Without this guard each flip would start another full metadata
   * round against a link that is not actually back.
   */
  private metadataRecoveryInFlight = false;
  private lifecyclePhase: AppLifecyclePhase = 'uninitialized';
  private updateInstallShutdownInProgress = false;
  private desktopState: DesktopExtendedState = {
    lifecyclePhase: 'uninitialized',
    experimentalFeatures: { ...DEFAULT_EXPERIMENTAL_FEATURES },
    customLlmProvidersSupported: customLlmProvidersEnabled(process.env),
    sshAvailable: false,
    isFullScreen: false,
    runtimeSupervisorStatus: 'idle',
    runtimeRestartAttempt: 0,
    runtimeNextRetryAt: null,
    runtimeLastIssue: null,
    gatewayReachable: true,
    connectivity: null,
    updateRequired: null,
    authFlow: { status: 'idle', message: null },
    webClientUrl: normalizeWebClientUrl(process.env.WEB_CLIENT_URL ?? process.env.ZOD_WEB_CLIENT_URL),
    runtimeSetupProgress: { phase: 'idle', message: '', updatedAt: 0 },
  };
  private gatewayIssueId: string | null = null;
  private authVerificationPromise: Promise<void> | null = null;
  private authVerificationTimer: ReturnType<typeof setTimeout> | null = null;
  private lastWindowBlurredAt: number | null = null;

  constructor(
    store: Store<DesktopStoreSchema>,
    issueStore: IssueStore,
    experimentalFeatures = new ExperimentalFeaturesService(store),
  ) {
    this.store = store;
    this.issueStore = issueStore;
    this.experimentalFeatures = experimentalFeatures;
    this.desktopState = {
      ...this.desktopState,
      experimentalFeatures: experimentalFeatures.getSnapshot(),
    };
    this.ws = new WorkspaceManager(store);
    this.wireWorkspaceMovePublication();
    this.auth = new AuthManager((level, msg) => this.log(level, msg));
    this.runtimeSupervisor = new RuntimeSupervisor({
      probe: new RuntimeProbe(this.ws.getRuntimeCli()),
      restartRuntime: (reason) => this.recoverRuntime(reason),
      ensureRuntime: (reason) => this.recoverRuntime(reason, false),
      emitIssue: (issue) => this.addRuntimeSupervisorIssue(issue),
      onStateChange: (state) => this.applyRuntimeSupervisorState(state),
      clientVersion: app.getVersion(),
      onVersionMismatch: (runtimeVersion, clientVersion) => {
        this.log('warn', `Version mismatch reported by Runtime CLI: runtime=${runtimeVersion}, client=${clientVersion}`);
        void this.handleVersionIncompatible(
          `Runtime version (${runtimeVersion}) doesn't match desktop version (${clientVersion}). Please update.`,
        );
      },
    });
  }

  /* ─── Window ─── */

  setWindow(win: BrowserWindow): void {
    this.win = win;
    const syncFullScreen = () => {
      if (this.win !== win || win.isDestroyed()) return;
      this.desktopState = { ...this.desktopState, isFullScreen: win.isFullScreen() };
      this.postDesktopState();
    };
    syncFullScreen();
    win.on('enter-full-screen', syncFullScreen);
    win.on('leave-full-screen', syncFullScreen);
    win.on('blur', () => {
      if (this.win === win) this.lastWindowBlurredAt = Date.now();
    });
    win.on('focus', () => {
      if (this.win !== win) return;
      const blurredAt = this.lastWindowBlurredAt;
      this.lastWindowBlurredAt = null;
      if (blurredAt !== null && Date.now() - blurredAt >= AUTH_FOCUS_IDLE_THRESHOLD_MS) {
        this.requestAuthVerification('window focus after idle');
      }
    });
    win.webContents.once('did-finish-load', () => {
      if (this.webviewReady) this.postMessage({ type: 'initState', state: this.state });
      syncFullScreen();
    });
  }

  /** Attach a secondary renderer to host state without giving it navigation ownership. */
  addAuxiliaryWindow(win: BrowserWindow): () => void {
    this.auxiliaryWindows.add(win);
    const remove = () => { this.auxiliaryWindows.delete(win); };
    win.once('closed', remove);
    win.webContents.once('did-finish-load', () => {
      if (win.isDestroyed() || win.webContents.isDestroyed()) return;
      this.postMessageToWindow(win, { type: 'initState', state: this.state });
      win.webContents.send('desktop-state', this.desktopState);
    });
    return remove;
  }

  setRemoteConnectionResetter(resetter: () => Promise<void>): void {
    this.resetRemoteConnections = resetter;
  }

  /** Called after the runtime rotates its access token (see verifyAuthenticatedSession). */
  setSessionTokenRefreshedListener(listener: () => Promise<void>): void {
    this.sessionTokenRefreshed = listener;
  }

  setRemoteWorkspaceActivator(activate: NonNullable<Orchestrator['activateRemoteFolder']>): void {
    this.activateRemoteFolder = activate;
  }

  private currentSshAvailability(): boolean {
    return Boolean(this.state.user)
      && this.isRuntimeTrulyReady();
  }

  private syncSshAvailability(): void {
    const sshAvailable = this.currentSshAvailability();
    if (this.desktopState.sshAvailable === sshAvailable) return;
    this.desktopState = { ...this.desktopState, sshAvailable };
    this.postDesktopState();
  }

  isSshAvailable(): boolean {
    return this.currentSshAvailability();
  }

  getExperimentalFeatures(): ExperimentalFeaturesSnapshot {
    return this.experimentalFeatures.getSnapshot();
  }

  isExperimentalFeatureEnabled(id: ExperimentalFeatureId): boolean {
    return this.experimentalFeatures.isEnabled(id);
  }

  assertExperimentalFeatureEnabled(id: ExperimentalFeatureId): void {
    this.experimentalFeatures.assertEnabled(id);
  }

  async setExperimentalFeature(
    id: ExperimentalFeatureId,
    enabled: boolean,
  ): Promise<ExperimentalFeaturesSnapshot> {
    const previous = this.experimentalFeatures.isEnabled(id);
    const snapshot = this.experimentalFeatures.setEnabled(id, enabled);
    if (previous === enabled) return snapshot;

    this.desktopState = {
      ...this.desktopState,
      experimentalFeatures: snapshot,
      sshAvailable: this.currentSshAvailability(),
    };
    this.postDesktopState();

    return snapshot;
  }

  getWebClientUrl(): string | null {
    return this.desktopState.webClientUrl;
  }

  getWorkspaceManager(): WorkspaceManager {
    return this.ws;
  }

  listLocalWorkspaces() {
    return this.ws.listLocalWorkspaces();
  }

  /** Resolve an explicit click. Only the renderer still showing its source may navigate. */
  async resolveChatDeepLink(request: OpenChatDeepLinkRequest): Promise<OpenChatDeepLinkResult> {
    const target = typeof request?.url === 'string' && (parseChatDeepLink(request.url) ?? parseChatRoute(request.url));
    if (!target) throw new Error('Invalid chat link.');
    const userId = this.state.user?.id;
    if (!userId) throw new Error('Sign in before opening this chat.');
    const sequence = ++this.chatLinkResolutionSequence;
    const accountGeneration = this.authenticatedSessionGeneration;
    const accountIsCurrent = () => sequence === this.chatLinkResolutionSequence
      && accountGeneration === this.authenticatedSessionGeneration && this.state.user?.id === userId;
    const known = this.store.get('workspaces').find(row => row.id === target.workspaceId);
    if ((this.store.get('removedWorkspaces') ?? []).some(row => row.id === target.workspaceId)) {
      throw new Error('Restore this project from the recycle bin first.');
    }
    if (known?.kind === 'ssh') {
      if (request.sourceWorkspaceId) {
        const source = this.store.get('workspaces').find(row => row.id === request.sourceWorkspaceId);
        if (!source || source.kind !== 'ssh' || source.spaceId !== known.spaceId) {
          throw new Error('The chat reference belongs to a different source Space.');
        }
      }
      const session = await this.getWorkspaceSession(known.id);
      if (!accountIsCurrent()) throw new Error('Chat navigation was superseded.');
      // Existing Space navigation connects this known machine; never borrow a local endpoint.
      if (!session.connected || !session.runtimeUrl) return { ...target, registered: false };
      const reference = await runtimeJson<ChatNavigationReference>(session.runtimeUrl, `/api/chats/${encodeURIComponent(target.chatId)}/reference`);
      const current = await this.getWorkspaceSession(known.id);
      if (!accountIsCurrent() || current.generation !== session.generation || current.runtimeUrl !== session.runtimeUrl) {
        throw new Error('Chat connection changed.');
      }
      this.validateChatLinkReference(reference, target.workspaceId, target.chatId);
      return { ...target, registered: false };
    }
    const runtimeUrl = this.localRuntimeUrl;
    if (request.sourceWorkspaceId && this.store.get('workspaces').some(row => row.id === request.sourceWorkspaceId && row.kind === 'ssh')) {
      throw new Error('The chat reference belongs to a different source Space.');
    }
    if (!runtimeUrl || this.state.runtimeStatus !== 'ready') throw new Error('The local Runtime is not ready.');
    const runtimeIsCurrent = this.localWorkspaceScope(runtimeUrl);
    const isCurrent = () => accountIsCurrent() && runtimeIsCurrent() && this.state.runtimeStatus === 'ready';
    if (!known) {
      if (!request.sourceWorkspaceId || !request.sourceChatId) throw new Error('This chat project has no verified source conversation.');
      buildChatDeepLink(request.sourceWorkspaceId, request.sourceChatId);
      const source = this.store.get('workspaces').find(row => row.id === request.sourceWorkspaceId);
      if (source?.kind === 'ssh') throw new Error('This chat project is unavailable in its source Space.');
      const origin = await runtimeJson<ChatNavigationReference>(runtimeUrl, `/api/chats/${encodeURIComponent(request.sourceChatId)}/reference`);
      if (!isCurrent()) throw new Error('Chat navigation was superseded.');
      this.validateChatLinkReference(origin, request.sourceWorkspaceId, request.sourceChatId);
      if (!source && !origin.is_manager) throw new Error('The source project is not registered in Desktop.');
    }
    const reference = await runtimeJson<ChatNavigationReference>(runtimeUrl, `/api/chats/${encodeURIComponent(target.chatId)}/reference`);
    if (!isCurrent()) throw new Error('Chat navigation was superseded.');
    this.validateChatLinkReference(reference, target.workspaceId, target.chatId);
    if (!reference.is_manager) {
      this.ws.rememberRuntimeWorkspace(reference, isCurrent);
      this.workspaceRuntimeUrls.set(target.workspaceId, runtimeUrl);
      await this.patchState({ workspaces: this.ws.listLocalWorkspaces(), workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot() });
    }
    if (!isCurrent()) throw new Error('Chat navigation was superseded.');
    return { ...target, registered: !known && !reference.is_manager };
  }

  private validateChatLinkReference(reference: ChatNavigationReference, workspaceId: string, chatId: string): void {
    if (reference.chat_id !== chatId || reference.workspace_id !== workspaceId) throw new Error('Chat workspace identity changed.');
    if (reference.status !== 'active' || reference.workspace_archived) throw new Error('Restore this archived chat or project before opening it.');
  }

  async reconcileManagerWorkspaces(): Promise<boolean> {
    const runtimeUrl = this.localRuntimeUrl;
    if (!runtimeUrl || !this.state.user) return false;
    const key = `${runtimeUrl}:${this.localRuntimeGeneration}:${this.authenticatedUserGeneration}:${this.getAuthenticatedUserId()}`;
    const current = this.managerNavigationFlight;
    if (current?.key === key) {
      // The in-flight read may predate this caller's trigger (a Coordinator
      // turn that just archived a project). Every joiner shares one fresh read.
      current.followUp ??= current.promise.then(() => undefined, () => undefined)
        .then(() => this.reconcileManagerWorkspaces());
      return current.followUp;
    }
    const flight: { key: string; promise: Promise<boolean>; followUp?: Promise<boolean> } = {
      key, promise: this.replayManagerNavigation(runtimeUrl),
    };
    this.managerNavigationFlight = flight;
    try { return await flight.promise; }
    finally { if (this.managerNavigationFlight === flight) this.managerNavigationFlight = null; }
  }

  private async replayManagerNavigation(runtimeUrl: string): Promise<boolean> {
    const isCurrent = this.localWorkspaceScope(runtimeUrl);
    const changes = await runtimeJson<ManagerWorkspaceChange[]>(runtimeUrl, '/api/manager/navigation');
    if (!isCurrent()) return false;
    const changed = await reconcileManagerNavigation(changes, {
      list: () => this.ws.listLocalWorkspaces(),
      removed: () => this.ws.listRemovedLocalWorkspaces(),
      isCurrent,
      onError: (change, error) => {
        const key = `${change.id}:${change.updated_at}`;
        if (this.managerNavigationFailures.has(key)) return;
        this.managerNavigationFailures.add(key);
        if (this.managerNavigationFailures.size > 100) this.managerNavigationFailures.delete(this.managerNavigationFailures.values().next().value!);
        console.warn('[manager-navigation] Project change remains pending', change.id, error);
      },
      attach: async (id, root, name, navigationUpdatedAt, metadata) => {
        const shouldAttach = () => isCurrent()
          && !this.ws.getLocalWorkspaceById(id)
          && !this.ws.listRemovedLocalWorkspaces().some(workspace => workspace.id === id);
        if (!shouldAttach()) throw new Error('Workspace navigation was superseded before registration.');
        const archive = await runtimeJson<{ workspace_id: string; archived: boolean; updated_at: string | null }>(runtimeUrl,
          `/api/workspaces/${encodeURIComponent(id)}/archive-state`);
        if (!shouldAttach()) throw new Error('Workspace navigation was superseded before registration.');
        if (archive.workspace_id !== id) throw new Error('Workspace identity changed before navigation attachment.');
        if (archive.archived || (archive.updated_at !== null && Date.parse(archive.updated_at) > Date.parse(navigationUpdatedAt))) {
          throw new Error('Workspace archive state changed before navigation attachment.');
        }
        if (archive.updated_at !== null && (typeof archive.updated_at !== 'string' || !Number.isFinite(Date.parse(archive.updated_at)))) {
          throw new Error('Runtime returned an invalid workspace archive revision.');
        }
        const binding = await this.ws.activateLocalWorkspace(root, runtimeUrl, name, {
          shouldPersist: shouldAttach, expectedWorkspaceId: id, expectedArchiveUpdatedAt: archive.updated_at,
          initialMetadata: metadata,
        });
        if (!isCurrent()) throw new Error('Workspace operation became stale before persistence.');
        if (binding.workspaceId !== id) throw new Error('Manager workspace identity changed while attaching');
        this.workspaceRuntimeUrls.set(id, runtimeUrl);
      },
      restore: (id, navigationUpdatedAt) => this.restoreRemovedLocalWorkspace(id, { shouldPersist: isCurrent, navigationUpdatedAt }),
      rename: (id, name) => this.renameLocalWorkspace(id, name),
      forget: async (id, archivedAt) => {
        return await this.deleteLocalWorkspace(id, { quiesce: false, archivedAt });
      },
      archiveUnlisted: async change => {
        if (!isCurrent()) throw new Error('Workspace operation became stale before archival.');
        this.ws.archiveUnlistedLocalWorkspace({
          id: change.id, workspaceRoot: change.workspace_root, label: change.name, archivedAt: change.updated_at,
          appearance: change.appearance, worktree: change.worktree,
        });
      },
    });
    if (!isCurrent()) return false;
    if (changed) await this.patchState({
      workspaces: this.ws.listLocalWorkspaces(), workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
    });
    return changed;
  }

  async renameLocalWorkspace(workspaceId: string, label: string) {
    return this.publishLocalWorkspaceEdit(workspaceId, this.ws.renameLocalWorkspace(workspaceId, label));
  }

  async updateLocalWorkspace(workspaceId: string, patch: WorkspaceEditPatch) {
    return this.publishLocalWorkspaceEdit(workspaceId, this.ws.updateLocalWorkspace(workspaceId, patch));
  }

  private async publishLocalWorkspaceEdit(workspaceId: string, workspace: DesktopWorkspaceSummary) {
    const patch: Partial<ClientViewState> = {
      workspaces: this.ws.listLocalWorkspaces(),
    };
    if (this.state.activeWorkspaceId === workspaceId) {
      if (this.activeWorkspace) {
        this.activeWorkspace = { ...this.activeWorkspace, label: workspace.label };
      }
      patch.workspaceLabel = workspace.label;
    }
    await this.patchState(patch);
    return workspace;
  }

  async handleRemoteWorkspaceRenamed(workspaceId: string, label: string): Promise<void> {
    if (this.state.activeWorkspaceId !== workspaceId) return;
    if (this.activeWorkspace) {
      this.activeWorkspace = { ...this.activeWorkspace, label };
    }
    await this.patchState({ workspaceLabel: label });
  }

  async quiesceLocalWorkspace(
    workspaceId: string,
    options: { force?: boolean; shouldPersist?: () => boolean } = {},
  ): Promise<WorkspaceDisposeResult> {
    const runtimeUrl = this.workspaceRuntimeUrls.get(workspaceId) ?? this.localRuntimeUrl;
    const result = runtimeUrl
      ? await disposeWorkspace(runtimeUrl, workspaceId, { force: options.force })
      : { status: 'disposed', reason: null, active_agent_count: 0 } as const;
    if (options.shouldPersist && !options.shouldPersist()) {
      throw new Error('Workspace operation became stale while the Runtime was quiescing.');
    }
    if (result.status === 'requires_confirmation') return result;
    ptyManager.killWorkspace(workspaceId);
    return result;
  }

  async deleteLocalWorkspace(
    workspaceId: string,
    options: { quiesce?: boolean; force?: boolean; archivedAt?: string } = {},
  ): Promise<DeleteLocalWorkspaceResult> {
    const runtimeUrl = this.localRuntimeUrl;
    const isCurrent = this.localWorkspaceScope(runtimeUrl);
    if (runtimeUrl && options.quiesce !== false) {
      const confirmation = await this.retireLocalWorkspace(runtimeUrl, workspaceId, options.force === true, isCurrent);
      if (confirmation) return confirmation;
    }
    if (!isCurrent()) throw new Error('Workspace operation became stale before removal.');
    if (!this.ws.getLocalWorkspaceById(workspaceId)
      && this.ws.listRemovedLocalWorkspaces().some(workspace => workspace.id === workspaceId)) {
      // A navigation replay of this same archive already moved it to the recycle bin.
      return { status: 'removed' };
    }
    ptyManager.killWorkspace(workspaceId);
    this.ws.deleteLocalWorkspace(workspaceId, options.archivedAt);
    this.workspaceRuntimeUrls.delete(workspaceId);

    const patch: Partial<ClientViewState> = {
      workspaces: this.ws.listLocalWorkspaces(),
      workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
    };

    if (this.state.activeWorkspaceId === workspaceId) {
      this.activeWorkspace = null;
      this.activeRemoteWorkspaceId = null;
      this.persistActiveWorkspaceId(null);
      patch.activeWorkspaceId = null;
      patch.activeWorkspaceKind = null;
      patch.workspaceLabel = null;
      patch.workspacePath = null;
    }

    await this.patchState(patch);
    return { status: 'removed' };
  }

  /**
   * Stop this user's work in a project and record its archive before the
   * sidebar entry goes. Runtime closes admission first, so a stopped turn's
   * next queued prompt is refused instead of starting in a removed project;
   * without `force`, any running turn asks for confirmation instead. A Runtime
   * that cannot act (offline, signed out, unregistered project) has no work of
   * ours to stop; the removal stays reversible from the recycle bin.
   */
  private async retireLocalWorkspace(
    runtimeUrl: string,
    workspaceId: string,
    force: boolean,
    isCurrent: () => boolean,
  ): Promise<DeleteLocalWorkspaceResult | null> {
    try {
      await runtimeJson(runtimeUrl, `/api/workspaces/${encodeURIComponent(workspaceId)}/archive-state`, {
        method: 'POST', body: { archived: true, stop_workers: true, force },
      });
    } catch (error) {
      if (isRuntimeError(error) && error.code === 'workspace_active_agents') {
        const count = (error.details as { active_agent_count?: unknown } | undefined)?.active_agent_count;
        return { status: 'requires_confirmation', reason: 'active_agents', activeAgentCount: typeof count === 'number' ? count : 1 };
      }
      if (!this.runtimeCannotAct(error)) throw error;
      // No lifecycle service or registration: still close live resources.
      const disposed = await this.quiesceLocalWorkspace(workspaceId, { force, shouldPersist: isCurrent })
        .catch((disposeError: unknown) => {
          if (this.runtimeCannotAct(disposeError)) return null;
          throw disposeError;
        });
      if (disposed?.status === 'requires_confirmation') {
        return { status: 'requires_confirmation', reason: disposed.reason, activeAgentCount: disposed.active_agent_count };
      }
    }
    if (!isCurrent()) throw new Error('Workspace operation became stale while the Runtime was archiving.');
    return null;
  }

  listRemovedLocalWorkspaces(): DesktopRemovedWorkspaceSummary[] {
    return this.ws.listRemovedLocalWorkspaces();
  }

  /** Brings a deleted project back from the recycle bin, chats and all. */
  async restoreRemovedLocalWorkspace(
    workspaceId: string,
    options: { shouldPersist?: () => boolean; navigationUpdatedAt?: string } = {},
  ): Promise<DesktopWorkspaceSummary> {
    const runtimeUrl = this.requireLocalRuntimeUrl();
    const scopeCurrent = this.localWorkspaceScope(runtimeUrl);
    const isCurrent = () => scopeCurrent() && (!options.shouldPersist || options.shouldPersist());
    const binding = await this.ws.restoreRemovedLocalWorkspace(workspaceId, runtimeUrl, { ...options, shouldPersist: isCurrent });
    if (!isCurrent()) throw new Error('Workspace operation became stale before restoration.');
    if (binding.workspaceId !== workspaceId) this.workspaceRuntimeUrls.delete(workspaceId);
    this.workspaceRuntimeUrls.set(binding.workspaceId, runtimeUrl);
    const workspaces = this.ws.listLocalWorkspaces();
    await this.patchState({
      workspaces,
      workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
    });
    const restored = workspaces.find((workspace) => workspace.id === binding.workspaceId);
    if (!restored) throw new Error(`Workspace ${workspaceId} was not restored.`);
    return restored;
  }

  /** Deletes a project in the recycle bin for good, with its chats. */
  async purgeRemovedLocalWorkspace(workspaceId: string): Promise<void> {
    await this.ws.purgeRemovedLocalWorkspace(workspaceId, this.requireLocalRuntimeUrl());
  }

  /**
   * Follows a project the runtime folded into another workspace (issue #335):
   * the record takes the surviving id, so the project lists its chats again.
   * Returns the new id, or null when nothing moved.
   */
  followMovedWorkspace(workspaceId: string): Promise<string | null> {
    const pending = this.movedWorkspaceFollows.get(workspaceId);
    if (pending) return pending;
    const follow = this.followMovedWorkspaceOnce(workspaceId)
      .finally(() => this.movedWorkspaceFollows.delete(workspaceId));
    this.movedWorkspaceFollows.set(workspaceId, follow);
    return follow;
  }

  private async followMovedWorkspaceOnce(workspaceId: string): Promise<string | null> {
    const runtimeUrl = this.workspaceRuntimeUrls.get(workspaceId) ?? this.localRuntimeUrl;
    if (!runtimeUrl) return null;
    const movedTo = await this.ws.followMovedLocalWorkspace(workspaceId, runtimeUrl);
    if (!movedTo) return null;
    await this.applyWorkspaceMoves([{ from: workspaceId, to: movedTo }], runtimeUrl);
    return movedTo;
  }

  /**
   * Re-checks every local project's id by folder once the local runtime is
   * ready for a user, so a project the runtime folded into another id lists
   * its chats again without being opened first. One run at a time; a run with
   * nothing to heal costs a single workspace listing.
   *
   * A run belongs to one runtime (URL and generation). If another becomes
   * ready meanwhile, the run stops writing -- its answers describe a runtime
   * that is gone -- and the new runtime gets a run of its own once it ends.
   */
  private scheduleLocalWorkspaceReconcile(runtimeUrl: string): void {
    const generation = this.localRuntimeGeneration;
    const owner = `${runtimeUrl}#${generation}`;
    if (this.localWorkspaceReconcile) {
      if (this.localWorkspaceReconcileOwner !== owner) this.localWorkspaceReconcileAgain = true;
      return;
    }
    const isCurrent = () => this.localRuntimeUrl === runtimeUrl && this.localRuntimeGeneration === generation;
    this.localWorkspaceReconcileOwner = owner;
    this.localWorkspaceReconcile = (async () => {
      const moves = await this.ws.reconcileLocalWorkspaceIds(runtimeUrl, (workspace, error) => {
        this.log('warn', `could not re-register project ${workspace.id}: ${error instanceof Error ? error.message : String(error)}`);
      }, isCurrent);
      if (moves.length === 0 || !isCurrent()) return;
      this.log('info', `re-registered projects under the ids their chats live under: ${moves.map(({ from, to }) => `${from} -> ${to}`).join(', ')}`);
      await this.applyWorkspaceMoves(moves, runtimeUrl);
    })()
      .catch((error) => {
        this.log('warn', `project id re-check failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        this.localWorkspaceReconcile = null;
        this.localWorkspaceReconcileOwner = null;
        if (!this.localWorkspaceReconcileAgain) return;
        this.localWorkspaceReconcileAgain = false;
        // Whatever is ready now, not the runtime that asked while this ran.
        if (this.localRuntimeUrl && this.isRuntimeTrulyReady() && this.state.user) {
          this.scheduleLocalWorkspaceReconcile(this.localRuntimeUrl);
        }
      });
  }

  /**
   * Every project id change the WorkspaceManager makes (opening a folded
   * project, a follow, the re-checks) reaches the renderers in the same
   * synchronous step as the record write, before the Space publication that
   * write queues -- so a chat pane on the old id is moved, not closed.
   */
  private wireWorkspaceMovePublication(): void {
    this.ws.onWorkspaceMoves?.((moves) => this.publishWorkspaceMoves(moves));
  }

  /** Project id changes for a renderer to replay as it starts, oldest first. */
  listWorkspaceMoves(): WorkspaceIdMove[] {
    return this.ws.listWorkspaceMoves();
  }

  /**
   * Tell every app renderer which projects now go by another id. Pins,
   * expanded rows, recent chats, snoozes and unread cursors live in renderer
   * storage under the old id and would otherwise stay behind.
   */
  publishWorkspaceMoves(moves: readonly WorkspaceIdMove[]): void {
    if (moves.length === 0 || this.updateInstallShutdownInProgress) return;
    const mainWindow = this.liveWin();
    const windows = new Set(this.liveAuxiliaryWindows());
    if (mainWindow) windows.add(mainWindow);
    for (const win of windows) win.webContents.send(IPC.workspacesMoved, moves);
  }

  /** Carry the in-memory routing and the open project over to records' new ids. */
  private async applyWorkspaceMoves(moves: WorkspaceIdMove[], runtimeUrl: string): Promise<void> {
    for (const { from, to } of moves) {
      this.workspaceRuntimeUrls.delete(from);
      this.workspaceRuntimeUrls.set(to, runtimeUrl);
    }
    // The renderers already heard of these moves: registration and record
    // renames announce them as they write (wireWorkspaceMovePublication).
    await this.patchState({
      workspaces: this.ws.listLocalWorkspaces(),
      workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
    });
    const active = moves.find(({ from }) => from === this.state.activeWorkspaceId);
    if (active && this.workspaceActivationsInFlight === 0) {
      // The open project's binding still names the old id; activating the
      // record under its new id rebuilds it the usual way. Not while the user
      // is opening a project: that activation would be superseded, and it
      // rebinds whatever it opens under the id registration returns anyway.
      await this.activateWorkspace(active.to);
    }
  }

  private requireLocalRuntimeUrl(): string {
    if (!this.localRuntimeUrl) throw new Error('The local runtime is not ready yet.');
    return this.localRuntimeUrl;
  }

  /** Offline, signed out, not registered or without a lifecycle service: nothing of ours runs there. */
  private runtimeCannotAct(error: unknown): boolean {
    if (isRuntimeError(error)) return typeof error.status === 'number' && [401, 404, 502, 503, 504].includes(error.status);
    return error instanceof Error && (['TimeoutError', 'NetworkError'].includes(error.name)
      || (error instanceof TypeError && /fetch|network|connection/i.test(error.message)));
  }

  /**
   * Register a local folder for Desktop. Unless `restoreArchived` (an explicit
   * open of this folder), a project this user archived elsewhere, for example
   * by the Space Assistant while Desktop was closed, is mirrored into the
   * recycle bin instead of being silently restored, and the error is rethrown.
   */
  private async activateLocalFolder(
    workspacePath: string,
    runtimeUrl: string,
    label?: string | null,
    options: Parameters<WorkspaceManager['activateLocalWorkspace']>[3] = {},
  ): Promise<ManagedWorkspaceBinding> {
    const scopeCurrent = this.localWorkspaceScope(runtimeUrl);
    const workspaceBefore = structuredClone(this.ws.getLocalWorkspaceByRoot(workspacePath));
    try {
      return await this.ws.activateLocalWorkspace(workspacePath, runtimeUrl, label, options);
    } catch (error) {
      const workspace = isWorkspaceArchivedError(error) && scopeCurrent()
        && (!options.shouldPersist || options.shouldPersist()) ? this.ws.getLocalWorkspaceByRoot(workspacePath) : null;
      // Activation consumes a link's one-shot revision. Every other part of
      // the record must still match before an old response can recycle it.
      if (workspace && workspaceBefore && isDeepStrictEqual(
        { ...workspace, registrationArchiveUpdatedAt: undefined },
        { ...workspaceBefore, registrationArchiveUpdatedAt: undefined },
      )) {
        await this.deleteLocalWorkspace(workspace.id, { quiesce: false }).catch((removalError: unknown) => {
          console.warn('[workspace] Could not move an archived project to the recycle bin', workspace.id, removalError);
        });
      }
      throw error;
    }
  }

  private localWorkspaceScope(runtimeUrl: string | null): () => boolean {
    const runtimeGeneration = this.localRuntimeGeneration;
    const userGeneration = this.authenticatedUserGeneration;
    const userId = this.getAuthenticatedUserId();
    return () => this.localRuntimeUrl === runtimeUrl
      && this.localRuntimeGeneration === runtimeGeneration
      && this.authenticatedUserGeneration === userGeneration
      && this.getAuthenticatedUserId() === userId;
  }

  private setRuntimeSetupProgress(progress: Omit<RuntimeSetupProgress, 'updatedAt'>): void {
    const phaseOrder: Record<RuntimeSetupProgress['phase'], number> = {
      idle: 0,
      staging: 1,
      warming: 2,
      spawning: 3,
      waiting_for_process: 4,
      checking_health: 5,
      checking_ready: 6,
      ready: 7,
      failed: 8,
    };
    const previous = this.desktopState.runtimeSetupProgress;
    if (
      progress.phase !== 'failed'
      && progress.phase !== 'ready'
      && previous.phase !== 'failed'
      && previous.phase !== 'ready'
      && phaseOrder[progress.phase] < phaseOrder[previous.phase]
    ) {
      return;
    }
    this.desktopState = {
      ...this.desktopState,
      runtimeSetupProgress: { ...progress, updatedAt: Date.now() },
    };
    this.postDesktopState();
  }

  private runtimeSetupProgressForEvent(event: Extract<RuntimeEnsureEvent, { stage: 'runtime' }>): Omit<RuntimeSetupProgress, 'updatedAt'> {
    if (event.phase === 'ready') {
      return { phase: 'ready', message: event.message || 'Runtime ready' };
    }
    if (event.phase === 'failed') {
      return { phase: 'failed', message: event.message || 'Runtime failed' };
    }
    if (
      event.phase === 'spawning'
      || event.phase === 'starting'
    ) {
      return { phase: 'spawning', message: event.message || 'Spawning runtime process' };
    }
    if (event.phase === 'waiting_for_process') {
      return { phase: 'waiting_for_process', message: event.message || 'Waiting for runtime process' };
    }
    if (
      event.phase === 'checking_health'
      || event.phase === 'waiting_for_health'
    ) {
      return { phase: 'checking_health', message: event.message || 'Checking runtime health' };
    }
    if (
      event.phase === 'checking_ready'
      || event.phase === 'waiting_for_ready'
    ) {
      return { phase: 'checking_ready', message: event.message || 'Checking runtime readiness' };
    }
    const message = event.message || '';
    const normalized = message.toLowerCase();
    if (normalized.includes('warm')) {
      return { phase: 'warming', message };
    }
    return {
      phase: 'staging',
      message: normalized.includes('bootstrap') ? 'Staging runtime' : message || 'Staging runtime',
    };
  }

  private handleLocalSetupEvent(event: RuntimeEnsureEvent, generation: number): void {
    if (!this.isCurrentLocalRuntimeOperation(generation)) return;
    if (event.stage === 'runtime') {
      const line = this.runtimeSetupLogLine(event, generation);
      if (line) this.log(event.phase === 'failed' ? 'error' : 'info', line);
      writeOnboardingLog('info', 'runtime.setup.progress', { event });
      const startup = event.detail?.startup as { phase?: unknown; delayed?: boolean } | undefined;
      this.setRuntimeSetupProgress({
        ...this.runtimeSetupProgressForEvent(event),
        delayed: startup?.delayed === true,
        startupPhase: typeof startup?.phase === 'string' ? startup.phase : undefined,
      });
    }

    if (
      event.phase === 'starting'
      || event.phase === 'spawning'
      || event.phase === 'waiting_for_process'
      || event.phase === 'checking_health'
      || event.phase === 'checking_ready'
      || event.phase === 'waiting_for_health'
      || event.phase === 'waiting_for_ready'
    ) {
      this.setLifecyclePhase('runtime_starting');
    } else if (event.phase === 'bootstrapping') {
      this.setLifecyclePhase('runtime_installing');
    } else if (event.phase === 'ready') {
      this.setLifecyclePhase('runtime_ready');
    }

    if (this.lifecyclePhase === 'runtime_installing' || this.lifecyclePhase === 'runtime_starting') {
      void this.patchState({ notice: event.message });
    }
  }

  async getSessionToken(): Promise<string | null> {
    let runtimeUrl = this.localRuntimeUrl ?? this.state.runtimeUrl;
    if (!runtimeUrl) {
      const bootstrap = await this.ensureAppRuntime();
      runtimeUrl = bootstrap.runtimeUrl;
      if (!runtimeUrl || !bootstrap.authenticated) return null;
    }

    try {
      const response = await desktopHttp(`${runtimeUrl.replace(/\/$/, '')}/api/auth/session-token`, {
        headers: {
          ...runtimeAuthHeaders(),
        },
      });
      if (response.status === 401) return null;
      if (!response.ok) {
        throw new Error(`Runtime returned ${response.status}`);
      }
      const payload = await response.json() as { session_token?: unknown };
      return typeof payload.session_token === 'string' && payload.session_token.length > 0
        ? payload.session_token
        : null;
    } catch (error) {
      this.log('warn', `Failed to fetch runtime session token: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /* ─── IPC ─── */

  /**
   * Returns the BrowserWindow only if it is still alive — i.e. the window
   * exists, is not destroyed, and its webContents is also live.
   *
   * After a window close (or crash) we may still have background work in
   * flight (runtime supervisor polling, async whoami calls) that would
   * otherwise call `webContents.send()` and trip the
   * "Object has been destroyed" TypeError.
   */
  private liveWin(): BrowserWindow | null {
    const win = this.win;
    if (!win || win.isDestroyed()) return null;
    if (win.webContents.isDestroyed()) return null;
    return win;
  }

  private liveAuxiliaryWindows(): BrowserWindow[] {
    for (const win of this.auxiliaryWindows) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) {
        this.auxiliaryWindows.delete(win);
      }
    }
    return [...this.auxiliaryWindows];
  }

  /** Space health belongs to every registered app renderer, including Pet. */
  broadcastSpaces(snapshot: SpacesSnapshot): void {
    if (this.updateInstallShutdownInProgress) return;
    const mainWindow = this.liveWin();
    const windows = new Set(this.liveAuxiliaryWindows());
    if (mainWindow) windows.add(mainWindow);
    for (const win of windows) win.webContents.send(IPC.spacesChanged, snapshot);
  }

  private postMessage(message: HostToUiMessage): void {
    if (this.updateInstallShutdownInProgress) return;
    const mainWindow = this.liveWin();
    const windows = mainWindow
      ? [mainWindow, ...this.liveAuxiliaryWindows()]
      : this.liveAuxiliaryWindows();
    const publishesConnection = message.type === 'initState' || message.type === 'statePatch';
    if (publishesConnection) {
      // All renderers receive credentials before the Space publication can
      // authorize requests, even if no main window is currently open.
      for (const win of windows) this.postRuntimeConnectionToWindow(win);
      this.publishLocalRuntimeConnection();
    }
    for (const win of windows) {
      this.postMessageToWindow(win, message, publishesConnection);
    }
  }

  private postRuntimeConnectionToWindow(win: BrowserWindow): void {
    const runtimeUrl = this.isRuntimeTrulyReady() ? this.localRuntimeUrl : null;
    win.webContents.send('host-message', {
      type: 'runtimeConnection',
      runtimeUrl,
      transportToken: runtimeUrl ? this.ws.getRuntimeCli().authToken() : null,
    } satisfies HostToUiMessage);
  }

  private postMessageToWindow(win: BrowserWindow, message: HostToUiMessage, connectionPublished = false): void {
    if (!connectionPublished && (message.type === 'initState' || message.type === 'statePatch')) {
      this.postRuntimeConnectionToWindow(win);
      this.publishLocalRuntimeConnection();
    }
    win.webContents.send('host-message', message);
  }

  /**
   * Push a renderer navigation command. Called by {@link RouteService} so
   * routing decisions stay main-process-driven instead of leaking into
   * renderer effects.
   */
  postNavigate(to: string, reason?: string): void {
    if (reason) this.log('info', `[navigate] ${to} (${reason})`);
    if (this.updateInstallShutdownInProgress) return;
    this.liveWin()?.webContents.send('host-message', { type: 'navigate', to, reason });
  }

  private async patchState(patch: Partial<ClientViewState>): Promise<void> {
    const nextPatch = { ...patch };
    // A retained internal URL is useful for recovery, but must not authorize
    // renderer or workspace requests until the local Runtime is ready again.
    if ((nextPatch.runtimeStatus ?? this.state.runtimeStatus) !== 'ready') nextPatch.runtimeUrl = null;
    const candidate = { ...this.state, ...nextPatch };
    const localRuntimeUrl = candidate.runtimeStatus === 'ready'
      && candidate.runtimeUrl === this.localRuntimeUrl
      && !this.desktopState.updateRequired
      && !candidate.runtimeError
      ? this.localRuntimeUrl
      : null;
    const workspaceRuntimeUrls = { ...(nextPatch.workspaceRuntimeUrls ?? this.state.workspaceRuntimeUrls) };
    let workspaceRuntimeUrlsChanged = false;
    const workspaces = this.store.get('workspaces');
    const workspaceIds = new Set(workspaces.map(workspace => workspace.id));
    // Registration can replace a folder's ID after a Runtime scope change.
    // Retained panes must not treat the retired ID's cached endpoint as live.
    for (const workspaceId of Object.keys(workspaceRuntimeUrls)) {
      if (workspaceIds.has(workspaceId)) continue;
      delete workspaceRuntimeUrls[workspaceId];
      workspaceRuntimeUrlsChanged = true;
    }
    for (const workspace of workspaces) {
      if (workspace.kind === 'ssh' || workspaceRuntimeUrls[workspace.id] === localRuntimeUrl) continue;
      workspaceRuntimeUrls[workspace.id] = localRuntimeUrl;
      workspaceRuntimeUrlsChanged = true;
    }
    if (workspaceRuntimeUrlsChanged) nextPatch.workspaceRuntimeUrls = workspaceRuntimeUrls;
    // Apply the requested patch first, then derive the canonical lifecycle
    // state from the resulting snapshot so the two never disagree. The
    // derived `lifecycle` field is always sent on the wire so renderer
    // consumers can branch on `lifecycle.phase` only.
    const previousUserId = this.getAuthenticatedUserId();
    const merged = { ...this.state, ...nextPatch };
    if (merged.user?.id !== this.state.user?.id) this.authenticatedSessionGeneration += 1;
    const lifecycle = deriveLifecycle(merged, this.lifecyclePhase);
    this.state = { ...merged, lifecycle };
    if (previousUserId !== this.getAuthenticatedUserId()) {
      this.authenticatedUserGeneration += 1;
      for (const listener of this.authenticatedUserListeners) {
        try {
          listener();
        } catch (error) {
          this.log('warn', `Authenticated session cleanup failed: ${String(error)}`);
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(nextPatch, 'user')) {
      this.scheduleAuthExpiryVerification(this.state.user);
    }
    this.postMessage({ type: 'statePatch', patch: { ...nextPatch, lifecycle } });
  }

  private postDesktopState(): void {
    if (this.updateInstallShutdownInProgress) return;
    this.liveWin()?.webContents.send('desktop-state', this.desktopState);
    for (const win of this.liveAuxiliaryWindows()) {
      win.webContents.send('desktop-state', this.desktopState);
    }
  }

  private setAuthFlowStatus(status: AuthFlowStatus, message?: string | null): void {
    this.desktopState = {
      ...this.desktopState,
      authFlow: { status, message: message ?? null },
    };
    this.postDesktopState();
  }

  private setLifecyclePhase(phase: AppLifecyclePhase): void {
    this.lifecyclePhase = phase;
    this.desktopState = { ...this.desktopState, lifecyclePhase: phase };
    this.postDesktopState();
  }

  private beginLocalRuntimeOperation(): number {
    this.localRuntimeGeneration += 1;
    return this.localRuntimeGeneration;
  }

  private isCurrentLocalRuntimeOperation(generation: number): boolean {
    return this.localRuntimeGeneration === generation;
  }

  private currentRuntimeInitResult(): { authenticated: boolean; runtimeUrl: string | null } {
    return {
      authenticated: Boolean(this.state.user),
      runtimeUrl: this.localRuntimeUrl,
    };
  }

  private applyRuntimeSupervisorState(state: RuntimeSupervisorState): void {
    if (this.updateInstallShutdownInProgress) return;

    // Thread gateway reachability from the runtime's own health check.
    // The runtime probes every 3s while disconnected and every 15s while
    // healthy; the supervisor reads its debounced state from /health.
    const gatewayWas = this.desktopState.gatewayReachable;
    const connectivityWas = this.desktopState.connectivity;
    const gatewayNow = state.gatewayReachable ?? gatewayWas;
    // `null` is an authoritative "not checked for this Runtime process yet",
    // not permission to retain the previous process's structured snapshot.
    const connectivityNow = state.connectivity;
    const connectivityStageWas = connectivityState(connectivityWas, gatewayWas, 'gateway');
    const connectivityStageNow = connectivityState(connectivityNow, gatewayNow, 'gateway');

    this.desktopState = {
      ...this.desktopState,
      runtimeSupervisorStatus: state.status,
      runtimeRestartAttempt: state.restartAttempt,
      runtimeNextRetryAt: state.nextRetryAt,
      gatewayReachable: gatewayNow,
      connectivity: connectivityNow,
    };
    this.postDesktopState();

    // Keep a diagnostic record in sync with the most specific observed cause.
    // The renderer owns the persistent user-facing status and retry action.
    if (gatewayNow !== gatewayWas || connectivityStageNow !== connectivityStageWas) {
      if (gatewayNow !== gatewayWas) {
        this.log('warn', `Gateway reachability changed: ${gatewayWas} → ${gatewayNow}`);
      } else {
        this.log('warn', `Gateway connectivity diagnosis changed: ${connectivityStageWas} → ${connectivityStageNow}`);
      }
      if (gatewayNow === false) {
        const copy = connectivityIssueCopy(connectivityStageNow);
        const issue = this.issueStore.add({
          id: 'gateway-unreachable',
          dedupeKey: 'gateway-unreachable',
          source: 'network',
          severity: 'warning',
          title: copy.title,
          message: copy.message,
          retryable: false,
          actions: [{ id: 'issue.dismiss', label: 'Dismiss' }],
          presentation: { surface: 'diagnostic' },
        });
        this.gatewayIssueId = issue.id;
      } else if (this.gatewayIssueId) {
        this.issueStore.dismiss(this.gatewayIssueId);
        this.gatewayIssueId = null;
      }
    }

    // The gateway just came back. Re-arm the metadata pipeline: the retry
    // budget is five attempts over about a minute, and once it is spent nothing
    // ever restarts it, so an app that was open through a network outage stays
    // in the "no LLMs, cannot chat" state indefinitely even though the
    // runtime's own monitor noticed the recovery seconds ago. Dismissing the
    // toast was the only thing that used to happen here.
    if (gatewayNow === true && gatewayWas === false) {
      this.recoverMetadataAfterGatewayReturn();
    }

    if (state.status === 'monitoring') {
      this.clearRuntimeStartupIssues();
    } else if (state.status === 'restarting') {
      void this.patchState({
        runtimeStatus: 'starting',
        runtimeError: null,
        notice: state.restartAttempt > 0
          ? `Runtime crashed. Restarting automatically (attempt ${state.restartAttempt})…`
          : 'Restarting local runtime…',
      });
    } else if (state.status === 'repair_required') {
      void this.patchState({
        runtimeStatus: 'error',
        runtimeError: 'The local runtime keeps failing to recover. Repair the runtime before continuing.',
        notice: null,
      });
    }
  }

  private clearRuntimeStartupIssues(): void {
    const isRuntimeStartupIssue = (key: string | null | undefined): boolean =>
      key === 'runtime-bootstrap:failed-to-start'
      || key?.startsWith(RUNTIME_SUPERVISOR_ISSUE_KEY_PREFIX) === true;
    const removed = this.issueStore.dismissMatching((issue) =>
      isRuntimeStartupIssue(issue.dedupeKey),
    );
    const shouldClearLastIssue = isRuntimeStartupIssue(this.desktopState.runtimeLastIssue);
    if (removed === 0 && !shouldClearLastIssue) return;
    if (!shouldClearLastIssue) return;
    this.desktopState = { ...this.desktopState, runtimeLastIssue: null };
    this.postDesktopState();
  }

  private addRuntimeSupervisorIssue(issue: RuntimeSupervisorIssue): void {
    if (this.updateInstallShutdownInProgress) return;

    if (issue.actions.includes('runtime.rebuildDatabase')) {
      this.lastRuntimeStartupErrorCode = 'migration_failed_terminal';
    }

    const input: AppIssueInput = {
      dedupeKey: runtimeSupervisorIssueKey(issue),
      source: 'runtime',
      severity: issue.severity,
      title: issue.title,
      message: issue.message,
      details: issue.details,
      requestId: issue.requestId,
      retryable: issue.retryable,
      presentation: runtimeSupervisorIssuePresentation(issue),
      actions: issue.actions.map((id): AppIssueAction => ({
        id,
        label: RUNTIME_SUPERVISOR_ACTION_LABELS[id],
      })),
    };
    const added = this.issueStore.add(input);
    this.desktopState = { ...this.desktopState, runtimeLastIssue: added.id };
    this.postDesktopState();
  }

  async handleMessage(message: UiToHostMessage): Promise<void> {
    try {
      await this._dispatchMessage(message);
    } catch (error) {
      // Catch-all: version mismatch errors can surface from any message handler
      // (login flow, workspace activation, metadata refresh, etc.). Always show
      // the UpdateRequired overlay instead of letting them bubble as generic
      // IPC errors that confuse users.
      if (isVersionIncompatibleError(error)) {
        this.log('warn', `Version incompatible (handleMessage): ${error.message}`);
        await this.handleVersionIncompatible(error.message);
        return; // swallow — overlay is now showing
      }
      throw error; // let other errors propagate to the IPC catch handler
    }
  }

  private async _dispatchMessage(message: UiToHostMessage): Promise<void> {
    if (!this.state.user && message.type !== 'ready' && message.type !== 'login' && message.type !== 'logout' && message.type !== 'restartRuntime') {
      await this.applyLoginRequiredState(this.state.runtimeUrl);
      return;
    }

    switch (message.type) {
      case 'ready':
        this.webviewReady = true;
        this.postMessage({ type: 'initState', state: this.state });
        this.postDesktopState();
        if (this.state.runtimeUrl && this.state.user) {
          void this.refreshRuntimeMetadata(this.state.runtimeUrl, 'renderer ready').catch((error) => {
            if (isVersionIncompatibleError(error)) {
              void this.handleVersionIncompatible(error.message);
              return;
            }
            this.log('warn', `renderer-ready metadata refresh failed: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        return;
      case 'login':
        return this.runLoginFlow({ force: message.force === true });
      case 'logout':
        return this.runLogoutFlow();
      case 'verifyAuth':
        return this.verifyAuthenticatedSession();
      case 'restartRuntime':
        return this.restartRuntimeAndReload();
      default:
        // All other messages (submitPrompt, chat CRUD, etc.) are handled
        // directly by the renderer via HTTP/Socket.IO — no-op here.
        break;
    }
  }

  /* ─── Runtime ─── */

  /**
   * Start the packaged PyApp extraction independently of daemon startup.
   * Retain both success and failure so every automatic startup caller observes
   * the same result; only the explicit user repair action may retry a failed
   * warm-up (and therefore another self-restore attempt).
   */
  warmAppRuntimeAssets(): Promise<void> {
    if (this.appRuntimeAssetWarmup) return this.appRuntimeAssetWarmup;

    const warmup = this.ws.warmRuntimeAssets();
    this.appRuntimeAssetWarmup = warmup;
    this.appRuntimeAssetWarmupFailed = false;
    void warmup.then(
      () => {
        if (this.appRuntimeAssetWarmup === warmup) {
          this.appRuntimeAssetWarmupFailed = false;
        }
      },
      () => {
        if (this.appRuntimeAssetWarmup === warmup) {
          this.appRuntimeAssetWarmupFailed = true;
        }
      },
    );
    return warmup;
  }

  private resetFailedAppRuntimeAssetWarmup(): void {
    if (!this.appRuntimeAssetWarmupFailed) return;
    this.appRuntimeAssetWarmup = null;
    this.appRuntimeAssetWarmupFailed = false;
  }

  async ensureAppRuntime(
    force = false,
    options: EnsureAppRuntimeOptions = {},
  ): Promise<{ authenticated: boolean; runtimeUrl: string | null }> {
    if (this.runtimeManuallyStopped || this.runtimeShutdownRequested) {
      return { authenticated: false, runtimeUrl: null };
    }
    const freshInstall = options.freshInstall === true;
    if (!force && this.localRuntimeUrl && this.state.runtimeStatus === 'ready') {
      return { authenticated: Boolean(this.state.user), runtimeUrl: this.localRuntimeUrl };
    }

    if (!force && this.appRuntimeInitialization) {
      return await this.appRuntimeInitialization;
    }

    const generation = this.beginLocalRuntimeOperation();
    this.lastRuntimeStartupErrorCode = null;
    const initialization = (async () => {
      if (freshInstall) {
        writeOnboardingLog('info', 'runtime.bootstrap.start', { force });
      }

      if (freshInstall) {
        this.runtimeSupervisor.stop();
        this.localRuntimeUrl = null;
      }

      this.setLifecyclePhase('runtime_installing');
      await this.patchState({
        runtimeStatus: 'starting',
        runtimeUrl: null,
        runtimeError: null,
        workspaces: this.ws.listLocalWorkspaces(),
        notice: null,
      });

      try {
        // Launcher preparation and the Runtime CLI own their bounded deadlines.
        // Preparation cannot spawn after its generation is cancelled, so only
        // track the CLI launch that may create a process while Stop/Quit runs.
        await this.warmAppRuntimeAssets();
        if (!this.isCurrentLocalRuntimeOperation(generation)) {
          return this.currentRuntimeInitResult();
        }
        const initResult = await this.trackRuntimeStartOperation(this.ws.ensureRuntime(
          AUTO_PREFERENCES,
          (event) => this.handleLocalSetupEvent(event, generation),
          { force: force || freshInstall },
        ));
        if (!this.isCurrentLocalRuntimeOperation(generation)) {
          return this.currentRuntimeInitResult();
        }
        if (initResult === null) {
          return this.currentRuntimeInitResult();
        }
        this.localRuntimeUrl = initResult.runtimeUrl;
        this.lastRuntimeStartupErrorCode = null;
        this.runtimeSupervisor.start(initResult.runtimeUrl);
        this.setLifecyclePhase('runtime_ready');
        if (freshInstall) {
          writeOnboardingLog('info', 'runtime.bootstrap.ready', {
            runtimeUrl: initResult.runtimeUrl,
            authenticated: Boolean(initResult.user),
            userFetchFailed: initResult.userFetchFailed === true,
          });
        }

        if (!initResult.user) {
          if (!this.isCurrentLocalRuntimeOperation(generation)) {
            return this.currentRuntimeInitResult();
          }
          if (initResult.userFetchFailed) {
            // Network error (not a 401). The gateway health check hasn't had
            // time to report yet (15-20s). Show a transient "checking network"
            // notice instead of jumping straight to the login screen.
            this.log('warn', 'whoami failed (network) — waiting for gateway health check');
            await this.patchState({
              runtimeStatus: 'ready',
              runtimeUrl: initResult.runtimeUrl,
              workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
              notice: 'Checking network connectivity…',
            });
          } else {
            await this.applyLoginRequiredState(initResult.runtimeUrl);
          }
          return { authenticated: false, runtimeUrl: initResult.runtimeUrl };
        }

        if (!this.isCurrentLocalRuntimeOperation(generation)) {
          return this.currentRuntimeInitResult();
        }
        this.setLifecyclePhase('authenticated');
        await this.patchState({
          runtimeStatus: 'ready',
          runtimeUrl: initResult.runtimeUrl,
          workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
          runtimeError: null,
          user: initResult.user,
          models: initResult.models,
          llms: initResult.llms,
          mcpServers: initResult.mcpServers,
          resolved: initResult.resolved,
          notice: null,
          workspaces: this.ws.listLocalWorkspaces(),
        });
        this.handleLlmMetadataResult(initResult.runtimeUrl, initResult.llms, 'initial runtime metadata');
        this.syncSshAvailability();
        this.scheduleLocalWorkspaceReconcile(initResult.runtimeUrl);
        return { authenticated: true, runtimeUrl: initResult.runtimeUrl };
      } catch (error) {
        if (!this.isCurrentLocalRuntimeOperation(generation)) {
          return this.currentRuntimeInitResult();
        }
        // Version incompatible — runtime is newer than the desktop app.
        // Show the UpdateRequired overlay and return a non-authenticated
        // result so callers don't try to continue the flow.
        if (isVersionIncompatibleError(error)) {
          this.log('warn', `Version incompatible during init: ${error.message}`);
          if (freshInstall) {
            writeOnboardingLog('error', 'runtime.bootstrap.failed', {
              reason: 'version_incompatible',
              error,
            });
          }
          await this.handleVersionIncompatible(error.message);
          return { authenticated: false, runtimeUrl: this.localRuntimeUrl };
        }

        const errorMsg = error instanceof Error ? error.message : String(error);
        const errorCode = runtimeStartupErrorCode(error);
        this.lastRuntimeStartupErrorCode = errorCode;
        const guidance = error instanceof RuntimeInstallError ? error.guidance : null;
        const displayError = guidance ? `${errorMsg}\n\n${guidance}` : errorMsg;
        this.log('error', `Runtime initialization failed: ${errorMsg}`);
        if (freshInstall) {
          writeOnboardingLog('error', 'runtime.bootstrap.failed', {
            message: errorMsg,
            guidance,
            error,
          });
        }
        const terminalMigrationFailure = errorCode === 'migration_failed_terminal';
        const issue = this.issueStore.add({
          ...runtimeIssue(error, terminalMigrationFailure ? 'Runtime cannot start' : 'Runtime failed to start'),
          dedupeKey: 'runtime-bootstrap:failed-to-start',
          retryable: !terminalMigrationFailure,
          ...(terminalMigrationFailure
            ? {
                actions: [
                  { id: 'runtime.repair' as const, label: 'Repair runtime' },
                  { id: 'runtime.rebuildDatabase' as const, label: 'Start fresh from chat files' },
                  { id: 'diagnostics.copy' as const, label: 'Copy diagnostics' },
                ],
                presentation: {
                  surface: 'global_blocker' as const,
                  kind: 'runtime_unrecoverable' as const,
                },
              }
            : {}),
        });
        this.desktopState = { ...this.desktopState, runtimeLastIssue: issue.id };
        this.postDesktopState();
        this.setLifecyclePhase('runtime_error');
        await this.patchState({ runtimeStatus: 'error', runtimeError: displayError, runtimeUrl: null, notice: null });
        throw error;
      }
    })();

    this.appRuntimeInitialization = initialization;
    try {
      return await initialization;
    } finally {
      if (this.appRuntimeInitialization === initialization) {
        this.appRuntimeInitialization = null;
      }
    }
  }

  async ensureFreshOnboardingRuntime(): Promise<{ authenticated: boolean; runtimeUrl: string | null }> {
    if (this.onboardingRuntimeInitialization) {
      return await this.onboardingRuntimeInitialization;
    }
    const initialization = this.ensureAppRuntime(true, { freshInstall: true });
    this.onboardingRuntimeInitialization = initialization;
    try {
      return await initialization;
    } finally {
      if (this.onboardingRuntimeInitialization === initialization) {
        this.onboardingRuntimeInitialization = null;
      }
    }
  }

  /* ─── Workspace ─── */

  private getWorkspacePath(): string | null {
    return this.activeWorkspace?.workspacePath ?? this.state.workspacePath;
  }

  private persistActiveWorkspaceId(workspaceId: string | null): void {
    if (workspaceId?.trim()) {
      this.store.set('lastActiveWorkspaceId', workspaceId);
      recordActiveWorkspaceSpace(this.store, workspaceId);
      return;
    }
    this.store.set('lastActiveWorkspaceId', null);
  }

  private getWorkspaceRuntimeUrlSnapshot(): Record<string, string | null> {
    const snapshot: Record<string, string | null> = {};
    for (const [id, url] of this.workspaceRuntimeUrls) {
      snapshot[id] = url;
    }
    for (const workspace of this.store.get('workspaces')) {
      snapshot[workspace.id] = workspace.kind === 'ssh'
        ? (snapshot[workspace.id] ?? null)
        : this.localRuntimeUrl;
    }
    return snapshot;
  }

  private clearDisconnectedRemoteWorkspace(workspaceId: string): void {
    if (!this.state.disconnectedRemoteWorkspaceIds.includes(workspaceId)) return;
    const nextIds = this.state.disconnectedRemoteWorkspaceIds.filter((id) => id !== workspaceId);
    this.state = { ...this.state, disconnectedRemoteWorkspaceIds: nextIds };
    this.postMessage({ type: 'statePatch', patch: { disconnectedRemoteWorkspaceIds: nextIds } });
  }

  private async switchWorkspace(
    workspace: ManagedWorkspaceBinding,
    workspaceRuntimeUrl: string,
    options: { persist?: boolean } = {},
  ): Promise<void> {
    this.activeWorkspace = workspace;
    this.workspaceRuntimeUrls.set(workspace.workspaceId, workspaceRuntimeUrl);
    if (workspace.kind === 'ssh') {
      this.activeRemoteWorkspaceId = workspace.remoteWorkspaceId ?? workspace.workspaceId;
    } else {
      this.activeRemoteWorkspaceId = null;
    }
    this.clearDisconnectedRemoteWorkspace(workspace.workspaceId);
    if (options.persist) this.persistActiveWorkspaceId(workspace.workspaceId);

    await this.patchState({
      activeWorkspaceId: workspace.workspaceId,
      activeWorkspaceKind: workspace.kind,
      workspaceLabel: workspace.label,
      workspacePath: workspace.workspacePath,
      workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
      workspaces: this.ws.listLocalWorkspaces(),
      runtimeStatus: 'ready',
      runtimeUrl: this.localRuntimeUrl,
      notice: null,
    });
  }

  /** Long-running imports may finish in the background, but never for a new account or daemon. */
  captureWorkspaceAttachmentScope(kind: 'local' | 'ssh', expectedUserId: string): () => boolean {
    const userId = this.state.user?.id;
    if (!userId || this.ws.getAuthenticatedUserId() !== userId) {
      throw new Error('Authentication required before importing a project.');
    }
    if (userId !== expectedUserId) throw new Error('Project import account was superseded.');
    const session = this.authenticatedSessionGeneration;
    const runtime = this.localRuntimeGeneration;
    return () => session === this.authenticatedSessionGeneration
      && this.state.user?.id === userId && this.ws.getAuthenticatedUserId() === userId
      && (kind !== 'local' || (runtime === this.localRuntimeGeneration && this.isRuntimeTrulyReady()));
  }

  /** Register/publish a cloned folder without selecting a Space or taking project focus. */
  async attachLocalWorkspace(
    workspacePath: string,
    runtimeUrl: string,
    label: string,
    shouldPersist: () => boolean,
    options: { explorationCategory?: ExplorationWorkspaceCategory | null } = {},
  ): Promise<{ workspaceId: string }> {
    const isCurrent = () => shouldPersist() && this.isRuntimeTrulyReady() && this.localRuntimeUrl === runtimeUrl;
    if (!isCurrent()) throw new Error('Project attachment was superseded.');
    // Cloning or creating a project here is an explicit choice of this folder.
    const binding = await this.activateLocalFolder(workspacePath, runtimeUrl, label, {
      ...options, shouldPersist: isCurrent, restoreArchived: true,
    });
    if (!isCurrent()) throw new Error('Project attachment was superseded.');
    this.workspaceRuntimeUrls.set(binding.workspaceId, runtimeUrl);
    await this.patchState({
      workspaces: this.ws.listLocalWorkspaces(),
      workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
    });
    return { workspaceId: binding.workspaceId };
  }

  /**
   * Opens a folder (Open Folder, a launch path). Counts as a user activation:
   * it supersedes one in flight and holds off recovery's re-activation.
   */
  async initializeForWorkspace(
    workspacePath: string,
    force = false,
    label?: string | null,
    /** `restoreArchived` only for an explicit user open of this folder. */
    options: { explorationCategory?: ExplorationWorkspaceCategory | null; restoreArchived?: boolean } = {},
  ): Promise<{ workspaceId: string }> {
    this.workspaceActivationSequence += 1;
    this.workspaceActivationsInFlight += 1;
    try {
      return await this.initializeForWorkspaceNow(workspacePath, force, label, options);
    } finally {
      this.workspaceActivationsInFlight -= 1;
    }
  }

  private async initializeForWorkspaceNow(
    workspacePath: string,
    force: boolean,
    label: string | null | undefined,
    options: { explorationCategory?: ExplorationWorkspaceCategory | null },
  ): Promise<{ workspaceId: string }> {
    this.activeRemoteWorkspaceId = null;
    const previousWorkspace = this.activeWorkspace;
    const activate = (runtimeUrl: string) => this.activateLocalFolder(workspacePath, runtimeUrl, label, options);

    if (!force && this.localInitialization) {
      await this.localInitialization.promise;
      if (this.localRuntimeUrl && this.state.user) {
        const binding = await activate(this.localRuntimeUrl);
        await this.switchWorkspace(binding, this.localRuntimeUrl, { persist: true });
        return { workspaceId: binding.workspaceId };
      }
    }

    const initialization = (async (): Promise<{ workspaceId: string }> => {
      if (this.localRuntimeUrl && !force && this.state.user) {
        const binding = await activate(this.localRuntimeUrl);
        if (
          previousWorkspace?.chatStorageKey === binding.chatStorageKey &&
          this.state.activeWorkspaceId === binding.workspaceId
        ) {
          this.postMessage({ type: 'initState', state: this.state });
          return { workspaceId: binding.workspaceId };
        }
        await this.switchWorkspace(binding, this.localRuntimeUrl, { persist: true });
        return { workspaceId: binding.workspaceId };
      }

      const appRuntime = await this.ensureAppRuntime(force);
      if (!appRuntime.authenticated || !appRuntime.runtimeUrl) {
        throw new Error('Authentication required before activating a workspace.');
      }

      const binding = await activate(appRuntime.runtimeUrl);
      await this.switchWorkspace(binding, appRuntime.runtimeUrl, { persist: true });
      return { workspaceId: binding.workspaceId };
    })();

    this.localInitialization = { workspaceId: workspacePath, promise: initialization };
    try {
      return await initialization;
    } finally {
      if (this.localInitialization?.promise === initialization) {
        this.localInitialization = null;
      }
    }
  }

  /**
   * Register a local workspace for a background surface without changing the
   * main window's active workspace or its persisted restore target.
   */
  async ensureBackgroundLocalWorkspace(
    workspacePath: string,
    label: string,
    options: { isProjectless?: boolean } = {},
  ): Promise<WorkspaceSessionResult> {
    const appRuntime = await this.ensureAppRuntime();
    if (!appRuntime.authenticated || !appRuntime.runtimeUrl) {
      throw new Error('Sign in to Zod before using Pet.');
    }
    const binding = await this.activateLocalFolder(workspacePath, appRuntime.runtimeUrl, label, options);
    this.workspaceRuntimeUrls.set(binding.workspaceId, appRuntime.runtimeUrl);
    await this.patchState({
      workspaces: this.ws.listLocalWorkspaces(),
      workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
    });
    return this.getWorkspaceSession(binding.workspaceId);
  }

  async getWorkspaceSession(workspaceId: string): Promise<WorkspaceSessionResult> {
    const localWorkspace = this.ws.getLocalWorkspaceById(workspaceId);
    const remoteWorkspace = this.ws.getRemoteWorkspaceById(workspaceId);
    if (!localWorkspace && !remoteWorkspace) {
      throw new Error(`Workspace ${workspaceId} is not available. Reopen it from the workspace list.`);
    }
    if (!this.state.user) {
      return {
        workspaceId,
        kind: localWorkspace ? 'local' : 'ssh',
        hostId: null,
        runtimeUrl: null,
        runtimeTransportToken: null,
        generation: 0,
        workspaceIds: [workspaceId],
        connected: false,
      };
    }

    if (localWorkspace) {
      const runtimeUrl = this.isRuntimeTrulyReady() ? this.localRuntimeUrl : null;
      return {
        workspaceId,
        kind: 'local',
        hostId: null,
        runtimeUrl,
        runtimeTransportToken: null,
        generation: 0,
        workspaceIds: [workspaceId],
        connected: Boolean(runtimeUrl),
      };
    }

    const runtimeUrl = this.workspaceRuntimeUrls.get(workspaceId) ?? null;
    const runtimeTransportToken = runtimeUrl
      ? this.workspaceRuntimeTransportTokens.get(workspaceId) ?? null
      : null;
    const hostId = this.workspaceRuntimeHostIds.get(workspaceId) ?? null;
    return {
      workspaceId,
      kind: 'ssh',
      hostId,
      runtimeUrl: runtimeTransportToken ? runtimeUrl : null,
      runtimeTransportToken,
      generation: this.workspaceRuntimeGenerations.get(workspaceId) ?? 0,
      workspaceIds: hostId
        ? [...(this.remoteHostWorkspaceIds.get(hostId) ?? [workspaceId])]
        : [workspaceId],
      connected: Boolean(runtimeUrl && runtimeTransportToken)
        && !this.state.disconnectedRemoteWorkspaceIds.includes(workspaceId),
    };
  }

  async activateWorkspace(workspaceId: string | null): Promise<WorkspaceSessionResult | null> {
    this.workspaceActivationsInFlight += 1;
    try {
      return await this.activateWorkspaceNow(workspaceId);
    } finally {
      this.workspaceActivationsInFlight -= 1;
    }
  }

  private async activateWorkspaceNow(workspaceId: string | null): Promise<WorkspaceSessionResult | null> {
    const activationSequence = ++this.workspaceActivationSequence;
    if (!workspaceId) {
      this.activeWorkspace = null;
      this.activeRemoteWorkspaceId = null;
      await this.patchState({
        activeWorkspaceId: null,
        activeWorkspaceKind: null,
        workspaceLabel: null,
        workspacePath: null,
        runtimeUrl: this.localRuntimeUrl,
        notice: null,
      });
      return null;
    }

    const localWorkspace = this.ws.getLocalWorkspaceById(workspaceId);
    const remoteWorkspace = this.ws.getRemoteWorkspaceById(workspaceId);
    if (!localWorkspace && !remoteWorkspace) {
      throw new Error(`Workspace ${workspaceId} is not available. Reopen it from the workspace list.`);
    }
    if (!this.state.user) {
      await this.applyLoginRequiredState(this.localRuntimeUrl);
      return {
        workspaceId,
        kind: localWorkspace ? 'local' : 'ssh',
        hostId: null,
        runtimeUrl: null,
        runtimeTransportToken: null,
        generation: 0,
        workspaceIds: [workspaceId],
        connected: false,
      };
    }

    if (localWorkspace) {
      if (!this.localRuntimeUrl) {
        const appRuntime = await this.ensureAppRuntime();
        if (!appRuntime.authenticated || !appRuntime.runtimeUrl) {
          return {
            workspaceId,
            kind: 'local',
            hostId: null,
            runtimeUrl: null,
            runtimeTransportToken: null,
            generation: 0,
            workspaceIds: [workspaceId],
            connected: false,
          };
        }
      }
      const runtimeUrl = this.localRuntimeUrl;
      if (!runtimeUrl) {
        return {
          workspaceId,
          kind: 'local',
          hostId: null,
          runtimeUrl: null,
          runtimeTransportToken: null,
          generation: 0,
          workspaceIds: [workspaceId],
          connected: false,
        };
      }
      const binding = await this.activateLocalFolder(localWorkspace.workspaceRoot, runtimeUrl);
      if (activationSequence === this.workspaceActivationSequence) {
        await this.switchWorkspace(binding, runtimeUrl, { persist: true });
      }
      return {
        workspaceId: binding.workspaceId,
        kind: 'local',
        hostId: null,
        runtimeUrl,
        runtimeTransportToken: null,
        generation: 0,
        workspaceIds: [binding.workspaceId],
        connected: true,
      };
    }

    if (!remoteWorkspace || !this.isSshAvailable()) {
      throw new Error('Local runtime must be healthy and authenticated before connecting SSH workspaces.');
    }

    // Registration belongs to the focused folder, never to Space connection.
    // The activator returns null for a cold/disconnected machine and cannot start SSH.
    const authGeneration = this.authenticatedSessionGeneration;
    const registered = this.activateRemoteFolder ? await this.activateRemoteFolder(workspaceId) : null;
    const project = registered?.config ?? remoteWorkspace;
    const session = await this.getWorkspaceSession(project.id);
    if (authGeneration !== this.authenticatedSessionGeneration
      || (this.activateRemoteFolder && !registered)
      || (registered && (session.generation !== registered.generation
        || session.runtimeUrl !== registered.runtimeUrl
        || session.runtimeTransportToken !== registered.runtimeTransportToken))) {
      return { ...session, connected: false, runtimeUrl: null, runtimeTransportToken: null };
    }
    if (session.connected && session.runtimeUrl && activationSequence === this.workspaceActivationSequence) {
      await this.switchWorkspace(this.ws.getRemoteBinding(project), session.runtimeUrl, { persist: true });
    }
    return session;
  }

  async handleRemoteHostStateChanged(state: {
    hostId: string;
    status: 'idle' | 'connecting' | 'connected' | 'unreachable' | 'runtime_failed';
    runtimeUrl: string | null;
    runtimeTransportToken: string | null;
    generation: number;
    workspaceIds: string[];
    error: string | null;
  }): Promise<void> {
    const currentGeneration = this.remoteHostGenerations.get(state.hostId);
    if (currentGeneration !== undefined && state.generation < currentGeneration) return;
    this.remoteHostGenerations.set(state.hostId, state.generation);
    this.remoteHostWorkspaceIds.set(state.hostId, [...state.workspaceIds]);
    const disconnected = new Set(this.state.disconnectedRemoteWorkspaceIds);
    for (const workspaceId of state.workspaceIds) {
      const previousUrl = this.workspaceRuntimeUrls.get(workspaceId) ?? null;
      this.workspaceRuntimeHostIds.set(workspaceId, state.hostId);
      this.workspaceRuntimeGenerations.set(workspaceId, state.generation);
      const connected = state.status === 'connected'
        && Boolean(state.runtimeUrl)
        && Boolean(state.runtimeTransportToken);
      const retainedEndpoint = state.status !== 'idle'
        && state.status !== 'runtime_failed'
        && Boolean(state.runtimeUrl)
        && Boolean(state.runtimeTransportToken);
      this.workspaceRuntimeUrls.set(workspaceId, retainedEndpoint ? state.runtimeUrl : null);
      if (retainedEndpoint && state.runtimeTransportToken) {
        this.workspaceRuntimeTransportTokens.set(workspaceId, state.runtimeTransportToken);
        if (connected) disconnected.delete(workspaceId);
        else if (state.status === 'unreachable' || state.status === 'runtime_failed') {
          disconnected.add(workspaceId);
        }
      } else if (
        state.status === 'unreachable'
        || state.status === 'runtime_failed'
        || (state.status === 'idle' && previousUrl)
      ) {
        this.workspaceRuntimeTransportTokens.delete(workspaceId);
        disconnected.add(workspaceId);
      } else {
        this.workspaceRuntimeTransportTokens.delete(workspaceId);
      }
    }
    await this.patchState({
      workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
      disconnectedRemoteWorkspaceIds: [...disconnected],
    });
  }

  async handleRemoteWorkspaceDisconnected(workspaceId: string, error?: string): Promise<void> {
    const workspaceStillExists = Boolean(this.ws.getRemoteWorkspaceById(workspaceId));
    if (workspaceStillExists) this.workspaceRuntimeUrls.set(workspaceId, null);
    else {
      this.workspaceRuntimeUrls.delete(workspaceId);
      this.workspaceRuntimeHostIds.delete(workspaceId);
      this.workspaceRuntimeGenerations.delete(workspaceId);
    }
    this.workspaceRuntimeTransportTokens.delete(workspaceId);
    const nextIds = workspaceStillExists
      ? Array.from(new Set([...this.state.disconnectedRemoteWorkspaceIds, workspaceId]))
      : this.state.disconnectedRemoteWorkspaceIds.filter((id) => id !== workspaceId);
    const patch: Partial<ClientViewState> = {
      disconnectedRemoteWorkspaceIds: nextIds,
      workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
    };
    if (this.state.activeWorkspaceId === workspaceId) {
      patch.runtimeUrl = this.localRuntimeUrl;
      patch.notice = error ?? 'Remote workspace disconnected.';
    }
    await this.patchState(patch);
    this.postMessage({ type: 'remoteWorkspaceDisconnected', workspaceId, error });
  }

  /* ─── Auth ─── */

  async handleSystemResume(): Promise<void> {
    await this.verifyAuthenticatedSession();
  }

  private clearAuthVerificationTimer(): void {
    if (!this.authVerificationTimer) return;
    clearTimeout(this.authVerificationTimer);
    this.authVerificationTimer = null;
  }

  private requestAuthVerification(reason: string): void {
    void this.verifyAuthenticatedSession().catch((error) => {
      if (isVersionIncompatibleError(error)) {
        void this.handleVersionIncompatible(error.message);
        return;
      }
      this.log(
        'warn',
        `Auth verification trigger failed (${reason}): ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  private armAuthVerification(delayMs: number): void {
    this.clearAuthVerificationTimer();
    this.authVerificationTimer = setTimeout(() => {
      this.authVerificationTimer = null;
      this.requestAuthVerification('session expiry deadline');
    }, Math.min(Math.max(0, delayMs), MAX_TIMER_DELAY_MS));
    this.authVerificationTimer.unref?.();
  }

  private scheduleAuthExpiryVerification(
    user: AuthUser | null,
    options: { justVerified?: boolean } = {},
  ): void {
    this.clearAuthVerificationTimer();
    const raw = user?.session_expires_at;
    if (raw === null || raw === undefined) return;
    const expiresAt = typeof raw === 'number'
      ? (raw < 1_000_000_000_000 ? raw * 1_000 : raw)
      : Date.parse(raw);
    if (!Number.isFinite(expiresAt)) return;
    const remainingMs = expiresAt - Date.now();
    let delayMs = remainingMs - AUTH_EXPIRY_VERIFICATION_LEAD_MS;
    if (options.justVerified && remainingMs <= 0) {
      // Runtime may deliberately return the cached identity when Supabase
      // is unavailable. Back off instead of spinning on its elapsed deadline.
      delayMs = AUTH_VERIFICATION_RETRY_MS;
    } else if (options.justVerified && remainingMs <= AUTH_EXPIRY_VERIFICATION_LEAD_MS) {
      delayMs = remainingMs + 1_000;
    }
    this.armAuthVerification(delayMs);
  }

  private async verifyAuthenticatedSession(): Promise<void> {
    if (this.authVerificationPromise) {
      await this.authVerificationPromise;
      return;
    }

    const runtimeUrl = this.localRuntimeUrl;
    const authenticatedUser = this.state.user;
    if (!runtimeUrl || !authenticatedUser) return;

    const verification = (async () => {
      try {
        const user = await fetchWhoami(runtimeUrl, { force: true });
        if (user) {
          if (this.localRuntimeUrl !== runtimeUrl || this.state.user !== authenticatedUser) return;
          await this.patchState({ user });
          // The runtime refreshes the Supabase access token shortly before it
          // expires; a new expiry means a new token, which every other holder
          // (SSH remote runtimes, the embedded web-client) must be given.
          if (user.session_expires_at !== authenticatedUser.session_expires_at && this.sessionTokenRefreshed) {
            void this.sessionTokenRefreshed().catch((error) => {
              this.log(
                'warn',
                `Failed to hand out the refreshed session token: ${error instanceof Error ? error.message : String(error)}`,
              );
            });
          }
          // If the absolute lifetime prevented renewal, wait until the actual
          // deadline instead of spinning forced validation inside the lead window.
          this.scheduleAuthExpiryVerification(user, { justVerified: true });
          return;
        }
      } catch (error) {
        if (isVersionIncompatibleError(error)) throw error;
        this.log(
          'warn',
          `Auth verification failed; keeping the current session: ${error instanceof Error ? error.message : String(error)}`,
        );
        this.armAuthVerification(AUTH_VERIFICATION_RETRY_MS);
        return;
      }

      // Ignore a stale response if the runtime or authenticated-user snapshot
      // changed while the forced validation was in flight.
      if (this.localRuntimeUrl !== runtimeUrl || this.state.user !== authenticatedUser) return;
      await this.forceLogoutFromUser();
    })();

    this.authVerificationPromise = verification;
    try {
      await verification;
    } finally {
      if (this.authVerificationPromise === verification) {
        this.authVerificationPromise = null;
      }
    }
  }

  private async refreshRuntimeMetadata(runtimeUrl: string, reason = 'metadata refresh'): Promise<AuthUser | null> {
    const [resolvedR, modelsR, llmsR, mcpServersR, userR] =
      await Promise.allSettled([
        resolveComposerPreferences(runtimeUrl, AUTO_PREFERENCES),
        fetchModels(runtimeUrl),
        fetchStoreLlms(runtimeUrl),
        fetchStoreMcpServers(runtimeUrl),
        fetchWhoami(runtimeUrl),
      ]);

    const pick = <T,>(r: PromiseSettledResult<T>, fallback: T): T =>
      r.status === 'fulfilled' ? r.value : fallback;

    // Version-incompatible errors must surface immediately — they indicate
    // the desktop app is out of date and needs the UpdateRequired overlay,
    // not a confusing "login required" or silent fallback.
    const allResults = [resolvedR, modelsR, llmsR, mcpServersR, userR];
    for (const r of allResults) {
      if (r.status === 'rejected' && isVersionIncompatibleError(r.reason)) {
        throw r.reason;
      }
    }

    this.logMetadataFailures(reason, [
      ['composer resolve', resolvedR],
      ['models', modelsR],
      ['llms', llmsR],
      ['mcp servers', mcpServersR],
      ['whoami', userR],
    ]);

    const user = pick(userR, null as AuthUser | null);
    if (!user) {
      // whoami failed — but if it's a network/gateway error (not a 401),
      // and we already have an authenticated user, keep that state instead
      // of dropping the user to the login screen. The background supervisor
      // will retry and the gateway overlay will show if needed.
      if (userR.status === 'rejected' && this.state.user) {
        this.log('warn', `${reason}: whoami failed but keeping existing user session (likely gateway-down)`);
        // Still apply whatever metadata we did get
        const llms = pick(llmsR, []);
        const partialPatch: Partial<ClientViewState> = {};
        if (resolvedR.status === 'fulfilled') partialPatch.resolved = resolvedR.value;
        if (modelsR.status === 'fulfilled') partialPatch.models = modelsR.value;
        if (llmsR.status === 'fulfilled') partialPatch.llms = llms;
        if (mcpServersR.status === 'fulfilled') partialPatch.mcpServers = mcpServersR.value;
        if (Object.keys(partialPatch).length > 0) {
          await this.patchState(partialPatch);
        }
        this.handleLlmMetadataResult(runtimeUrl, llms, reason);
        return this.state.user;
      }
      await this.applyLoginRequiredState(runtimeUrl);
      return null;
    }

    const llms = pick(llmsR, []);
    await this.patchState({
      runtimeStatus: 'ready',
      runtimeUrl,
      runtimeError: null,
      user,
      resolved: pick(resolvedR, null),
      models: pick(modelsR, []),
      llms,
      mcpServers: pick(mcpServersR, []),
      notice: null,
    });
    this.handleLlmMetadataResult(runtimeUrl, llms, reason);
    if (runtimeUrl === this.localRuntimeUrl) this.scheduleLocalWorkspaceReconcile(runtimeUrl);
    return user;
  }

  private logMetadataFailures(
    reason: string,
    results: Array<[string, PromiseSettledResult<unknown>]>,
  ): void {
    const failed = results.filter(([, result]) => result.status === 'rejected');
    if (failed.length === 0) return;
    const details = failed.map(([name, result]) => {
      const error = result.status === 'rejected' ? result.reason : null;
      const message = error instanceof Error ? error.message : String(error);
      return `${name}: ${message}`;
    });
    this.log('warn', `${reason}: ${failed.length} metadata call(s) failed (${details.join('; ')})`);
  }

  private handleLlmMetadataResult(runtimeUrl: string, llms: unknown[], reason: string): void {
    if (llms.length > 0) {
      this.clearMetadataRetry();
      return;
    }
    this.scheduleMetadataRetry(runtimeUrl, reason);
  }

  private scheduleMetadataRetry(runtimeUrl: string, reason: string): void {
    if (this.metadataRetryTimer) return;
    if (this.metadataRetryAttempts >= 5) {
      this.log('warn', `${reason}: LLM registry still empty after retry budget`);
      return;
    }
    const attempt = this.metadataRetryAttempts + 1;
    const delayMs = Math.min(2 ** (attempt - 1) * 2_000, 30_000);
    this.metadataRetryAttempts = attempt;
    this.log('warn', `${reason}: no LLMs available; retrying metadata in ${delayMs}ms`);
    this.metadataRetryTimer = setTimeout(() => {
      this.metadataRetryTimer = null;
      void this.refreshRuntimeMetadata(runtimeUrl, `metadata retry ${attempt}`).catch((error) => {
        if (isVersionIncompatibleError(error)) {
          void this.handleVersionIncompatible(error.message);
          return;
        }
        this.log('warn', `metadata retry ${attempt} failed: ${error instanceof Error ? error.message : String(error)}`);
        this.scheduleMetadataRetry(runtimeUrl, `metadata retry ${attempt}`);
      });
    }, delayMs);
  }

  private clearMetadataRetry(): void {
    if (this.metadataRetryTimer) {
      clearTimeout(this.metadataRetryTimer);
      this.metadataRetryTimer = null;
    }
    this.metadataRetryAttempts = 0;
  }

  /**
   * Re-fetch metadata after the gateway becomes reachable again.
   *
   * This is the fix for the failure mode that made a transient VPN problem look
   * like a broken app. `scheduleMetadataRetry` gives up permanently after five
   * attempts (~62 s of backoff) and its counter is reset only by a successful
   * fetch or by a new app instance — so restarting Zod was the only way back,
   * which is exactly what the two affected users had to do.
   *
   * Deliberately narrow, because this runs on an event that flaps:
   *
   * - only when the registry is actually empty. A populated app has nothing to
   *   recover, and refetching on every flap would hammer a link that is barely
   *   up;
   * - only one refresh at a time, so a burst of transitions is one round;
   * - the retry budget is cleared first, so if this attempt also fails the
   *   normal backoff gets a full five tries again rather than staying spent.
   */
  private recoverMetadataAfterGatewayReturn(): void {
    const runtimeUrl = this.state.runtimeUrl ?? this.localRuntimeUrl;
    if (!runtimeUrl) return;
    if (this.metadataRecoveryInFlight) return;
    // A pending retry is already going to fire on its own schedule.
    if (this.metadataRetryTimer) return;
    if (this.state.llms.length > 0) return;

    this.metadataRecoveryInFlight = true;
    this.clearMetadataRetry();
    this.log('info', 'Gateway reachable again: refetching runtime metadata');

    void this.refreshRuntimeMetadata(runtimeUrl, 'gateway recovery')
      .catch((error) => {
        if (isVersionIncompatibleError(error)) {
          void this.handleVersionIncompatible(error.message);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        this.log('warn', `gateway recovery metadata refresh failed: ${message}`);
        // Hand back to the normal backoff. The budget was just reset, so a
        // gateway that is still flapping gets a fresh five attempts instead of
        // silently staying dead.
        this.scheduleMetadataRetry(runtimeUrl, 'gateway recovery');
      })
      .finally(() => {
        this.metadataRecoveryInFlight = false;
      });
  }

  private buildLoginRequiredState(runtimeUrl: string | null): Partial<ClientViewState> {
    return {
      activeWorkspaceId: null,
      activeWorkspaceKind: null,
      workspaceLabel: null,
      workspacePath: null,
      workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
      workspaces: this.ws.listLocalWorkspaces(),
      runtimeStatus: 'ready',
      runtimeUrl,
      runtimeError: null,
      user: null,
      notice: 'login_required',
    };
  }

  private async applyLoginRequiredState(runtimeUrl: string | null): Promise<void> {
    this.activeWorkspace = null;
    this.activeRemoteWorkspaceId = null;
    this.workspaceActivationSequence += 1;
    await this.patchState(this.buildLoginRequiredState(runtimeUrl));
    this.syncSshAvailability();
    // Drive the renderer to /login from the main process — keeps routing
    // decisions out of component-level effects.
    this.postNavigate('/login', 'auth_cleared');
  }

  private async resetRemoteConnectionsForAuthChange(reason = 'the authenticated user changed'): Promise<void> {
    this.authenticatedSessionGeneration += 1;
    this.workspaceActivationSequence += 1;
    const remoteWorkspaceIds = this.store.get('workspaces')
      .filter(isRemoteWorkspace)
      .map((workspace) => workspace.id);
    const disconnected = new Set(this.state.disconnectedRemoteWorkspaceIds);
    for (const workspaceId of remoteWorkspaceIds) {
      this.workspaceRuntimeUrls.set(workspaceId, null);
      this.workspaceRuntimeTransportTokens.delete(workspaceId);
      disconnected.add(workspaceId);
    }
    await this.patchState({
      workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
      disconnectedRemoteWorkspaceIds: [...disconnected],
      ...(this.state.activeWorkspaceKind === 'ssh'
        ? { runtimeUrl: this.localRuntimeUrl, notice: null }
        : {}),
    });
    if (!this.resetRemoteConnections) return;
    try {
      await this.resetRemoteConnections();
    } catch (error) {
      this.log('warn', `Failed to reset SSH connections because ${reason}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleAuthenticatedUser(user: AuthUser): Promise<void> {
    // Run inside `authMutex` so a concurrent logout (e.g. user double-clicked,
    // or Supabase revoked the session) can't interleave with the
    // finalize-scope path. `promoteRuntimeToUserScope` may restart the
    // runtime — that's the riskiest race we're guarding against here.
    await this.authMutex.runExclusive(async () => {
      const userId = typeof user.id === 'string' ? user.id.trim() : '';
      if (this.ws.getAuthenticatedUserId() !== (userId || null)) {
        await this.resetRemoteConnectionsForAuthChange();
      }
      if (userId) this.ws.setAuthenticatedUserId(userId);
      this.setAuthFlowStatus('idle'); // Auth complete — user is the source of truth now
      this.setLifecyclePhase('authenticated');
      await this.patchState({ user, notice: null });

      // Bring Electron window to foreground after OAuth login in browser
      if (this.win && !this.win.isDestroyed()) {
        if (this.win.isMinimized()) this.win.restore();
        this.win.show();
        this.win.focus();
      }

      await this.promoteRuntimeToUserScope(user);
      this.syncSshAvailability();
    });
  }

  private async promoteRuntimeToUserScope(user: AuthUser): Promise<void> {
    const runtimeUrl = this.state.runtimeUrl;
    const userId = typeof user.id === 'string' ? user.id.trim() : '';
    if (!runtimeUrl || !userId) return;

    let finalization;
    try {
      finalization = await finalizeAuthScope(runtimeUrl, userId);
    } catch (error) {
      if (isVersionIncompatibleError(error)) {
        await this.handleVersionIncompatible(error.message);
        return;
      }
      this.log('warn', `Failed to finalize user scope: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }

    if (!finalization.restart_required) {
      // Metadata refresh is non-blocking after initial auth — the user is
      // already authenticated and can start working while metadata loads.
      void this.refreshRuntimeMetadata(runtimeUrl, 'post-auth metadata').catch((error) => {
        if (isVersionIncompatibleError(error)) {
          void this.handleVersionIncompatible(error.message);
          return;
        }
        this.log('warn', `Post-auth metadata refresh failed: ${error instanceof Error ? error.message : String(error)}`);
        this.scheduleMetadataRetry(runtimeUrl, 'post-auth metadata');
      });
      return;
    }

    const switchingText = 'Switching to your user-scoped session…';
    await this.patchState({ runtimeStatus: 'starting', runtimeError: null, notice: switchingText });

    await this.ws.getRuntimeCli().stop();

    // Local-runtime scope changes never reconnect SSH themselves. The
    // renderer's focused route will explicitly reactivate a remote workspace
    // after SSH availability is published again.
    const workspacePath = this.activeWorkspace?.kind === 'local'
      ? this.activeWorkspace.workspacePath
      : null;
    if (workspacePath) {
      try {
        await this.initializeForWorkspace(workspacePath, true);
      } catch (error) {
        // Already moved to the recycle bin; the new session starts without it.
        if (!isWorkspaceArchivedError(error)) throw error;
      }
      return;
    }
    await this.ensureAppRuntime(true);
  }

  private async clearAuthBeforeFreshLogin(runtimeUrl: string): Promise<void> {
    await this.authMutex.runExclusive(async () => {
      try {
        await this.auth.logout(runtimeUrl);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log('warn', `Fresh login: runtime token cleanup failed; continuing: ${msg}`);
      }

      try {
        await this.clearWebClientAuthCookie();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log('warn', `Fresh login: web client cookie cleanup failed; continuing: ${msg}`);
      }

      await this.resetRemoteConnectionsForAuthChange();
      this.ws.setAuthenticatedUserId(null);
    });
  }

  private async runLoginFlow(options: { force?: boolean } = {}): Promise<void> {
    if (this.loginFlowPromise) { await this.loginFlowPromise; return; }

    // Immediately mark the auth flow as active so the renderer disables
    // the CTA before any async work begins (eliminates button-flash).
    const needsRuntime = !this.state.runtimeUrl;
    this.setAuthFlowStatus(needsRuntime ? 'starting_runtime' : 'opening_browser');

    // Fresh AbortController for THIS login. `runLogoutFlow` (and a future
    // Cancel-sign-in IPC) abort it to short-circuit the polling wait so
    // login never deadlocks an in-flight logout.
    this.loginAbort = new AbortController();
    const cancelSignal = this.loginAbort.signal;

    const flow = (async () => {
      let runtimeUrl = this.state.runtimeUrl;
      if (!runtimeUrl) {
        const bootstrap = await this.ensureAppRuntime();
        runtimeUrl = bootstrap.runtimeUrl;
        if (!runtimeUrl) {
          this.setAuthFlowStatus('idle');
          return;
        }
      }

      try {
        this.setAuthFlowStatus('opening_browser');
        if (options.force) {
          await this.clearAuthBeforeFreshLogin(runtimeUrl);
        }
        const start = await this.auth.beginLogin(runtimeUrl);
        if (start.status === 'already_authenticated') {
          await this.handleAuthenticatedUser(start.user);
          return;
        }

        // shell.openExternal can reject (no associated handler, sandboxed
        // env, missing browser). Detect that synchronously rather than
        // letting the user wait the full 5-minute polling timeout.
        try {
          await shell.openExternal(start.authUrl, { activate: true });
        } catch (openErr) {
          const msg = openErr instanceof Error ? openErr.message : String(openErr);
          this.log('error', `shell.openExternal failed: ${msg}`);
          this.setAuthFlowStatus('error', "Couldn't open your browser. Copy the sign-in URL to open manually.");
          this.issueStore.add({
            dedupeKey: 'auth:browser-open-failed',
            source: 'auth',
            severity: 'error',
            title: "Couldn't open your browser",
            message: 'Open this URL manually in any browser to sign in.',
            retryable: true,
            actions: [
              { id: 'auth.copyUrl', label: 'Copy sign-in URL', payload: { url: start.authUrl } },
              { id: 'auth.retry', label: 'Try again' },
              { id: 'issue.dismiss', label: 'Dismiss' },
            ],
          });
          return;
        }
        this.setAuthFlowStatus('waiting', 'Waiting for you to sign in…');

        const completion = await this.auth.waitForAuthentication(runtimeUrl, { cancelSignal });
        if (completion.status === 'authenticated') {
          await this.handleAuthenticatedUser(completion.user);
        } else if (completion.status === 'cancelled') {
          // Logout (or Cancel sign-in) aborted us. The logout flow will
          // drive the resulting auth-flow status itself; just surface
          // a non-error idle here.
          this.setAuthFlowStatus('idle');
        } else if (completion.status === 'callback_failed') {
          // Runtime told us the OAuth callback failed — surface immediately
          // instead of waiting the full polling budget.
          const msg = authCallbackFailureMessage(completion);
          this.log('warn', `Auth callback failed (${completion.kind}): ${msg}`);
          this.setAuthFlowStatus('error', msg);
          if (isAuthConnectivityFailureReason(completion.reason)) {
            // The exchange itself is direct evidence of a transport failure.
            // Refresh all independent facts so the renderer can replace this
            // immediate guidance with the most specific current layer.
            void this.runtimeSupervisor.recheckGateway().catch((recheckError) => {
              this.log(
                'warn',
                `Post-auth-failure connectivity refresh failed: ${recheckError instanceof Error ? recheckError.message : String(recheckError)}`,
              );
            });
          }
          this.issueStore.add({
            dedupeKey: `auth:callback-failed:${completion.kind}`,
            source: 'auth',
            severity: 'error',
            title: 'Sign-in failed',
            message: msg,
            retryable: true,
            details: { kind: completion.kind, reason: completion.reason },
            actions: [
              { id: 'auth.retry', label: 'Try again' },
              { id: 'issue.dismiss', label: 'Dismiss' },
            ],
          });
        } else {
          // OAuth timed out — explicit terminal state so the CTA re-enables
          this.setAuthFlowStatus('timeout', 'Sign-in timed out. Please try again.');
        }
      } catch (error) {
        if (isVersionIncompatibleError(error)) {
          this.log('warn', `Version incompatible: ${error.message}`);
          await this.handleVersionIncompatible(error.message);
          this.setAuthFlowStatus('idle'); // Update overlay takes over
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        this.log('error', `Login flow failed: ${msg}`);
        this.setAuthFlowStatus('error', msg);
        this.issueStore.add({
          dedupeKey: 'auth:login-flow-failed',
          source: 'auth',
          severity: 'error',
          message: msg,
          retryable: true,
          actions: [{ id: 'issue.dismiss', label: 'Dismiss' }],
        });
      }
    })();

    this.loginFlowPromise = flow;
    try { await flow; } finally {
      if (this.loginFlowPromise === flow) this.loginFlowPromise = null;
      // The AbortController from this login is no longer relevant. Drop the
      // reference so a subsequent `runLogoutFlow` doesn't try to abort an
      // already-completed flow.
      this.loginAbort = null;
    }
  }

  private async runLogoutFlow(): Promise<void> {
    // Cancel any in-flight login polling BEFORE acquiring the mutex. The
    // login flow's polling loop watches `loginAbort.signal` and returns
    // `{ status: 'cancelled' }`, releasing the mutex before our logout
    // tries to acquire it. Without this, a logout request issued during
    // a 5-minute OAuth wait would deadlock until the polling timed out.
    if (this.loginAbort) {
      this.log('info', 'Logout requested — aborting in-flight login polling');
      this.loginAbort.abort();
    }
    // Logout touches three places: the runtime token store, the
    // `persist:webclient` cookie partition, and electron-store's
    // `authenticatedUserId`. A partial failure leaves them divergent — the
    // runtime thinks you're logged out while the web client still holds a
    // cookie, or vice versa. Run them inside `authMutex` and snapshot before
    // mutating so a partial failure can roll back to a consistent state.
    await this.authMutex.runExclusive(async () => {
      const runtimeUrl = this.state.runtimeUrl;
      // Snapshot for rollback. Cookies live in Electron's session partition
      // and aren't trivially restorable, so we capture only the bits we
      // can safely reinstate without re-fetching from Supabase.
      const checkpoint = {
        authenticatedUserId: this.ws.getAuthenticatedUserId(),
        user: this.state.user,
      };

      if (!runtimeUrl) {
        await this.clearWebClientAuthCookie();
        await this.resetRemoteConnectionsForAuthChange();
        this.ws.setAuthenticatedUserId(null);
        this.setAuthFlowStatus('idle');
        this.setLifecyclePhase('runtime_ready');
        await this.applyLoginRequiredState(null);
        return;
      }

      try {
        await this.auth.logout(runtimeUrl);
        await this.clearWebClientAuthCookie();
        await this.resetRemoteConnectionsForAuthChange();
        this.ws.setAuthenticatedUserId(null);
        this.setAuthFlowStatus('idle');
        this.setLifecyclePhase('runtime_ready');
        await this.applyLoginRequiredState(runtimeUrl);
      } catch (err) {
        // Rollback: restore in-memory user identity so the renderer doesn't
        // race the failure into a half-logged-out state. The runtime side may
        // still be partially logged out — surface an `AppIssue` with
        // `auth.forceLogout` that nukes everything regardless.
        const msg = err instanceof Error ? err.message : String(err);
        this.log('error', `Logout failed mid-flight: ${msg}`);
        if (checkpoint.user) {
          await this.patchState({ user: checkpoint.user });
        }
        if (checkpoint.authenticatedUserId) {
          this.ws.setAuthenticatedUserId(checkpoint.authenticatedUserId);
        }
        this.issueStore.add({
          dedupeKey: 'auth:logout-incomplete',
          source: 'auth',
          severity: 'warning',
          title: 'Sign out incomplete',
          message:
            'Some sign-out steps did not complete. You may still be partially signed in. ' +
            'Force-logout will clear everything regardless.',
          retryable: true,
          actions: [
            { id: 'auth.forceLogout', label: 'Force sign out' },
            { id: 'diagnostics.copy', label: 'Copy diagnostics' },
            { id: 'issue.dismiss', label: 'Dismiss' },
          ],
          details: { error: msg },
        });
      }
    });
  }

  async forceLogoutFromUser(): Promise<void> {
    if (this.loginAbort) {
      this.log('info', 'Force logout requested — aborting in-flight login polling');
      this.loginAbort.abort();
    }

    await this.authMutex.runExclusive(async () => {
      const runtimeUrl = this.state.runtimeUrl;

      try {
        if (runtimeUrl) {
          await this.auth.logout(runtimeUrl);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log('warn', `Force logout: runtime token cleanup failed; clearing local auth anyway: ${msg}`);
      }

      try {
        await this.clearWebClientAuthCookie();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log('warn', `Force logout: web client cookie cleanup failed; clearing desktop auth anyway: ${msg}`);
      }

      await this.resetRemoteConnectionsForAuthChange();
      this.ws.setAuthenticatedUserId(null);
      this.setAuthFlowStatus('idle');
      this.setLifecyclePhase('runtime_ready');
      await this.applyLoginRequiredState(runtimeUrl ?? null);
    });
  }

  /** Stop connection waiting on normal quit; the daemon remains user-owned. */
  cancelRuntimeStartup(): void {
    this.beginLocalRuntimeOperation();
    this.ws.getRuntimeCli().cancelStartup?.();
  }

  /**
   * Gracefully shut down the runtime supervisor and daemon before the app
   * exits, including the updater's `onBeforeQuitAndInstall` path, so the next
   * launch finds a clean slate instead of an orphaned daemon.
   *
   * Runtime CLI owns process identity, graceful shutdown, and exit waiting.
   */
  async prepareForQuit(): Promise<void> {
    this.clearAuthVerificationTimer();
    this.runtimeShutdownRequested = true;
    this.beginLocalRuntimeOperation();
    this.appRuntimeInitialization = null;
    this.runtimeSupervisor.stop();
    // This bounds the UI's update wait, including a stop queued behind launcher
    // preparation. The CLI still owns all process decisions; after a timeout the
    // next launch must verify/reuse or retire the surviving storage owner.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          // Stop both before and after pending starts, under the CLI-owned
          // shutdown wait budget, so a late spawn cannot outlive a normal quit.
          let initialStopFailed = false;
          try {
            await this.ws.getRuntimeCli().stop();
          } catch {
            initialStopFailed = true;
          }
          const settledStart = await this.settleRuntimeStartOperations();
          if (initialStopFailed || settledStart) {
            await this.ws.getRuntimeCli().stop();
          }
          this.localRuntimeUrl = null;
        })(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Runtime shutdown wait timed out')), UPDATE_QUIT_WAIT_MS);
        }),
      ]);
    } catch (error) {
      this.log('warn', `Continuing update quit after Runtime stop failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private canRepairEmbeddedRuntimeMismatch(): boolean {
    if (!app.isPackaged) return false;
    if (this.embeddedVersionMismatchRepairActive) return false;
    if (process.env.ZOD_RUNTIME_URL?.trim()) return false;
    if (this.activeWorkspace?.kind === 'ssh' || this.state.activeWorkspaceKind === 'ssh') return false;
    return true;
  }

  private async tryRepairEmbeddedRuntimeMismatch(message: string): Promise<boolean> {
    if (this.embeddedVersionMismatchRepairInFlight) {
      return await this.embeddedVersionMismatchRepairInFlight;
    }

    const repair = (async () => {
      this.embeddedVersionMismatchRepairActive = true;
      this.log('warn', `Packaged runtime version mismatch; attempting embedded runtime restart before surfacing blocker: ${message}`);
      this.desktopState = { ...this.desktopState, updateRequired: null };
      this.postDesktopState();
      this.runtimeSupervisor.stop();

      this.localRuntimeUrl = null;
      await this.patchState({
        runtimeStatus: 'starting',
        runtimeError: null,
        runtimeUrl: null,
        notice: 'Restarting bundled runtime…',
      });

      try {
        await this.ensureAppRuntime(true);
      } catch (error) {
        this.log('warn', `Embedded mismatch repair failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }

      const ready = this.isRuntimeTrulyReady();
      if (ready) {
        this.log('info', 'Embedded runtime mismatch repaired by restarting bundled runtime');
      }
      return ready;
    })();

    this.embeddedVersionMismatchRepairInFlight = repair;
    try {
      return await repair;
    } finally {
      this.embeddedVersionMismatchRepairActive = false;
      if (this.embeddedVersionMismatchRepairInFlight === repair) {
        this.embeddedVersionMismatchRepairInFlight = null;
      }
    }
  }

  beginUpdateInstallShutdown(): void {
    this.updateInstallShutdownInProgress = true;
    this.clearAuthVerificationTimer();
    this.runtimeShutdownRequested = true;
    this.runtimeSupervisor.stop();
    this.issueStore.dismissMatching((issue) =>
      issue.source === 'runtime' ||
      issue.dedupeKey?.startsWith(RUNTIME_SUPERVISOR_ISSUE_KEY_PREFIX) === true
    );
  }

  async endUpdateInstallShutdown(): Promise<void> {
    this.updateInstallShutdownInProgress = false;
    this.runtimeShutdownRequested = false;
    try {
      await this.recoverRuntime('Update install failed; restarting runtime…');
    } catch (error) {
      this.log('warn', `Failed to recover runtime after update install failure: ${error instanceof Error ? error.message : String(error)}`);
      if (this.localRuntimeUrl) {
        this.runtimeSupervisor.start(this.localRuntimeUrl);
      }
    } finally {
      this.postDesktopState();
    }
  }

  /**
   * Handle a client_version_incompatible response from the runtime.
   * Sets the `updateRequired` flag so the renderer shows a blocking overlay,
   * and triggers the auto-updater to check for a new version.
   */
  private async handleVersionIncompatible(rawMessage: string): Promise<void> {
    // If parseRuntimeError fell back to the raw JSON as the message, extract
    // the human-readable "message" field from the JSON envelope.
    let message = rawMessage;
    if (message.startsWith('{')) {
      try {
        const parsed = JSON.parse(message) as Record<string, unknown>;
        if (typeof parsed.message === 'string') {
          message = parsed.message;
        } else {
          message = 'Your app is out of date. Please update to continue.';
        }
      } catch {
        message = 'Your app is out of date. Please update to continue.';
      }
    }
    if (!message) {
      message = 'Your app is out of date. Please update to continue.';
    }

    // Idempotent — may be called multiple times for the same mismatch
    if (this.desktopState.updateRequired) return;

    if (this.canRepairEmbeddedRuntimeMismatch()) {
      const repaired = await this.tryRepairEmbeddedRuntimeMismatch(message);
      if (repaired) return;
      if (this.desktopState.updateRequired) return;
    }

    this.desktopState = { ...this.desktopState, updateRequired: message };
    this.postDesktopState();

    // Stale-URL invariant: when transitioning to an error phase the
    // `runtimeUrl` must be cleared so the renderer can rely on
    // `(runtimeUrl) ⇔ (lifecycle.phase === 'ready')`. Without this, a
    // version-mismatched runtime stays addressable by stream code that
    // would otherwise immediately fail with a 409.
    await this.patchState({
      runtimeStatus: 'error',
      runtimeError: message,
      runtimeUrl: null,
      notice: null,
    });

    // Try to auto-update (no-op in dev mode). Flag the updater to auto-download
    // when the check finds a new version, so the user gets a seamless experience.
    try {
      const { checkForDesktopUpdates, setAutoDownloadOnVersionMismatch } = await import('../updater/index.js');
      setAutoDownloadOnVersionMismatch();
      await checkForDesktopUpdates();
    } catch (e) {
      this.log('warn', `Auto-update check failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Public entry point for renderer-reported version incompatibility.
   * Routes to the same handler used by main-process callers so the
   * update-required state is durably owned by main (not overwritten
   * by the next desktop-state push).
   */
  async handleVersionIncompatibleFromRenderer(message: string): Promise<void> {
    await this.handleVersionIncompatible(message);
  }

  private async clearWebClientAuthCookie(): Promise<void> {
    const origin = webClientOrigin(this.desktopState.webClientUrl);
    if (!origin) return;
    try {
      await electronSession
        .fromPartition(WEBCLIENT_SESSION_PARTITION)
        .cookies.remove(origin, WEBCLIENT_AUTH_COOKIE);
    } catch (error) {
      this.log('warn', `Failed to clear web-client auth cookie: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async restartRuntimeFromUser(): Promise<void> {
    return await this.runRuntimeHostControl('restart', async () => {
      this.assertRuntimeHostCanStart();
      this.runtimeManuallyStopped = false;
      await this.waitForAppRuntimeInitialization();
      await this.runtimeSupervisor.restartNow('User requested runtime restart');
    });
  }

  async startRuntimeFromUser(): Promise<void> {
    return await this.runRuntimeHostControl('start', async () => {
      this.assertRuntimeHostCanStart();
      this.runtimeManuallyStopped = false;
      await this.waitForAppRuntimeInitialization();
      if (this.isRuntimeTrulyReady()) return;
      await this.ensureAppRuntime(true);
    });
  }

  stopRuntimeFromUser(): Promise<void> {
    const existing = this.runtimeHostControlPromises.get('stop');
    if (existing) return existing;

    // Stop is a superseding action: publish the cancellation state before
    // waiting for another host control to release the mutex. That prevents a
    // slow Start/Restart from keeping the daemon alive until its own timeout.
    this.runtimeManuallyStopped = true;
    this.beginLocalRuntimeOperation();
    this.appRuntimeInitialization = null;
    this.runtimeSupervisor.stop();
    const initialStop = this.ws.getRuntimeCli().stop().then(
      () => null,
      (error: unknown) => error,
    );

    return this.runRuntimeHostControl('stop', async () => {
      let stopError = await initialStop;

      await this.settleRuntimeStartOperations();
      try {
        await this.ws.getRuntimeCli().stop();
        stopError = null;
      } catch (error) {
        stopError = error;
      }

      // A Restart action that was already inside RuntimeSupervisor can publish
      // a final monitoring state after the superseding stop request. Reset it
      // again at the same boundary where the daemon is now guaranteed down.
      this.runtimeSupervisor.stop();
      this.localRuntimeUrl = null;
      this.setLifecyclePhase('runtime_error');
      await this.patchState({
        runtimeStatus: 'error',
        runtimeUrl: null,
        // A deliberate stop is not a crash and must not raise the global
        // runtime-error blocker; Settings and the tray remain available to
        // start it again.
        runtimeError: null,
        notice: 'Runtime stopped by user.',
      });
      if (stopError) throw stopError;
    });
  }

  async recoverRuntimeAfterResume(): Promise<void> {
    return await this.runRuntimeHostControl('resume', async () => {
      if (this.runtimeManuallyStopped || this.runtimeShutdownRequested) return;
      await this.waitForAppRuntimeInitialization();
      let healthy = false;
      try {
        const status = await this.ws.getRuntimeCli().status();
        healthy = status.running && status.healthy;
      } catch {
        // A failed status check is equivalent to an unavailable runtime here.
      }
      if (healthy && this.isRuntimeTrulyReady()) return;
      await this.ensureAppRuntime(true);
    });
  }

  async retryNetworkCheck(): Promise<boolean> {
    return this.runtimeSupervisor.recheckGateway();
  }

  async retryRuntimeStartupFromUser(): Promise<{ authenticated: boolean; runtimeUrl: string | null }> {
    this.resetFailedAppRuntimeAssetWarmup();
    return await this.ensureAppRuntime();
  }

  async repairRuntimeFromUser(): Promise<void> {
    return await this.runRuntimeHostControl('repair', async () => {
      this.assertRuntimeHostCanStart();
      this.runtimeManuallyStopped = false;
      await this.waitForAppRuntimeInitialization();
      this.resetFailedAppRuntimeAssetWarmup();
      await this.ensureAppRuntime(true, { freshInstall: true });
    });
  }

  async rebuildRuntimeDatabaseFromUser(
    confirmed: boolean,
  ): Promise<RuntimeDatabaseRebuildResult> {
    if (!confirmed) {
      throw new Error('Explicit confirmation is required before rebuilding the runtime database.');
    }
    if (this.databaseRebuildPromise) return await this.databaseRebuildPromise;

    const rebuild = (async () => {
      const ownerUserId = this.ws.getAuthenticatedUserId();
      const workspaces = (this.store.get('workspaces') ?? [])
        .filter((workspace) => workspace.kind === 'local')
        .map((workspace) => ({
          workspace_id: workspace.id,
          workspace_root: workspace.workspaceRoot,
          workspace_key: workspace.workspaceKey,
        }));
      const requestDir = join(runtimeDataDir(), '.recovery-requests');
      const requestPath = join(requestDir, `database-rebuild-${randomUUID()}.json`);

      await mkdir(requestDir, { recursive: true });
      await writeFile(
        requestPath,
        JSON.stringify({ owner_user_id: ownerUserId, workspaces }),
        { encoding: 'utf8', mode: 0o600, flag: 'wx' },
      );

      let databaseRebuilt = false;
      try {
        this.runtimeSupervisor.stop();
        this.beginLocalRuntimeOperation();
        this.localRuntimeUrl = null;
        this.appRuntimeInitialization = null;
        this.onboardingRuntimeInitialization = null;
        await this.patchState({
          runtimeStatus: 'starting',
          runtimeUrl: null,
          runtimeError: null,
          notice: 'Preserving your old database and rebuilding local chat history…',
        });

        const cli = this.ws.getRuntimeCli();
        await cli.stop();
        const result = await cli.invoke(
          [
            'rebuild-database',
            '--request',
            requestPath,
            '--confirm-data-loss',
            '--json',
          ],
          { timeoutMs: 120_000 },
        );
        if (result.error || result.status !== 0) {
          throw result.error
            ?? new Error(
              result.stderr.trim()
              || result.stdout.trim()
              || 'Runtime database rebuild failed.',
            );
        }
        const rebuildResult = parseDatabaseRebuildResult(result.stdout);
        databaseRebuilt = true;
        this.lastRuntimeStartupErrorCode = null;
        this.clearRuntimeStartupIssues();
        const initialization = await this.ensureAppRuntime(true);
        if (!initialization.runtimeUrl || !this.isRuntimeTrulyReady()) {
          throw new Error('Database rebuilt, but the runtime did not become ready.');
        }
        return rebuildResult;
      } catch (error) {
        if (!databaseRebuilt) {
          const message = error instanceof Error ? error.message : String(error);
          this.setLifecyclePhase('runtime_error');
          await this.patchState({
            runtimeStatus: 'error',
            runtimeUrl: null,
            runtimeError: `Database rebuild failed: ${message}`,
            notice: null,
          });
        }
        throw error;
      } finally {
        await unlink(requestPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') {
            this.log('warn', `Failed to remove database rebuild request: ${error.message}`);
          }
        });
      }
    })();

    this.databaseRebuildPromise = rebuild;
    try {
      return await rebuild;
    } finally {
      if (this.databaseRebuildPromise === rebuild) {
        this.databaseRebuildPromise = null;
      }
    }
  }

  private async restartRuntimeAndReload(): Promise<void> {
    await this.restartRuntimeFromUser();
  }

  private async recoverRuntime(reason: string, restart = true): Promise<string | null> {
    if (this.runtimeManuallyStopped || this.runtimeShutdownRequested) return null;
    const workspace = this.activeWorkspace;

    const generation = this.beginLocalRuntimeOperation();
    this.appRuntimeInitialization = null;
    await this.patchState({ runtimeStatus: 'starting', notice: reason });
    let runtimeUrl: string;
    try {
      runtimeUrl = await this.trackRuntimeStartOperation(
        restart ? this.ws.restart() : this.ws.ensureReady(),
      );
    } catch (error) {
      if (!this.isCurrentLocalRuntimeOperation(generation)) {
        return this.localRuntimeUrl;
      }
      throw error;
    }
    if (!this.isCurrentLocalRuntimeOperation(generation)) {
      return this.localRuntimeUrl;
    }
    this.localRuntimeUrl = runtimeUrl;
    this.runtimeSupervisor.start(runtimeUrl);
    this.setLifecyclePhase('runtime_ready');
    await this.patchState({
      workspaceRuntimeUrls: this.getWorkspaceRuntimeUrlSnapshot(),
    });

    let user: AuthUser | null;
    try {
      user = await this.refreshRuntimeMetadata(runtimeUrl, 'runtime recovery');
    } catch (error) {
      if (!this.isCurrentLocalRuntimeOperation(generation)) {
        return this.localRuntimeUrl;
      }
      if (isVersionIncompatibleError(error)) {
        await this.handleVersionIncompatible(error.message);
        return runtimeUrl;
      }
      throw error;
    }
    if (!this.isCurrentLocalRuntimeOperation(generation)) {
      return this.localRuntimeUrl;
    }
    if (!user) return runtimeUrl;
    this.syncSshAvailability();

    if (!workspace || workspace.kind === 'ssh') return runtimeUrl;
    let binding: ManagedWorkspaceBinding;
    try {
      binding = await this.activateLocalFolder(workspace.workspacePath, runtimeUrl);
    } catch (error) {
      // Recovery keeps the runtime; the archived project left the sidebar.
      if (isWorkspaceArchivedError(error)) return runtimeUrl;
      throw error;
    }
    if (!this.isCurrentLocalRuntimeOperation(generation)) {
      return this.localRuntimeUrl;
    }
    await this.switchWorkspace(binding, runtimeUrl);
    return runtimeUrl;
  }

  private trackRuntimeStartOperation<T>(operation: Promise<T>): Promise<T> {
    this.runtimeStartOperations.add(operation);
    void operation.then(
      () => this.runtimeStartOperations.delete(operation),
      () => this.runtimeStartOperations.delete(operation),
    );
    return operation;
  }

  private async settleRuntimeStartOperations(): Promise<boolean> {
    let settledAny = false;
    while (this.runtimeStartOperations.size > 0) {
      settledAny = true;
      await Promise.allSettled([...this.runtimeStartOperations]);
    }
    return settledAny;
  }

  private async waitForAppRuntimeInitialization(): Promise<void> {
    const pending = this.appRuntimeInitialization;
    if (!pending) return;
    try {
      await pending;
    } catch {
      // Explicit host controls may retry after an automatic startup failure.
    }
  }

  private assertRuntimeHostCanStart(): void {
    if (this.runtimeShutdownRequested) {
      throw new Error('Runtime host is shutting down.');
    }
  }

  private runRuntimeHostControl(
    action: RuntimeHostControlAction | 'repair' | 'resume',
    operation: () => Promise<void>,
  ): Promise<void> {
    const existing = this.runtimeHostControlPromises.get(action);
    if (existing) return existing;

    const promise = this.runtimeHostControlMutex.runExclusive(operation);
    this.runtimeHostControlPromises.set(action, promise);
    void promise.then(
      () => {
        if (this.runtimeHostControlPromises.get(action) === promise) {
          this.runtimeHostControlPromises.delete(action);
        }
      },
      () => {
        if (this.runtimeHostControlPromises.get(action) === promise) {
          this.runtimeHostControlPromises.delete(action);
        }
      },
    );
    return promise;
  }

  /**
   * Post-condition check for runtime readiness. Returns true only when
   * the runtime is healthy, has a URL, is not in an error state, and
   * no update-required overlay is blocking. Use this instead of checking
   * individual fields to avoid the class of bugs where a stale URL
   * presence makes callers think the runtime is ready during version
   * mismatch or error states.
   */
  isRuntimeTrulyReady(): boolean {
    return (
      this.state.runtimeStatus === 'ready'
      && Boolean(this.localRuntimeUrl)
      && this.state.runtimeUrl === this.localRuntimeUrl
      && !this.desktopState.updateRequired
      && !this.state.runtimeError
    );
  }

  /* ─── Debug ─── */

  getDebugInfo(): DebugInfo {
    const workspaces = this.store.get('workspaces') ?? [];
    const localReady = this.state.runtimeStatus === 'ready' && Boolean(this.localRuntimeUrl);
    const workspaceSessions = workspaces.map((workspace) => {
      const runtimeUrl = this.workspaceRuntimeUrls.get(workspace.id)
        ?? (isRemoteWorkspace(workspace) ? null : this.localRuntimeUrl);
      return {
        workspaceId: workspace.id,
        kind: workspace.kind,
        runtimeUrl,
        connected: Boolean(runtimeUrl) && (isRemoteWorkspace(workspace) || localReady),
        label: workspace.label,
        workspacePath: isRemoteWorkspace(workspace) ? workspace.remoteRoot : workspace.workspaceRoot,
      };
    });

    return {
      runtime: {
        phase: this.lifecyclePhase,
        runtimeUrl: this.localRuntimeUrl,
        runtimeStatus: this.state.runtimeStatus,
        runtimeError: this.state.runtimeError,
        runtimeErrorCode: this.lastRuntimeStartupErrorCode,
      },
      workspaceSessions,
      chatStates: [],
      stream: {
        activeStreamKeys: [],
        socketConnections: this.localRuntimeUrl
          ? [{ runtimeUrl: this.localRuntimeUrl, connected: this.state.runtimeStatus === 'ready' }]
          : [],
      },
      user: this.state.user ? { id: this.state.user.id ?? '', username: this.state.user.username ?? '' } : null,
      mcpServers: this.state.mcpServers,
      ipcLog: [],
      runtimeLog: this.ws.getRuntimeLog(),
    };
  }

  /* ─── Utils ─── */

  private log(level: 'info' | 'warn' | 'error' | 'debug', message: string): void {
    // electron-log already echoes to the console in development, and the
    // level is in the line's own prefix.
    log[level](`[orchestrator] ${message}`);
  }
}
