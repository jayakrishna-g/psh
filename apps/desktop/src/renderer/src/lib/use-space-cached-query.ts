import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  notifyManager, useInfiniteQuery, useQuery, useQueryClient,
  type InfiniteData, type QueryKey, type UseInfiniteQueryOptions, type UseQueryOptions,
} from '@tanstack/react-query';
import { GC_TIMES } from './constants';
import { getSpaceCacheSnapshot } from './space-query-cache';

/** Presentation is separate from query truth: a failed refresh stays failed. */
function useSpacePresentation<T>(query: { data: T | undefined; isPlaceholderData: boolean }, meta?: Record<string, unknown>) {
  const client = useQueryClient();
  const borrowing = query.isPlaceholderData || query.data === undefined;
  const scope = useMemo(() => ({ spaceCache: meta?.spaceCache, generation: meta?.generation }), [meta?.spaceCache, meta?.generation]);
  const snapshot = useCallback(() => borrowing ? getSpaceCacheSnapshot(client, scope) : undefined, [borrowing, client, scope]);
  const subscribe = useCallback((onChange: () => void) => {
    if (!borrowing) return () => {};
    // Query construction can notify the cache during another component's
    // render. Match React Query's observer scheduling instead of synchronously
    // re-rendering the outgoing cached view from that notification.
    const notifyChange = notifyManager.batchCalls(onChange);
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const scheduleExpiry = () => {
      clearTimeout(expiry);
      const current = snapshot();
      if (current) expiry = setTimeout(changed, Math.max(1, current.dataUpdatedAt + GC_TIMES.REMOTE_WORKSPACE_CHATS - Date.now()));
    };
    const changed = () => { scheduleExpiry(); notifyChange(); };
    const unsubscribe = client.getQueryCache().subscribe(event => {
      if (scope.spaceCache && event.query.meta?.spaceCache === scope.spaceCache) changed();
    });
    scheduleExpiry();
    return () => { clearTimeout(expiry); unsubscribe(); };
  }, [borrowing, client, scope, snapshot]);
  const retained = useSyncExternalStore(subscribe, snapshot, snapshot)?.data as T | undefined;
  return {
    // Do not trust a memoized placeholder after its source was removed/expired.
    presentationData: borrowing ? retained : query.data,
    isCachedData: borrowing && retained !== undefined,
  };
}

export function useSpaceCachedQuery<T>(options: UseQueryOptions<T, Error, T, QueryKey>) {
  const query = useQuery(options);
  return { ...query, ...useSpacePresentation(query, options.meta) };
}

export function useSpaceCachedInfiniteQuery<T, PageParam>(options: UseInfiniteQueryOptions<T, Error, InfiniteData<T, PageParam>, QueryKey, PageParam>) {
  const query = useInfiniteQuery(options);
  return { ...query, ...useSpacePresentation(query, options.meta) };
}
