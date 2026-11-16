import { useCallback } from 'react';
import { useSpaceQueryTarget } from '@/features/spaces/use-space-query-target';
import { spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';
import { fetchBots, type CompanyBot } from '@/features/bots/api';

const NO_BOTS: CompanyBot[] = [];

export function useComposerBots(
  runtimeUrl: string | null,
  workspaceId?: string,
) {
  const target = useSpaceQueryTarget(runtimeUrl, workspaceId);
  const { accountId, space, connected, isCurrent } = target;
  const catalog = useSpaceCachedQuery({
    ...spaceCachedQueryOptions({
      queryClient: target.queryClient,
      scope:
        accountId && space
          ? { accountId, spaceId: space.id, resource: ['composer-bots'] }
          : null,
      generation: space?.generation ?? 0,
      queryKey: ['composer-bots', runtimeUrl, accountId],
      queryFn: (signal) =>
        fetchBots(
          {
            accountId: accountId!,
            runtimeUrl: runtimeUrl!,
            key: `${accountId}:${space?.id}:${space?.generation}`,
            enabled: connected,
            isCurrent,
          },
          signal,
          '',
        ),
      enabled: connected,
    }),
    staleTime: 30_000,
    retry: false,
  });
  const refetch = catalog.refetch;
  const refresh = useCallback(() => {
    if (isCurrent()) void refetch();
  }, [isCurrent, refetch]);
  // Retained presentation never authorizes selecting a bot on a stale machine.
  return {
    bots:
      connected && catalog.isSuccess && !catalog.isCachedData
        ? (catalog.presentationData?.items ?? NO_BOTS)
        : NO_BOTS,
    refresh,
  };
}
