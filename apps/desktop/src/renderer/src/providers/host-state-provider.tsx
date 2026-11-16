/**
 * HostStateProvider — replaces Zustand store.
 *
 * Subscribes to Electron IPC messages from the main process and exposes
 * state via useSyncExternalStore hooks. This is the desktop equivalent
 * of the web client's context + TanStack Query approach.
 *
 * Components use selector hooks (useHostState, useRuntimeStatus, etc.)
 * instead of useViewStore.
 */

import React, { useSyncExternalStore, useCallback, type ReactNode } from 'react';
import {
  DEFAULT_EXPERIMENTAL_FEATURES,
  type ExperimentalFeatureId,
} from '@shared/experimental-features';
import type { UpdaterStatus } from '@shared/updater-types';
import type {
  ClientViewState,
  HostToUiMessage,
  UiToHostMessage,
} from 'zod-runtime-bindings/protocol';
import type { StructuredMessage } from 'zod-runtime-bindings/structured';
import { createEmptyClientViewState } from 'zod-runtime-bindings/protocol';
import {
  addRuntimeInterceptor,
  isRuntimeUnauthorizedError,
  isVersionIncompatibleError,
} from 'zod-runtime-bindings/api';
import { desktopStreamRegistry } from '../lib/desktop-stream-manager';
import { dispatchHostNavigation, subscribeHostNavigation, type NavigateListener } from '../lib/host-navigation';
import { isRequestForRuntime } from '../lib/runtime-request-scope';
import { getElectronAPI, type AuthFlowState, type DesktopExtendedState } from '../lib/rpc';
import { resolveWorkspaceRuntimeUrl } from '../lib/workspace-runtime-url';
import { InternalWorkspaceRuntimeContext } from '../lib/internal-workspace-runtime-context';
export { InternalWorkspaceRuntimeContext } from '../lib/internal-workspace-runtime-context';
import { reportIssue } from '@/features/issues/issue-store';
import { notificationCopy } from '@/features/notifications/notification-copy';
import { shouldTriggerSessionLogoutFromUnauthorized, registerSessionLogoutContext, markSessionEstablished, clearSessionEstablished } from '@/lib/auth-session-logout';

// ---------------------------------------------------------------------------
// Normalize helpers (ported from old store.ts)
// ---------------------------------------------------------------------------

function normalizeChatSummary(raw: unknown): ClientViewState['chat'] {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  const chatId = typeof c.chat_id === 'string' ? c.chat_id : null;
  if (!chatId) return null;
  return {
    chat_id: chatId,
    title: typeof c.title === 'string' ? c.title : null,
    status: typeof c.status === 'string' ? c.status : 'active',
    is_pinned: Boolean(c.is_pinned),
    metadata: c.metadata && typeof c.metadata === 'object' ? c.metadata as Record<string, unknown> : {},
    extra: c.extra && typeof c.extra === 'object' ? c.extra as Record<string, unknown> : {},
    model: typeof c.model === 'string' ? c.model : null,
    composer_preferences: c.composer_preferences && typeof c.composer_preferences === 'object'
      ? c.composer_preferences as ClientViewState['chat'] extends infer T ? T extends { composer_preferences: infer P } ? P : never : never
      : { mode: null, llm_id: null, extra_tool_server_ids: [], disabled_mcp_server_ids: [] },
    client_context: c.client_context && typeof c.client_context === 'object'
      ? c.client_context as any
      : undefined,
    scope: c.scope && typeof c.scope === 'object'
      ? c.scope as any
      : { kind: 'workspace' as const, workspace_root: null },
    tool_count: typeof c.tool_count === 'number' ? c.tool_count : 0,
    local_tools: Array.isArray(c.local_tools) ? c.local_tools as any[] : [],
    warnings: Array.isArray(c.warnings) ? c.warnings as string[] : [],
    cwd: typeof c.cwd === 'string' ? c.cwd : undefined,
    created_at: typeof c.created_at === 'string' ? c.created_at : undefined,
    updated_at: typeof c.updated_at === 'string' ? c.updated_at : undefined,
  };
}

function normalizeViewState(raw: Partial<ClientViewState> | null | undefined): ClientViewState {
  const defaults = createEmptyClientViewState();
  const c = raw ?? {};
  const chat = normalizeChatSummary(c.chat);
  return {
    ...defaults,
    ...c,
    chat,
    workspaces: Array.isArray(c.workspaces) ? c.workspaces : defaults.workspaces,
    recentChats: Array.isArray(c.recentChats)
      ? c.recentChats.map(normalizeChatSummary).filter((x): x is NonNullable<typeof x> => x != null)
      : defaults.recentChats,
    pinnedChats: Array.isArray(c.pinnedChats)
      ? c.pinnedChats.map(normalizeChatSummary).filter((x): x is NonNullable<typeof x> => x != null)
      : defaults.pinnedChats,
    lines: Array.isArray(c.lines) ? c.lines : defaults.lines,
    messages: Array.isArray(c.messages) ? c.messages : defaults.messages,
    openChats: Array.isArray(c.openChats) ? c.openChats : defaults.openChats,
    streamingChatIds: Array.isArray(c.streamingChatIds) ? c.streamingChatIds : defaults.streamingChatIds,
    streamingChatKeys: Array.isArray(c.streamingChatKeys) ? c.streamingChatKeys : defaults.streamingChatKeys,
    disconnectedRemoteWorkspaceIds: Array.isArray(c.disconnectedRemoteWorkspaceIds)
      ? c.disconnectedRemoteWorkspaceIds
      : defaults.disconnectedRemoteWorkspaceIds,
    workspaceRuntimeUrls:
      c.workspaceRuntimeUrls && typeof c.workspaceRuntimeUrls === 'object'
        ? c.workspaceRuntimeUrls as ClientViewState['workspaceRuntimeUrls']
        : defaults.workspaceRuntimeUrls,
  };
}

// ---------------------------------------------------------------------------
// Singleton state manager
// ---------------------------------------------------------------------------

class HostStateManager {
  private state: ClientViewState;
  private readonly listeners = new Set<() => void>();

  constructor() {
    this.state = {
      ...createEmptyClientViewState(),
      lines: [{ id: 'boot-0', kind: 'status', text: 'Waiting for workspace…' }],
    };
  }

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  };

  getSnapshot = (): ClientViewState => this.state;

  applyMessage(msg: HostToUiMessage): void {
    if (msg.type === 'runtimeConnection') {
      desktopStreamRegistry.configureLocalRuntimeConnection(msg.runtimeUrl, msg.transportToken);
      return;
    } else if (msg.type === 'initState') {
      const prevUser = this.state.user?.id ?? null;
      this.state = normalizeViewState(msg.state);
      const nextUser = this.state.user?.id ?? null;
      if (nextUser && nextUser !== prevUser) markSessionEstablished();
      if (!nextUser && prevUser) clearSessionEstablished();
    } else if (msg.type === 'statePatch') {
      const prevUser = this.state.user?.id ?? null;
      this.state = normalizeViewState({ ...this.state, ...msg.patch });
      const nextUser = this.state.user?.id ?? null;
      if (nextUser && nextUser !== prevUser) markSessionEstablished();
      if (!nextUser && prevUser) clearSessionEstablished();
    } else if (msg.type === 'streamEvent') {
      this.state = normalizeViewState({ ...this.state, lines: msg.lines });
    } else if (msg.type === 'messageUpdate') {
      const existing = Array.isArray(this.state.messages) ? this.state.messages : [];
      const idx = existing.findIndex((m) => m.id === msg.message.id);
      const nextMessages = idx >= 0
        ? existing.map((m, i) => (i === idx ? msg.message : m))
        : [...existing, msg.message];
      this.state = normalizeViewState({ ...this.state, messages: nextMessages });
    } else if (msg.type === 'remoteWorkspaceDisconnected') {
      const nextIds = Array.from(new Set([
        ...this.state.disconnectedRemoteWorkspaceIds,
        msg.workspaceId,
      ]));
      const nextRuntimeUrls = {
        ...this.state.workspaceRuntimeUrls,
        [msg.workspaceId]: null,
      };
      this.state = normalizeViewState({
        ...this.state,
        disconnectedRemoteWorkspaceIds: nextIds,
        workspaceRuntimeUrls: nextRuntimeUrls,
      });
    } else if (msg.type === 'navigate') {
      // Routing decisions are made in the main process. Fan out to anyone
      // who registered via subscribeNavigate (typically the router).
      dispatchHostNavigation(msg.to, msg.reason);
      // No state mutation — return early so we skip the listener notification.
      return;
    } else if (msg.type === 'error') {
      void reportIssue({
        dedupeKey: 'runtime:host-message-error',
        source: 'runtime',
        severity: 'error',
        title: notificationCopy.runtime.issueTitle,
        message: msg.message,
        details: {
          diagnosticOnly: true,
          channel: 'host-message',
        },
        presentation: { surface: 'diagnostic' },
        retryable: true,
        actions: [
          { id: 'runtime.restart', label: notificationCopy.runtime.restartRuntime },
          { id: 'diagnostics.copy', label: notificationCopy.runtime.copyDiagnostics },
        ],
      });
    }
    // Notify all subscribers
    this.listeners.forEach((cb) => cb());
  }
}

// Global singleton — lives for the lifetime of the renderer process
const manager = new HostStateManager();

// ---------------------------------------------------------------------------
// Navigate fan-out — subscribers (typically the router) register a callback
// that fires whenever the main process emits a `navigate` HostToUiMessage.
// Lives at module scope so the singleton IPC subscription can dispatch
// without coupling to any particular React tree.
// ---------------------------------------------------------------------------

export function subscribeNavigate(listener: NavigateListener): () => void {
  return subscribeHostNavigation(listener);
}

// ---------------------------------------------------------------------------
// Desktop-specific extended state (lifecycle phase, SSH availability)
// ---------------------------------------------------------------------------

function shallowEqualObject<T extends object>(left: T, right: T): boolean {
  const keys = Object.keys(left) as Array<keyof T>;
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.is(left[key], right[key]));
}

class DesktopStateManager {
  private state: DesktopExtendedState = {
    lifecyclePhase: 'uninitialized',
    experimentalFeatures: { ...DEFAULT_EXPERIMENTAL_FEATURES },
    customLlmProvidersSupported: false,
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
    webClientUrl: null,
    runtimeSetupProgress: { phase: 'idle', message: '', updatedAt: 0 },
  };
  private readonly listeners = new Set<() => void>();

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  };

  getSnapshot = (): DesktopExtendedState => this.state;

  update(next: DesktopExtendedState): void {
    const nextAuthFlow = next.authFlow ?? this.state.authFlow;
    const nextRuntimeSetupProgress = next.runtimeSetupProgress ?? this.state.runtimeSetupProgress;
    const nextExperimentalFeatures = next.experimentalFeatures ?? this.state.experimentalFeatures;
    const candidate: DesktopExtendedState = {
      ...this.state,
      ...next,
      experimentalFeatures: shallowEqualObject(
        this.state.experimentalFeatures,
        nextExperimentalFeatures,
      )
        ? this.state.experimentalFeatures
        : nextExperimentalFeatures,
      authFlow: shallowEqualObject(this.state.authFlow, nextAuthFlow)
        ? this.state.authFlow
        : nextAuthFlow,
      runtimeSetupProgress: shallowEqualObject(this.state.runtimeSetupProgress, nextRuntimeSetupProgress)
        ? this.state.runtimeSetupProgress
        : nextRuntimeSetupProgress,
    };

    const keys = Object.keys(candidate) as Array<keyof DesktopExtendedState>;
    if (keys.every((key) => Object.is(this.state[key], candidate[key]))) return;

    this.state = candidate;
    this.listeners.forEach((cb) => cb());
  }
}

const desktopManager = new DesktopStateManager();

// ---------------------------------------------------------------------------
// Updater state manager (download progress, errors, availability)
// ---------------------------------------------------------------------------

export type UpdaterState = {
  status: UpdaterStatus;
  version: string | null;
  percent: number | null;
  error: string | null;
  userInitiated: boolean;
};

class UpdaterStateManager {
  private state: UpdaterState = {
    status: 'idle',
    version: null,
    percent: null,
    error: null,
    userInitiated: false,
  };
  private readonly listeners = new Set<() => void>();

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  };

  getSnapshot = (): UpdaterState => this.state;

  update(next: Partial<UpdaterState>): void {
    this.state = { ...this.state, ...next };
    this.listeners.forEach((cb) => cb());
  }
}

const updaterManager = new UpdaterStateManager();
let updateVisibilityTimer: number | null = null;

function clearUpdateVisibilityTimer(): void {
  if (!updateVisibilityTimer) return;
  window.clearTimeout(updateVisibilityTimer);
  updateVisibilityTimer = null;
}

function scheduleUpdateVisibilityReset(): void {
  clearUpdateVisibilityTimer();
  updateVisibilityTimer = window.setTimeout(() => {
    const snapshot = updaterManager.getSnapshot();
    if (snapshot.status === 'not_available' && snapshot.userInitiated) {
      updaterManager.update({ status: 'idle', userInitiated: false });
    }
  }, 5_000);
}

// ---------------------------------------------------------------------------
// Module-level IPC subscription — matches singleton lifetime, no React lifecycle
// ---------------------------------------------------------------------------

(() => {
  const api = getElectronAPI();
  api.onHostMessage((msg: unknown) => {
    manager.applyMessage(msg as HostToUiMessage);
  });
  api.onDesktopState((state: DesktopExtendedState) => {
    desktopManager.update(state);
  });

  // Updater IPC — track update availability, download progress, and errors
  api.onUpdaterChecking?.((info) => {
    clearUpdateVisibilityTimer();
    updaterManager.update({
      status: 'checking',
      error: null,
      userInitiated: Boolean(info.userInitiated),
    });
  });
  api.onUpdaterAvailable?.((info) => {
    clearUpdateVisibilityTimer();
    updaterManager.update({
      status: 'available',
      version: info.version,
      percent: null,
      error: null,
      userInitiated: Boolean(info.userInitiated),
    });
  });
  api.onUpdaterInstalling?.((info) => {
    clearUpdateVisibilityTimer();
    const percent = typeof info.percent === 'number' ? Math.round(info.percent) : null;
    const userInitiated = info.userInitiated == null
      ? updaterManager.getSnapshot().userInitiated
      : Boolean(info.userInitiated);
    updaterManager.update({
      status: percent != null && percent >= 100 ? 'ready' : 'downloading',
      version: info.version,
      percent,
      error: null,
      userInitiated,
    });
  });
  api.onUpdaterError?.((info) => {
    clearUpdateVisibilityTimer();
    updaterManager.update({
      status: 'error',
      error: info.message,
      userInitiated: Boolean(info.userInitiated),
    });
  });
  api.onUpdaterNotAvailable?.((info) => {
    const userInitiated = Boolean(info.userInitiated);
    updaterManager.update({
      status: 'not_available',
      userInitiated,
    });
    if (userInitiated) scheduleUpdateVisibilityReset();
  });
  api.onUpdaterReset?.(() => {
    clearUpdateVisibilityTimer();
    updaterManager.update({
      status: 'idle',
      version: null,
      percent: null,
      error: null,
      userInitiated: false,
    });
  });

  // Runtime API interceptor — catches version-mismatch errors from ANY
  // renderer-side API call. Main owns compatibility routing so packaged local
  // mismatches can self-repair before any update-required blocker appears.
  //
  // Also detects unauthenticated runtime responses (401) and triggers
  // a navigate to /login. Without this hook, the renderer would surface
  // a generic API error instead of routing the user to re-authenticate.
  const runtimeInterceptor: Parameters<typeof addRuntimeInterceptor>[0] = {
    onError(error, requestUrl) {
      if (!isRequestForRuntime(requestUrl, manager.getSnapshot().runtimeUrl)) {
        if (isVersionIncompatibleError(error) || isRuntimeUnauthorizedError(error)) {
          desktopStreamRegistry.reconnectRemoteRuntime(requestUrl);
        }
        return;
      }
      if (isVersionIncompatibleError(error)) {
        const message = error.message || notificationCopy.updates.outOfDate;
        // Main owns compatibility blocker routing so packaged local mismatches
        // can repair the bundled runtime before any user-facing blocker appears.
        api.reportVersionIncompatible(message);
        return;
      }
      // Only typed session-invalidating 401s warrant verification. Main owns
      // the authoritative whoami check and redirects after confirmed expiry;
      // feature/provider 401s and all 403s remain scoped to their request.
      if (
        isRuntimeUnauthorizedError(error)
        && shouldTriggerSessionLogoutFromUnauthorized(error, requestUrl)
      ) {
        // Main confirms the local app-runtime session before applying logout
        // side-effects, so feature/provider 401s cannot clear Desktop auth.
        api.sendMessage({ type: 'verifyAuth' });
      }
    },
  };
  addRuntimeInterceptor(runtimeInterceptor);

  registerSessionLogoutContext(() => ({
    authFlow: desktopManager.getSnapshot().authFlow,
    hasUser: Boolean(manager.getSnapshot().user),
    lifecyclePhase: desktopManager.getSnapshot().lifecyclePhase,
  }));

  // Signal to host that renderer is ready
  api.sendMessage({ type: 'ready' });
})();

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/** Select a slice of host state. Re-renders only when the selected value changes. */
export function useHostState<T>(selector: (s: ClientViewState) => T): T {
  return useSyncExternalStore(
    manager.subscribe,
    useCallback(() => selector(manager.getSnapshot()), [selector]),
  );
}

// Convenience selectors — stable references so components don't need inline selectors
const selectRuntimeStatus = (s: ClientViewState) => s.runtimeStatus;
const selectRuntimeUrl = (s: ClientViewState) => s.runtimeUrl;
const selectRuntimeError = (s: ClientViewState) => s.runtimeError;
const selectActiveWorkspaceId = (s: ClientViewState) => s.activeWorkspaceId;
const selectActiveWorkspaceKind = (s: ClientViewState) => s.activeWorkspaceKind;
const selectWorkspaceRuntimeUrls = (s: ClientViewState) => s.workspaceRuntimeUrls;
const selectDisconnectedRemoteWorkspaceIds = (s: ClientViewState) => s.disconnectedRemoteWorkspaceIds;
const selectUser = (s: ClientViewState) => s.user;
const selectWorkspacePath = (s: ClientViewState) => s.workspacePath;
const selectWorkspaceLabel = (s: ClientViewState) => s.workspaceLabel;
const selectWorkspaces = (s: ClientViewState) => s.workspaces;
const selectChat = (s: ClientViewState) => s.chat;
const selectActiveChatId = (s: ClientViewState) => s.activeChatId;
const selectMessages = (s: ClientViewState) => s.messages;
const selectLines = (s: ClientViewState) => s.lines;
const selectStreamingMessageId = (s: ClientViewState) => s.streamingMessageId;
const selectStreamingChatIds = (s: ClientViewState) => s.streamingChatIds;
const selectStreamingChatKeys = (s: ClientViewState) => s.streamingChatKeys;
const selectOpenChats = (s: ClientViewState) => s.openChats;
const selectRecentChats = (s: ClientViewState) => s.recentChats;
const selectPinnedChats = (s: ClientViewState) => s.pinnedChats;
const selectResolved = (s: ClientViewState) => s.resolved;
const selectLlms = (s: ClientViewState) => s.llms;
const selectMcpServers = (s: ClientViewState) => s.mcpServers;
const selectNotice = (s: ClientViewState) => s.notice;
const selectIsBusy = (s: ClientViewState) => s.isBusy;
const selectVariantsByMessageId = (s: ClientViewState) => s.variantsByMessageId;
const selectAll = (s: ClientViewState) => s;
const selectLifecycle = (s: ClientViewState) => s.lifecycle;

/**
 * Canonical lifecycle selector — branch on `lifecycle.phase` when you need
 * a discriminated union of all possible states.
 *
 * The flat-field hooks below ({@link useRuntimeStatus}, {@link useRuntimeUrl},
 * {@link useRuntimeError}) are convenience projections of the same canonical
 * state. They're guaranteed consistent — the orchestrator's `deriveLifecycle`
 * computes both from one state machine. Use whichever fits the call site;
 * the values agree by construction.
 */
export const useAppLifecycle = () => useHostState(selectLifecycle);

/** Projection of `lifecycle.phase` — `'ready'` / `'starting'` / `'error'`. */
export const useRuntimeStatus = () => useHostState(selectRuntimeStatus);
/** Local app runtime URL, set iff `lifecycle.phase === 'ready'`. */
export const useRuntimeUrl = () => useHostState(selectRuntimeUrl);
/** Explicit local or SSH runtime binding for workspace-scoped operations. */
export function useRuntimeUrlForWorkspace(workspaceId: string | null | undefined): string | null {
  const internal = React.useContext(InternalWorkspaceRuntimeContext);
  const registered = useHostState(useCallback((s) => resolveWorkspaceRuntimeUrl({
    workspaceId,
    appRuntimeUrl: s.runtimeUrl,
    workspaceRuntimeUrls: s.workspaceRuntimeUrls,
  }), [workspaceId]));
  return internal && internal.workspaceId === workspaceId
    ? internal.isCurrent() ? internal.runtimeUrl : null
    : registered;
}
/** Set iff `lifecycle.phase === 'error'`. */
export const useRuntimeError = () => useHostState(selectRuntimeError);
export const useActiveWorkspaceId = () => useHostState(selectActiveWorkspaceId);
export const useActiveWorkspaceKind = () => useHostState(selectActiveWorkspaceKind);
export const useWorkspaceRuntimeUrls = () => useHostState(selectWorkspaceRuntimeUrls);
export const useDisconnectedRemoteWorkspaceIds = () => useHostState(selectDisconnectedRemoteWorkspaceIds);
export const useUser = () => useHostState(selectUser);
export const useWorkspacePath = () => useHostState(selectWorkspacePath);
export const useWorkspaceLabel = () => useHostState(selectWorkspaceLabel);
/** @deprecated Use useWorkspaces from @/features/workspace/hooks/use-workspaces (React Query) instead. */
export const useHostWorkspaces = () => useHostState(selectWorkspaces);
export const useChat = () => useHostState(selectChat);
export const useActiveChatId = () => useHostState(selectActiveChatId);
export const useMessages = () => useHostState(selectMessages);
export const useLines = () => useHostState(selectLines);
export const useStreamingMessageId = () => useHostState(selectStreamingMessageId);
export const useStreamingChatIds = () => useHostState(selectStreamingChatIds);
export const useStreamingChatKeys = () => useHostState(selectStreamingChatKeys);
export const useOpenChats = () => useHostState(selectOpenChats);
export const useRecentChats = () => useHostState(selectRecentChats);
export const usePinnedChats = () => useHostState(selectPinnedChats);
export const useResolved = () => useHostState(selectResolved);
export const useLlmsState = () => useHostState(selectLlms);
export const useMcpServersState = () => useHostState(selectMcpServers);
export const useNotice = () => useHostState(selectNotice);
export const useIsBusy = () => useHostState(selectIsBusy);
export const useVariantsByMessageId = () => useHostState(selectVariantsByMessageId);
/** Full view state — prefer specific selectors to avoid unnecessary re-renders. */
export const useFullHostState = () => useHostState(selectAll);

// Desktop-specific hooks
function useDesktopState<T>(selector: (s: DesktopExtendedState) => T): T {
  return useSyncExternalStore(
    desktopManager.subscribe,
    useCallback(() => selector(desktopManager.getSnapshot()), [selector]),
  );
}
const selectCustomLlmProvidersSupported = (s: DesktopExtendedState) => s.customLlmProvidersSupported === true;
export const useCustomLlmProvidersSupported = () => useDesktopState(selectCustomLlmProvidersSupported);

const selectLifecyclePhase = (s: DesktopExtendedState) => s.lifecyclePhase;
const selectSshAvailable = (s: DesktopExtendedState) => s.sshAvailable;
const selectIsFullScreen = (s: DesktopExtendedState) => s.isFullScreen;
const selectGatewayReachable = (s: DesktopExtendedState) => s.gatewayReachable;
const selectConnectivityStatus = (s: DesktopExtendedState) => s.connectivity;
const selectUpdateRequired = (s: DesktopExtendedState) => s.updateRequired;
const selectAuthFlow = (s: DesktopExtendedState) => s.authFlow;
const selectWebClientUrl = (s: DesktopExtendedState) => s.webClientUrl;
const selectRuntimeSupervisorStatus = (s: DesktopExtendedState) => s.runtimeSupervisorStatus;
const selectRuntimeLastIssue = (s: DesktopExtendedState) => s.runtimeLastIssue;
const selectRuntimeSetupProgress = (s: DesktopExtendedState) => s.runtimeSetupProgress;

export const useAppLifecyclePhase = () => useDesktopState(selectLifecyclePhase);
export const useSshAvailable = () => useDesktopState(selectSshAvailable);
export const useExperimentalFeature = (id: ExperimentalFeatureId) => useDesktopState(
  useCallback((state: DesktopExtendedState) => state.experimentalFeatures[id], [id]),
);
export const useIsFullScreen = () => useDesktopState(selectIsFullScreen);
export const useGatewayReachable = () => useDesktopState(selectGatewayReachable);
export const useConnectivityStatus = () => useDesktopState(selectConnectivityStatus);
export const useUpdateRequired = () => useDesktopState(selectUpdateRequired);
/** Host-owned auth flow state — source of truth for login progress/errors. */
export const useAuthFlow = (): AuthFlowState => useDesktopState(selectAuthFlow);
export const useWebClientUrl = () => useDesktopState(selectWebClientUrl);
export const useRuntimeSupervisorStatus = () => useDesktopState(selectRuntimeSupervisorStatus);
export const useRuntimeLastIssue = () => useDesktopState(selectRuntimeLastIssue);
export const useRuntimeSetupProgress = () => useDesktopState(selectRuntimeSetupProgress);

// Updater hooks
function useUpdaterState<T>(selector: (s: UpdaterState) => T): T {
  return useSyncExternalStore(
    updaterManager.subscribe,
    useCallback(() => selector(updaterManager.getSnapshot()), [selector]),
  );
}
const selectUpdaterStatus = (s: UpdaterState) => s.status;
const selectUpdaterVersion = (s: UpdaterState) => s.version;
const selectUpdaterPercent = (s: UpdaterState) => s.percent;
const selectUpdaterError = (s: UpdaterState) => s.error;
const selectUpdaterAll = (s: UpdaterState) => s;

export const useUpdaterStatus = () => useUpdaterState(selectUpdaterStatus);
export const useUpdaterVersion = () => useUpdaterState(selectUpdaterVersion);
export const useUpdaterPercent = () => useUpdaterState(selectUpdaterPercent);
export const useUpdaterError = () => useUpdaterState(selectUpdaterError);
export const useUpdaterSnapshot = () => useUpdaterState(selectUpdaterAll);

// ---------------------------------------------------------------------------
// Non-hook accessor (for router beforeLoad guards, etc.)
// ---------------------------------------------------------------------------

/** Read the current snapshot outside of React. NOT reactive — use hooks in components. */
export function getHostStateSnapshot(): ClientViewState {
  return manager.getSnapshot();
}

// ---------------------------------------------------------------------------
// postMessage (unchanged from old store)
// ---------------------------------------------------------------------------

export function postMessage(message: UiToHostMessage): void {
  getElectronAPI().sendMessage(message);
}

// ---------------------------------------------------------------------------
// Provider component
// ---------------------------------------------------------------------------

export function HostStateProvider({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
