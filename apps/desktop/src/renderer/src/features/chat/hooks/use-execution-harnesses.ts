import { fetchExecutionHarnesses } from 'cairnly-runtime-bindings/api';
import type { HarnessDescriptor } from 'cairnly-runtime-bindings/types';
import { queryKeys } from '@/lib/query-keys';
import { spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';
import { useSpaceQueryTarget } from '@/features/spaces/use-space-query-target';

const NATIVE_HARNESS: HarnessDescriptor[] = [
  { id: 'cairnly', label: 'Cairnly', kind: 'native', available: true, reason: null },
];

export function useExecutionHarnesses(runtimeUrl: string | null, workspaceId?: string) {
  const target = useSpaceQueryTarget(runtimeUrl, workspaceId);
  const { queryClient, accountId, space, connected } = target;
  const query = useSpaceCachedQuery({
    ...spaceCachedQueryOptions({
      queryClient,
      scope: accountId && space ? { accountId, spaceId: space.id, resource: ['execution-harnesses'] } : null,
      generation: space?.generation ?? 0,
      queryKey: queryKeys.executionHarnesses(runtimeUrl),
      queryFn: async signal => {
        target.assertCurrent(signal);
        const result = await fetchExecutionHarnesses(runtimeUrl!);
        target.assertCurrent(signal);
        return result;
      },
      enabled: connected,
    }),
    staleTime: 30_000,
    retry: false,
  });
  return {
    harnesses: query.presentationData ?? NATIVE_HARNESS,
    canUse: connected && query.isSuccess && !query.isCachedData,
    isCurrent: target.isCurrent,
  };
}
