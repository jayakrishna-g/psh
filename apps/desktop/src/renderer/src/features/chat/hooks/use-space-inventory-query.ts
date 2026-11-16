import type { QueryKey } from '@tanstack/react-query';
import { useSpaceQueryTarget } from '@/features/spaces/use-space-query-target';
import { spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';

/** Installed capability summaries may be displayed offline, but never authorize actions. */
export function useSpaceInventoryQuery<T>({ runtimeUrl, workspaceId, resource, queryKey, read, enabled = true }: {
  runtimeUrl: string | null;
  workspaceId?: string;
  resource: QueryKey;
  queryKey: QueryKey;
  read: (url: string) => Promise<T>;
  enabled?: boolean;
}) {
  const target = useSpaceQueryTarget(runtimeUrl, workspaceId);
  const options = spaceCachedQueryOptions({
    queryClient: target.queryClient,
    scope: target.accountId && target.space && enabled
      ? { accountId: target.accountId, spaceId: target.space.id, resource } : null,
    generation: target.space?.generation ?? 0,
    queryKey,
    enabled: target.connected && enabled,
    queryFn: async signal => {
      target.assertCurrent(signal);
      const data = await read(runtimeUrl!);
      target.assertCurrent(signal);
      return data;
    },
  });
  const query = useSpaceCachedQuery({ ...options, staleTime: 10_000, retry: 1 });
  const verified = target.connected && enabled && query.isSuccess && !query.isCachedData;
  const canUse = () => {
    const current = target.queryClient.getQueryState(options.queryKey);
    return verified && target.isCurrent() && current?.status === 'success' && current.data === query.data;
  };
  const refresh = async () => {
    if (!enabled || !target.isCurrent()) return;
    // Concurrent clicks and multiple mounted panes share the same refresh.
    await query.refetch({ cancelRefetch: false });
  };
  return {
    ...query,
    data: verified ? query.data : undefined,
    verified, canUse, refresh,
    connected: target.connected,
    space: target.space,
    canRefresh: target.connected && enabled && !query.isFetching,
  };
}
