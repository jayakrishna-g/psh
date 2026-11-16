import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { DEFAULT_SPACE_THEME, LOCAL_SPACE_DEFAULT_NAME, LOCAL_SPACE_ID, SPACE_COLORS, type ForceRestartSpaceRequest, type SpacePreferences, type SpaceSummary, type SpacesSnapshot } from '@shared/space-types';
import { desktopStreamRegistry } from '@/lib/desktop-stream-manager';
import { changedSpaceWorkspaceIds, refreshChangedSpaceProjects } from '@/lib/moved-workspaces';
import { queryKeys } from '@/lib/query-keys';
import { getElectronAPI } from '@/lib/rpc';
import { getHostStateSnapshot, useUser, useRuntimeError, useRuntimeStatus, useRuntimeUrl } from './host-state-provider';

type ActiveSpaceContextValue = {
  snapshot: SpacesSnapshot;
  activeSpace: SpaceSummary;
  spaces: SpaceSummary[];
  runtimeUrl: string | null;
  isReady: boolean;
  isLoading: boolean;
  loadError: Error | null;
  reloadSpaces: () => Promise<void>;
  activatingSpaceId: string | null;
  activationError: string | null;
  activateSpace: (spaceId: string, force?: boolean) => Promise<SpaceSummary | null>;
  connectSpace: (spaceId: string) => Promise<void>;
  forceRestartSpace: (request: ForceRestartSpaceRequest) => Promise<void>;
  updateSpacePreferences: (spaceId: string, preferences: SpacePreferences) => Promise<void>;
};

const FALLBACK_LOCAL_SPACE: SpaceSummary = {
  id: LOCAL_SPACE_ID,
  name: LOCAL_SPACE_DEFAULT_NAME,
  icon: 'monitor',
  color: SPACE_COLORS[0],
  kind: 'local',
  isActive: true,
  status: 'idle',
  connected: false,
  runtimeUrl: null,
  runtimeTransportToken: null,
  generation: 0,
  hostId: null,
  workspaceIds: [],
  lastActiveWorkspaceId: null,
  error: null,
  failure: null,
  connection: null,
};

const ActiveSpaceContext = createContext<ActiveSpaceContextValue | null>(null);

export function SpaceProvider({ children }: { children: ReactNode }) {
  const accountId = useUser()?.id ?? null;
  const client = useQueryClient();
  const [cacheEpoch, setCacheEpoch] = useState(0);
  useLayoutEffect(() => client.getQueryCache().subscribe(event => {
    // Session cleanup can remove a query after its new observer was created
    // during render. Rebind instead of leaving that observer on an orphaned key.
    // The account is read from host state, which that render already saw: the
    // cleanup runs in a child's layout effect, before this component's effects.
    if (event.type === 'removed' && event.query.queryKey[0] === 'spaces'
      && event.query.queryKey[1] === (getHostStateSnapshot().user?.id ?? null)) setCacheEpoch(epoch => epoch + 1);
  }), [client]);
  // A render lets useQuery rebind its observer to the replacement cache entry;
  // the epoch prop makes that render happen past the compiler's memoization.
  // Do not remount the application: routes and editor state have their own owners.
  return <AccountSpaceProvider accountId={accountId} cacheEpoch={cacheEpoch}>{children}</AccountSpaceProvider>;
}

// Not compiled: `lifetime` is mutated outside render and `lifetime.verified` is
// read during it; compiled, `isReady` could stay stale after an equal refetch.
function AccountSpaceProvider({ children, accountId }: { children: ReactNode; accountId: string | null; cacheEpoch: number }) {
  const queryClient = useQueryClient();
  const spaceKey = useMemo(() => queryKeys.accountSpaces(accountId), [accountId]);
  const lifetime = useMemo(() => ({ mounted: true, verified: false }), [accountId]);
  const ownsSession = useCallback(() => lifetime.mounted && !!accountId && getHostStateSnapshot().user?.id === accountId, [accountId, lifetime]);
  const localRuntimeUrl = useRuntimeUrl();
  const localRuntimeStatus = useRuntimeStatus();
  const localRuntimeError = useRuntimeError();
  const [activatingSpaceId, setActivatingSpaceId] = useState<string | null>(null);
  const [activationError, setActivationError] = useState<string | null>(null);
  const activationSequence = useRef(0);
  const snapshotRevision = useRef(0);
  useLayoutEffect(() => {
    lifetime.mounted = true;
    activationSequence.current++;
    setActivatingSpaceId(null);
    setActivationError(null);
    return () => { lifetime.mounted = false; activationSequence.current++; };
  }, [lifetime]);
  const { data, isFetching, error: loadError, refetch } = useQuery({
    queryKey: spaceKey,
    enabled: !!accountId,
    queryFn: async ({ signal }) => {
      // The window's colours left the preferences for T3 Code's theme model;
      // a local Space still awaiting the old accent handoff takes the default.
      const snapshot = await getElectronAPI().listSpaces(accountId
        ? { accountId, localAccent: DEFAULT_SPACE_THEME.color, localSurface: DEFAULT_SPACE_THEME.surface }
        : undefined);
      signal.throwIfAborted();
      if (!ownsSession()) throw new Error('Space account changed.');
      // Query structural sharing can retain an equal old object. Verification
      // belongs to this completed IPC read, not the response object's identity.
      lifetime.verified = true;
      return snapshot;
    },
    // Returning to an account needs a fresh IPC projection, not its old cache.
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
    refetchOnMount: 'always',
  });
  const isReady = data !== undefined && lifetime.verified;
  const reloadSpaces = useCallback(async () => {
    // All retry controls share the same request, including two clicks before
    // React can render the pending state. A pushed snapshot may supersede it.
    await refetch({ cancelRefetch: false });
  }, [refetch]);

  useEffect(() => getElectronAPI().onSpacesChanged((snapshot) => {
    if (!ownsSession()) return;
    lifetime.verified = true;
    snapshotRevision.current += 1;
    void queryClient.cancelQueries({ queryKey: spaceKey });
    const changed = changedSpaceWorkspaceIds(queryClient.getQueryData<SpacesSnapshot>(spaceKey), snapshot);
    queryClient.setQueryData(spaceKey, snapshot);
    void refreshChangedSpaceProjects(queryClient, changed);
  }), [lifetime, ownsSession, queryClient, spaceKey]);

  // The local Space's default name reads in the UI language ("This computer",
  // "本机"); a name the user gave it reads as given.
  const { t } = useTranslation('sidebar');
  const localDefaultName = t('space_local_default_name');
  const localName = useCallback((name: string) => (
    name === LOCAL_SPACE_DEFAULT_NAME ? localDefaultName : name
  ), [localDefaultName]);
  const fallbackLocalSpace = useMemo(
    () => ({ ...FALLBACK_LOCAL_SPACE, name: localDefaultName }),
    [localDefaultName],
  );

  // The local placeholder is layout data, not a verified machine selection.
  // Until main supplies the saved active Space, expose no Runtime capability.
  const snapshot = useMemo<SpacesSnapshot>(() => data && isReady ? ({
    activeSpaceId: data.activeSpaceId,
    spaces: data.spaces.map((space) => {
      if (space.kind !== 'local') return space;
      // Host state can revoke a capability, but cannot resurrect an older Space
      // generation while its replacement snapshot is crossing the IPC boundary.
      const connected = space.connected && localRuntimeStatus === 'ready'
        && Boolean(space.runtimeUrl) && space.runtimeUrl === localRuntimeUrl && !localRuntimeError;
      return {
        ...space,
        name: localName(space.name),
        connected,
        runtimeUrl: connected ? localRuntimeUrl : null,
        status: localRuntimeStatus === 'error' ? 'runtime_failed'
          : localRuntimeStatus === 'starting' || localRuntimeStatus === 'updating' ? 'connecting'
            : connected ? 'connected' : space.connected ? 'idle' : space.status,
        error: localRuntimeError ?? space.error,
      };
    }),
  }) : { activeSpaceId: LOCAL_SPACE_ID, spaces: [fallbackLocalSpace] },
  [data, fallbackLocalSpace, isReady, localName, localRuntimeError, localRuntimeStatus, localRuntimeUrl]);

  const activeSpace = snapshot.spaces.find((space) => space.id === snapshot.activeSpaceId)
    ?? snapshot.spaces[0]
    ?? fallbackLocalSpace;

  const activateSpace = useCallback(async (spaceId: string, force = false) => {
    if (!isReady || !ownsSession()) return null;
    // Read the cache, not the render closure: two selections can arrive before
    // React renders the optimistic first selection.
    const current = queryClient.getQueryData<SpacesSnapshot>(spaceKey);
    if (!current) return null;
    const selected = current.spaces.find((space) => space.id === spaceId);
    if (!force && spaceId === current.activeSpaceId && selected?.connected) return selected;
    const sequence = ++activationSequence.current;
    void queryClient.cancelQueries({ queryKey: spaceKey });
    setActivatingSpaceId(spaceId);
    setActivationError(null);
    queryClient.setQueryData<SpacesSnapshot>(spaceKey, (current) => {
      const source = current ?? snapshot;
      return {
        activeSpaceId: spaceId,
        spaces: source.spaces.map((space) => ({ ...space, isActive: space.id === spaceId })),
      };
    });
    try {
      const revision = snapshotRevision.current;
      const result = await getElectronAPI().activateSpace(spaceId);
      if (!ownsSession()) return null;
      if (result.endpoint) desktopStreamRegistry.updateHostEndpoint(result.endpoint);
      if (sequence !== activationSequence.current || !result.activated) return null;
      // Main can publish a newer endpoint/host state while this IPC response
      // is in flight. The response must not replace that newer projection.
      if (revision === snapshotRevision.current) queryClient.setQueryData(spaceKey, result.snapshot);
      // Machine readiness must not wait for project inventories. Their own
      // queries retain loading/error state and can refresh in the background.
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
      ]);
      if (sequence !== activationSequence.current) return null;
      const latest = queryClient.getQueryData<SpacesSnapshot>(spaceKey) ?? result.snapshot;
      const activated = latest.spaces.find((space) => space.id === spaceId);
      if (!activated) throw new Error(`Activated Space ${spaceId} was not returned.`);
      return activated;
    } catch (error) {
      if (!ownsSession()) return null;
      if (sequence !== activationSequence.current) return null;
      setActivationError(error instanceof Error ? error.message : String(error));
      // Main persists the requested Space before connecting and emits its
      // failure state. Refresh that authoritative state; never fall back local.
      await queryClient.invalidateQueries({ queryKey: spaceKey });
      throw error;
    } finally {
      if (sequence === activationSequence.current) setActivatingSpaceId(null);
    }
  }, [isReady, ownsSession, queryClient, snapshot, spaceKey]);

  const updateSpacePreferences = useCallback(async (spaceId: string, preferences: SpacePreferences) => {
    if (!queryClient.getQueryData<SpacesSnapshot>(spaceKey)) throw new Error('Spaces have not loaded yet.');
    await getElectronAPI().updateSpacePreferences(spaceId, preferences);
    if (!ownsSession()) return;
    // The pushed snapshot owns selection; never overwrite it with an older save response.
    await queryClient.invalidateQueries({ queryKey: spaceKey });
  }, [ownsSession, queryClient, spaceKey]);

  const connectSpace = useCallback(async (spaceId: string) => {
    if (!queryClient.getQueryData<SpacesSnapshot>(spaceKey)) throw new Error('Spaces have not loaded yet.');
    try {
      const endpoint = await getElectronAPI().connectSpace(spaceId);
      if (ownsSession() && endpoint) desktopStreamRegistry.updateHostEndpoint(endpoint);
    } finally {
      // A retry never applies an old selection snapshot or navigates. Main's
      // current projection owns selection, including during a slow reconnect.
      if (ownsSession()) await Promise.all([
        queryClient.invalidateQueries({ queryKey: spaceKey }),
        queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() }),
      ]);
    }
  }, [ownsSession, queryClient, spaceKey]);

  const forceRestartSpace = useCallback(async (request: ForceRestartSpaceRequest) => {
    const target = queryClient.getQueryData<SpacesSnapshot>(spaceKey)?.spaces.find(space => space.id === request.spaceId);
    if (getHostStateSnapshot().user?.id !== request.accountId || !target || target.connected
      || target.generation !== request.generation || !target.failure?.canForceStop) {
      throw new Error('Force stop confirmation is no longer current.');
    }
    if (target.failure.forceStopId !== request.forceStopId) throw new Error('The failed connection changed; confirm force stop again.');
    try {
      const endpoint = await getElectronAPI().forceRestartSpace(request);
      if (getHostStateSnapshot().user?.id !== request.accountId) throw new Error('Force stop account changed.');
      if (!endpoint) throw new Error('The remote runtime did not reconnect.');
      desktopStreamRegistry.updateHostEndpoint(endpoint);
    } finally {
      // Machine readiness never waits for project-list refreshes.
      if (getHostStateSnapshot().user?.id === request.accountId) void Promise.all([
        queryClient.invalidateQueries({ queryKey: spaceKey }),
        queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() }),
      ]);
    }
  }, [queryClient, spaceKey]);

  const value = useMemo<ActiveSpaceContextValue>(() => ({
    snapshot,
    activeSpace,
    spaces: isReady ? snapshot.spaces : [],
    runtimeUrl: activeSpace.runtimeUrl,
    isReady,
    isLoading: !isReady && isFetching,
    loadError: isReady ? null : loadError,
    reloadSpaces,
    activatingSpaceId,
    activationError,
    activateSpace,
    connectSpace,
    forceRestartSpace,
    updateSpacePreferences,
  }), [activateSpace, connectSpace, forceRestartSpace, activatingSpaceId, activationError, activeSpace, isReady, isFetching, loadError, reloadSpaces, snapshot, updateSpacePreferences]);

  return <ActiveSpaceContext.Provider value={value}>{children}</ActiveSpaceContext.Provider>;
}

export function useActiveSpace(): ActiveSpaceContextValue {
  const value = useContext(ActiveSpaceContext);
  if (!value) throw new Error('useActiveSpace must be used inside SpaceProvider.');
  return value;
}

export function useActiveSpaceRuntimeUrl(): string | null {
  return useActiveSpace().runtimeUrl;
}
