/**
 * React Query hook for fetching workspace chats with "load more" support.
 *
 * Each workspace and runtime endpoint gets its own cache key. Retaining the
 * Space's own last-known result keeps navigation stable across reconnects.
 * Previous data from another account, Space or project is never a placeholder.
 */

import { keepPreviousData, useQueries, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useCallback, useState, useSyncExternalStore } from 'react';
import type { ChatListSort } from 'cairnly-runtime-bindings/api';
import { queryKeys } from '@/lib/query-keys';
import { PAGINATION } from '@/lib/constants';
import { desktopStreamRegistry } from '@/lib/desktop-stream-manager';
import { workspaceChatCachePolicy } from '@/lib/workspace-chat-cache';
import { spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { fetchWorkspaceChats, fetchCrossProjectChats, type WorkspaceChatData, type CrossProjectChatData } from '../lib/fetch-workspace-chats';

export { fetchCrossProjectChats } from '../lib/fetch-workspace-chats';
export type { WorkspaceChatData, CrossProjectChatData } from '../lib/fetch-workspace-chats';

const PAGE_SIZE = PAGINATION.CHAT_PAGE_SIZE;

export function useWorkspaceChats(
  runtimeUrl: string | null,
  workspaceId: string | null,
  cacheKey: string,
  enabled: boolean,
  isRemote = false,
) {
  const [limit, setLimit] = useState<number>(PAGE_SIZE);
  const queryClient = useQueryClient();
  const { spaces } = useActiveSpace();
  const user = useUser();
  const accountId = user?.id ?? user?.email ?? user?.username ?? user?.open_id;
  // Resolve the owner of this project, not the current active Space: background
  // panes may legitimately still belong to another machine.
  const space = workspaceId ? spaces.find(candidate => candidate.workspaceIds.includes(workspaceId)) : undefined;
  const endpointGeneration = useSyncExternalStore(
    desktopStreamRegistry.subscribeEndpointChanges,
    () => workspaceId
      ? desktopStreamRegistry.getWorkspaceEndpointGeneration(workspaceId)
      : 0,
  );
  const cachePolicy = workspaceChatCachePolicy(isRemote);
  const isConnected = Boolean(accountId && workspaceId && runtimeUrl && space?.connected && runtimeUrl === space.runtimeUrl);
  const requestEnabled = enabled && isConnected;

  const query = useSpaceCachedQuery<WorkspaceChatData>({
    ...spaceCachedQueryOptions({
      queryClient,
      generation: space?.generation ?? endpointGeneration,
      scope: space && accountId && workspaceId ? { accountId, spaceId: space.id, resource: ['workspace-chats', workspaceId] } : null,
      queryKey: [...queryKeys.workspaceChats(runtimeUrl, cacheKey, endpointGeneration, limit), space?.generation ?? 0],
      queryFn: () => fetchWorkspaceChats(runtimeUrl!, workspaceId!, limit),
      enabled: requestEnabled,
    }),
    staleTime: cachePolicy.staleTime,
    gcTime: cachePolicy.gcTime,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });

  // Last-known rows are navigation, never permission to mutate or page against
  // a new endpoint. Re-enable those actions only after its own query succeeds.
  const readOnly = !requestEnabled || !query.isSuccess || query.isCachedData;
  const hasMore = !readOnly && Boolean(query.presentationData?.hasMore);
  const loadMore = useCallback(() => {
    if (hasMore && !query.isFetching) setLimit((prev) => prev + PAGE_SIZE);
  }, [hasMore, query.isFetching]);

  return {
    ...query,
    data: query.presentationData,
    isConnected,
    readOnly,
    loadMore,
    hasMore,
    isFetchingMore: query.isFetching && query.isCachedData,
  };
}

/** One runtime and the listed projects it serves, for the flat Projects list. */
export type CrossProjectChatSource = {
  runtimeUrl: string;
  /** Sorted, so the query key holds still while the projects reorder. */
  workspaceIds: string[];
  isRemote: boolean;
};

/**
 * The flat Projects list's chats: one query per runtime, each asking for its
 * projects' first `limit` chats by `sort`.
 */
export function useCrossProjectChats(
  sources: CrossProjectChatSource[],
  limit: number,
  sort: ChatListSort,
  enabled: boolean,
): Array<UseQueryResult<CrossProjectChatData>> {
  // One primitive snapshot of every listed project's endpoint generation, so
  // an endpoint change re-keys exactly the runtime serving that project.
  const generations = useSyncExternalStore(
    desktopStreamRegistry.subscribeEndpointChanges,
    () => sources
      .map((source) => source.workspaceIds
        .map((workspaceId) => desktopStreamRegistry.getWorkspaceEndpointGeneration(workspaceId))
        .join('.'))
      .join(','),
  ).split(',');
  return useQueries({
    queries: sources.map((source, index) => {
      const cachePolicy = workspaceChatCachePolicy(source.isRemote);
      return {
        queryKey: queryKeys.crossProjectChats(
          source.runtimeUrl,
          source.workspaceIds,
          generations[index] ?? '',
          limit,
          sort,
        ),
        queryFn: () => fetchCrossProjectChats(source.runtimeUrl, source.workspaceIds, limit, sort),
        enabled,
        staleTime: cachePolicy.staleTime,
        gcTime: cachePolicy.gcTime,
        refetchOnMount: true,
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
        placeholderData: keepPreviousData,
      };
    }),
  });
}
