import { useMemo, useSyncExternalStore } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useWorkspaceRuntimeUrls, useUser } from '@/providers/host-state-provider';
import { getElectronAPI, type RemoteHostWithStatus } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import { desktopStreamRegistry } from '@/lib/desktop-stream-manager';
import { useDebouncedValue } from '@tanstack/react-pacer';
import { chatSearchSources, fetchIndexedChats, type IndexedChatPage } from '../lib/indexed-chat-search';
import type { Query, UseQueryResult } from '@tanstack/react-query';

// While the Runtime is still indexing, an open palette refreshes its results
// for about a minute; a finished index (or an old Runtime) never polls.
const PENDING_REFRESH_MS = 3_000;
const PENDING_REFRESH_LIMIT = 20;
const EMPTY_HITS: IndexedChatPage['hits'] = [];

// Query's combine keeps its structurally shared result stable across renders.
function combineSearchHits(results: UseQueryResult<IndexedChatPage>[]): IndexedChatPage['hits'] {
  return results.flatMap(result => result.data?.hits ?? []);
}

function refreshWhileIndexing(query: Query<IndexedChatPage>): number | false {
  return (query.state.data?.pending ?? 0) > 0 && query.state.dataUpdateCount < PENDING_REFRESH_LIMIT
    ? PENDING_REFRESH_MS : false;
}

/** Query cached transcripts; index maintenance belongs to Runtime. */
export function useIndexedChatSearch(enabled: boolean, query: string) {
  const bindings = useWorkspaceRuntimeUrls();
  const user = useUser();
  const userKey = user?.id ?? user?.email ?? user?.open_id;
  const [debounced] = useDebouncedValue(query.trim(), { wait: 180 });
  const active = enabled && Boolean(userKey) && debounced.length > 0 && debounced.length <= 300;
  const workspaces = useQuery({
    queryKey: queryKeys.workspaces(), queryFn: () => getElectronAPI().listLocalWorkspaces(),
    enabled: active, staleTime: 30_000,
  });
  const remote = useQuery<RemoteHostWithStatus[]>({
    queryKey: queryKeys.remoteHosts(), queryFn: () => getElectronAPI().listRemoteHosts(),
    enabled: active, staleTime: 30_000,
  });
  const sources = useMemo(() => chatSearchSources(workspaces.data ?? [], remote.data ?? [], bindings),
    [workspaces.data, remote.data, bindings]);
  const generations = useSyncExternalStore(desktopStreamRegistry.subscribeEndpointChanges,
    () => sources.flatMap(source => source.workspaceIds.map(id => desktopStreamRegistry.getWorkspaceEndpointGeneration(id))).join(','));
  const results = useQueries({
    queries: sources.map(source => ({
      queryKey: ['indexed-chat-search', userKey, source.runtimeUrl, source.workspaceIds, generations, debounced],
      queryFn: () => fetchIndexedChats(source.runtimeUrl, source.workspaceIds, debounced),
      enabled: active, staleTime: 15_000, refetchOnMount: 'always' as const,
      refetchInterval: refreshWhileIndexing, gcTime: 60_000, retry: 1,
    })),
    combine: combineSearchHits,
  });
  const labels = useMemo(() => new Map([
    ...(workspaces.data ?? []).map(workspace => [workspace.id, workspace.label] as const),
    ...(remote.data ?? []).filter(host => host.connected).flatMap(host => host.workspaces.map(workspace => [workspace.id, workspace.label] as const)),
  ]), [workspaces.data, remote.data]);
  return {
    hits: active && debounced === query.trim() ? results : EMPTY_HITS, labels,
  };
}
