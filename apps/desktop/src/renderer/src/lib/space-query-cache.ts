import { hashKey, infiniteQueryOptions, queryOptions, type InfiniteData, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { GC_TIMES } from './constants';

export type SpaceCacheScope = {
  accountId: string;
  spaceId: string;
  resource: QueryKey;
};

/**
 * Reuse presentation data, never connection state. The authoritative key still
 * includes the caller's endpoint/generation, so a late old request cannot write
 * into a replacement endpoint. Placeholder data stays in its original query;
 * it is not copied or marked fresh in the new query.
 */
type SpaceQueryOptions = {
  queryClient: QueryClient;
  scope: SpaceCacheScope | null;
  queryKey: QueryKey;
  enabled: boolean;
  generation: number;
};

/** The query cache remains the sole owner; callers only borrow its current snapshot. */
export function getSpaceCacheSnapshot(queryClient: QueryClient, meta?: Record<string, unknown>) {
  const owner = meta?.spaceCache;
  const generation = meta?.generation;
  if (typeof owner !== 'string' || typeof generation !== 'number') return undefined;
  const latest = queryClient.getQueryCache().findAll({
    predicate: query => query.meta?.spaceCache === owner
      && Number(query.meta.generation) <= generation && query.state.data !== undefined,
  }).sort((a, b) => Number(b.meta?.generation) - Number(a.meta?.generation)
    || b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0];
  // An expired newer generation must not resurrect a late older response.
  return latest && latest.state.dataUpdatedAt > Date.now() - GC_TIMES.REMOTE_WORKSPACE_CHATS
    ? latest.state : undefined;
}

export function spaceQueryIdentity({ scope, queryKey, generation }: Pick<SpaceQueryOptions, 'scope' | 'queryKey' | 'generation'>) {
  const owner = scope ? hashKey([scope.accountId, scope.spaceId, scope.resource]) : null;
  return {
    queryKey: [...queryKey, { spaceCache: owner, generation }],
    meta: { spaceCache: owner, generation },
  };
}

function presentationOptions<T>({ queryClient, scope, queryKey, enabled, generation }: SpaceQueryOptions) {
  const identity = spaceQueryIdentity({ scope, queryKey, generation });
  return {
    ...identity,
    enabled: Boolean(scope) && enabled,
    gcTime: GC_TIMES.REMOTE_WORKSPACE_CHATS,
    placeholderData: (): Exclude<T, Function> | undefined => {
      return getSpaceCacheSnapshot(queryClient, identity.meta)?.data as Exclude<T, Function> | undefined;
    },
  };
}

async function fetchConnected<T>(options: SpaceQueryOptions, signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  if (!options.scope || !options.enabled) throw new Error('A connected Space is required.');
  const result = await read();
  signal.throwIfAborted();
  return result;
}

/**
 * One runtime request per query at a time. React Query aborts a fetch whose
 * last subscriber leaves (these queries consume the signal, so a superseded
 * endpoint's late answer is dropped), but a component that unmounts and mounts
 * again — StrictMode in development, keyed panes and owners anywhere — would
 * then send the same request again while the first is still on the runtime.
 * The read itself is shared and not aborted by its last subscriber leaving: a
 * fetch that starts while it runs joins it, and the aborted fetch only stops
 * waiting. A fetch cancelled while the query is still watched was replaced by
 * one that wants newer data (a refetch, an invalidation, cancelQueries), so
 * its read is dropped and aborted, and an invalidated query never joins one.
 * The read's own currency checks still reject a superseded Space.
 */
type SharedRead = { promise: Promise<unknown>; controller: AbortController };
const inFlightReads = new WeakMap<QueryClient, Map<string, SharedRead>>();

function sharedRead<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  key: string,
  signal: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  let reads = inFlightReads.get(queryClient);
  if (!reads) inFlightReads.set(queryClient, reads = new Map());
  const query = queryClient.getQueryCache().get(hashKey(queryKey));
  const drop = (entry: SharedRead, reason: unknown) => {
    if (reads.get(key) !== entry) return;
    reads.delete(key);
    entry.controller.abort(reason);
  };
  let shared = reads.get(key);
  if (shared && query?.state.isInvalidated) {
    drop(shared, new DOMException('A newer read replaced this one.', 'AbortError'));
    shared = undefined;
  }
  if (!shared) {
    const entry: SharedRead = { controller: new AbortController(), promise: Promise.resolve() };
    entry.promise = read(entry.controller.signal).finally(() => {
      if (reads.get(key) === entry) reads.delete(key);
    });
    // Its waiters see the outcome; a read every waiter left must not surface as unhandled.
    entry.promise.catch(() => {});
    reads.set(key, entry);
    shared = entry;
  }
  const joined = shared;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason);
      // Still watched: a newer fetch replaced this one, so nothing may join its read.
      if ((query?.getObserversCount() ?? 0) > 0) drop(joined, signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    (joined.promise as Promise<T>).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function spaceCachedQueryOptions<T>(options: SpaceQueryOptions & {
  queryFn: (signal: AbortSignal) => Promise<T>;
}) {
  return queryOptions<T>({
    ...presentationOptions<T>(options),
    queryFn: ({ signal, queryKey }) => fetchConnected(options, signal,
      () => sharedRead(options.queryClient, queryKey, hashKey(queryKey), signal, read => options.queryFn(read))),
  });
}

export function spaceCachedInfiniteQueryOptions<T, PageParam>(options: SpaceQueryOptions & {
  queryFn: (signal: AbortSignal, pageParam: PageParam) => Promise<T>;
  initialPageParam: PageParam;
  getNextPageParam: (lastPage: T) => PageParam | undefined;
}) {
  return infiniteQueryOptions<T, Error, InfiniteData<T, PageParam>, QueryKey, PageParam>({
    ...presentationOptions<InfiniteData<T, PageParam>>(options),
    initialPageParam: options.initialPageParam,
    getNextPageParam: options.getNextPageParam,
    // TanStack's conditional context also admits the non-paginated `never`
    // branch. Here initialPageParam/getNextPageParam always supply PageParam.
    queryFn: ({ signal, pageParam, queryKey }) => fetchConnected(options, signal,
      () => sharedRead(options.queryClient, queryKey, hashKey([...queryKey, { page: pageParam }]), signal, read => options.queryFn(read, pageParam as PageParam))),
  });
}
