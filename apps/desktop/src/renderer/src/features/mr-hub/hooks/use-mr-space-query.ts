import { hashKey, useQueryClient, type QueryKey, type UseQueryOptions } from '@tanstack/react-query';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';
import { createContext, useContext, useLayoutEffect, useMemo, useRef } from 'react';
import { isRuntimeError } from 'cairnly-runtime-bindings/api';

const transient = (error: Error | null) => !!error && (isRuntimeError(error)
  ? error.status === 408 || error.status === 429 || error.status >= 500
  : error instanceof TypeError && /fetch|network|load failed/i.test(error.message));

/** Parent verification gates network reads; retained content can still render. */
export const MrReadAccess = createContext(true);

/** MR reads share the Space cache; raw success remains distinct from retained UI. */
export function useMrSpaceQuery<T>(options: Omit<UseQueryOptions<T, Error, T, QueryKey>, 'queryFn' | 'enabled'> & {
  resource: QueryKey;
  queryFn: () => Promise<T>;
  enabled?: boolean;
}) {
  const { activeSpace: space, isReady } = useActiveSpace();
  const accountId = useUser()?.id;
  const queryClient = useQueryClient();
  const parentReady = useContext(MrReadAccess);
  const { resource, ...queryOptions } = options;
  const connected = isReady && space.connected && Boolean(space.runtimeUrl);
  const enabled = connected && parentReady && options.enabled !== false;
  const query = useSpaceCachedQuery({
    retry: (count, error) => count < 2 && transient(error),
    retryDelay: attempt => Math.min(500 * 2 ** attempt, 2_000),
    ...queryOptions,
    ...spaceCachedQueryOptions({
      queryClient, scope: accountId ? { accountId, spaceId: space.id, resource: ['mr-hub', ...resource] } : null,
      queryKey: options.queryKey, generation: space.generation,
      enabled,
      queryFn: options.queryFn,
    }),
    refetchInterval: enabled ? options.refetchInterval : false,
  });
  // A same-generation successful read remains verified after a transient
  // refetch failure. Older-generation placeholders and authorization failures
  // remain read-only; writes still capture live Space/integration ownership.
  const readOnly = !enabled || query.data === undefined || query.isCachedData || query.isPlaceholderData
    || (!query.isSuccess && !transient(query.error));
  const owner = hashKey([accountId, space.id, space.generation, space.runtimeUrl, resource]);
  const target = useMemo(() => ({ active: false }), [owner, readOnly]);
  const current = useRef(target);
  current.current = target;
  useLayoutEffect(() => {
    target.active = true;
    return () => { target.active = false; };
  }, [target]);
  // A completion may update this view only while the exact verified read owner
  // that authorized it is still mounted. Returning later never revives a lease.
  const captureCurrent = () => () => !readOnly && target.active && current.current === target;
  return { ...query, data: query.presentationData, readOnly, captureCurrent };
}
