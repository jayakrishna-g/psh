import assert from 'node:assert/strict';
import test from 'node:test';
import { InfiniteQueryObserver, QueryClient, QueryObserver } from '@tanstack/react-query';
import * as cache from '../src/renderer/src/lib/space-query-cache.ts';

const scope = { accountId: 'alice', spaceId: 'build', resource: ['chats', 'project-one'] };
const options = (client: QueryClient, runtimeUrl: string | null, generation = 1, owner = scope, queryFn = async (_signal: AbortSignal) => ['fresh']) => {
  assert.equal(typeof cache.spaceCachedQueryOptions, 'function', 'Space caches must reconnect using only their own last-known data');
  return cache.spaceCachedQueryOptions({
    queryClient: client, scope: owner,
    queryKey: ['workspaceChats', 'project-one', runtimeUrl, generation, 5],
    queryFn, enabled: Boolean(runtimeUrl), generation,
  });
};

test('a replaced tunnel shows same-Space cached rows while fetching its own endpoint', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await client.fetchQuery(options(client, 'http://old', 1, scope, async () => ['cached build chat']));
  let finish!: (value: string[]) => void;
  const observer = new QueryObserver(client, options(client, 'http://new', 2, scope, () => new Promise(resolve => { finish = resolve; })));
  const unsubscribe = observer.subscribe(() => {});
  try {
    assert.deepEqual(observer.getCurrentResult().data, ['cached build chat']);
    assert.equal(observer.getCurrentResult().isPlaceholderData, true, 'Old rows must not be marked as a fresh response from the new endpoint');
    finish(['live build chat']);
    await observer.refetch({ cancelRefetch: false });
    assert.deepEqual(observer.getCurrentResult().data, ['live build chat']);
    assert.equal(observer.getCurrentResult().isPlaceholderData, false);
  } finally { unsubscribe(); client.clear(); }
});

test('cache reuse is isolated by account, Space and resource even when tunnel ports are recycled', async () => {
  const client = new QueryClient();
  const first = options(client, 'http://same-port', 1, scope, async () => ['private build chat']);
  await client.fetchQuery(first);
  try {
    for (const other of [
      { ...scope, accountId: 'bob' },
      { ...scope, spaceId: 'research' },
      { ...scope, resource: ['chats', 'project-two'] },
    ]) {
      const next = options(client, 'http://same-port', 1, other);
      assert.notDeepEqual(next.queryKey, first.queryKey);
      const observer = new QueryObserver(client, { ...next, enabled: false });
      assert.equal(observer.getCurrentResult().data, undefined);
    }
  } finally { client.clear(); }
});

test('disconnected Spaces keep a read-only last-known list without making requests', async () => {
  const client = new QueryClient();
  await client.fetchQuery(options(client, 'http://old', 1, scope, async () => ['last known']));
  let requests = 0;
  const observer = new QueryObserver(client, options(client, null, 2, scope, async () => { requests++; return ['unexpected']; }));
  const unsubscribe = observer.subscribe(() => {});
  try {
    assert.deepEqual(observer.getCurrentResult().data, ['last known']);
    assert.equal(observer.getCurrentResult().isPlaceholderData, true);
    assert.equal(observer.getCurrentResult().fetchStatus, 'idle');
    assert.equal(requests, 0);
  } finally { unsubscribe(); client.clear(); }
});

test('a superseded endpoint response cannot replace current rows or seed a future cache', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let finishOld!: (value: string[]) => void;
  const first = options(client, 'http://old', 1, scope, () => new Promise(resolve => { finishOld = resolve; }));
  const observer = new QueryObserver(client, first);
  const unsubscribe = observer.subscribe(() => {});
  try {
    observer.setOptions(options(client, 'http://new', 2, scope, async () => ['current']));
    await observer.refetch({ cancelRefetch: false });
    finishOld(['obsolete']);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(observer.getCurrentResult().data, ['current']);
    assert.equal(client.getQueryData(first.queryKey), undefined, 'Consumed abort signal discards late results even if the transport ignores cancellation');
    const reconnect = new QueryObserver(client, { ...options(client, 'http://third', 3), enabled: false });
    assert.deepEqual(reconnect.getCurrentResult().data, ['current']);
  } finally { unsubscribe(); client.clear(); }
});

test('expired and cleared snapshots do not reappear', async () => {
  const client = new QueryClient();
  const first = options(client, 'http://old');
  await client.fetchQuery(first);
  client.setQueryData(first.queryKey, ['expired'], { updatedAt: Date.now() - 31 * 60_000 });
  assert.equal(new QueryObserver(client, { ...options(client, 'http://new', 2), enabled: false }).getCurrentResult().data, undefined);
  client.setQueryData(first.queryKey, ['current']);
  client.clear();
  assert.equal(new QueryObserver(client, { ...options(client, 'http://new', 2), enabled: false }).getCurrentResult().data, undefined);
  client.clear();
});

test('a still-mounted old endpoint cannot outrank a newer verified generation', async () => {
  const client = new QueryClient();
  const older = options(client, 'http://old', 1, scope, async () => ['old']);
  await client.fetchQuery(older);
  await client.fetchQuery(options(client, 'http://current', 2, scope, async () => ['current']));
  // A second observer of the old endpoint can finish after the new one. Its
  // later timestamp must not outrank a newer connection generation.
  client.setQueryData(older.queryKey, ['late obsolete'], { updatedAt: Date.now() + 1 });
  try {
    const reconnect = new QueryObserver(client, { ...options(client, 'http://next', 3), enabled: false });
    assert.deepEqual(reconnect.getCurrentResult().data, ['current']);
  } finally { client.clear(); }
});

test('manual refetch cannot turn an offline presentation cache into a request', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let requests = 0;
  const observer = new QueryObserver(client, options(client, null, 1, scope, async () => { requests++; return []; }));
  try {
    await assert.rejects(observer.refetch({ throwOnError: true }), /connected Space/);
    assert.equal(requests, 0);
  } finally { client.clear(); }
});

test('failed replacement refresh borrows presentation without writing a successful authoritative result', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const old = options(client, 'http://old', 1, scope, async () => ['saved']);
  await client.fetchQuery(old);
  const savedAt = client.getQueryState(old.queryKey)!.dataUpdatedAt;
  const failed = options(client, 'http://new', 2, scope, async () => { throw new Error('Refresh failed'); });
  const observer = new QueryObserver(client, failed);
  const unsubscribe = observer.subscribe(() => {});
  try {
    await observer.refetch({ cancelRefetch: false });
    assert.equal(observer.getCurrentResult().isError, true);
    assert.equal(client.getQueryData(failed.queryKey), undefined);
    const presentation = cache.getSpaceCacheSnapshot(client, failed.meta);
    assert.deepEqual(presentation?.data, ['saved']);
    assert.equal(presentation?.dataUpdatedAt, savedAt, 'Displaying a saved result cannot renew its age');
    client.removeQueries({ queryKey: old.queryKey, exact: true });
    assert.equal(cache.getSpaceCacheSnapshot(client, failed.meta), undefined, 'No parallel presentation store survives source removal');
  } finally { unsubscribe(); client.clear(); }
});

test('expiry of a newer-generation snapshot never reveals a late older-generation result', async () => {
  const client = new QueryClient();
  const older = options(client, 'http://old', 1, scope, async () => ['old late response']);
  const newer = options(client, 'http://new', 2, scope, async () => ['current']);
  await client.fetchQuery(older);
  await client.fetchQuery(newer);
  client.setQueryData(newer.queryKey, ['expired current'], { updatedAt: Date.now() - 31 * 60_000 });
  try {
    assert.equal(cache.getSpaceCacheSnapshot(client, options(client, 'http://next', 3).meta), undefined);
  } finally { client.clear(); }
});

test('paginated Space catalogs retain only matching search pages across replacement endpoints', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  assert.equal(typeof cache.spaceCachedInfiniteQueryOptions, 'function');
  const catalogOptions = (url: string | null, search = 'python', accountId = 'alice') => cache.spaceCachedInfiniteQueryOptions({
    queryClient: client, scope: { accountId, spaceId: 'build', resource: ['community', search, 24] },
    queryKey: ['community', url, search], generation: url === 'old' ? 1 : 2, enabled: Boolean(url),
    initialPageParam: 0,
    getNextPageParam: (last: { page: number; items: string[] }) => last.page < 1 ? last.page + 1 : undefined,
    queryFn: async (_signal: AbortSignal, page: number) => ({ page, items: [`${url}: ${page}`] }),
  });
  const observer = new InfiniteQueryObserver(client, catalogOptions('old'));
  const unsubscribe = observer.subscribe(() => {});
  try {
    await observer.refetch({ cancelRefetch: false });
    await observer.fetchNextPage();
    assert.deepEqual(observer.getCurrentResult().data?.pages.map(page => page.items), [['old: 0'], ['old: 1']]);
    const offline = new InfiniteQueryObserver(client, catalogOptions(null));
    assert.deepEqual(offline.getCurrentResult().data?.pageParams, [0, 1]);
    assert.equal(offline.getCurrentResult().isPlaceholderData, true);
    assert.equal(new InfiniteQueryObserver(client, catalogOptions(null, 'rust')).getCurrentResult().data, undefined);
    assert.equal(new InfiniteQueryObserver(client, catalogOptions(null, 'python', 'bob')).getCurrentResult().data, undefined);
    await assert.rejects(offline.fetchNextPage({ throwOnError: true }), /connected Space/);
    observer.setOptions(catalogOptions('new'));
    assert.deepEqual(observer.getCurrentResult().data?.pages.map(page => page.items), [['old: 0'], ['old: 1']]);
    await observer.refetch({ cancelRefetch: false });
    assert.deepEqual(observer.getCurrentResult().data?.pages.map(page => page.items), [['new: 0']], 'A new endpoint begins its own cursor chain, not the cached endpoint cursor');
  } finally { unsubscribe(); client.clear(); }
});

test('a remount while the request is still running joins it instead of sending another', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let reads = 0;
  let finish!: (value: string[]) => void;
  const shared = options(client, 'http://live', 1, scope, () => {
    reads += 1;
    return reads === 1 ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(['refreshed rows']);
  });
  // StrictMode, or a keyed pane: the only subscriber leaves mid-request and comes back.
  const leaving = new QueryObserver(client, shared);
  leaving.subscribe(() => {})();
  const returning = new QueryObserver(client, shared);
  const unsubscribe = returning.subscribe(() => {});
  try {
    assert.equal(reads, 1, 'The runtime sees one request');
    finish(['live rows']);
    for (let i = 0; i < 20 && returning.getCurrentResult().data === undefined; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(returning.getCurrentResult().data, ['live rows'], 'The returning subscriber gets the shared answer');
    await client.refetchQueries({ queryKey: shared.queryKey });
    assert.equal(reads, 2, 'A finished read is not reused: the next fetch asks again');
  } finally { unsubscribe(); client.clear(); }
});

test('an invalidation during a running read asks again instead of keeping the older answer', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const signals: AbortSignal[] = [];
  const answers = [['first rows'], ['read before the save'], ['read after the save']];
  let finishSecond!: () => void;
  const shared = options(client, 'http://live', 1, scope, (signal) => {
    signals.push(signal);
    const answer = answers[signals.length - 1]!;
    return signals.length === 2 ? new Promise(resolve => { finishSecond = () => resolve(answer); }) : Promise.resolve(answer);
  });
  const observer = new QueryObserver(client, shared);
  const unsubscribe = observer.subscribe(() => {});
  try {
    for (let i = 0; i < 20 && observer.getCurrentResult().data === undefined; i++) await new Promise(resolve => setImmediate(resolve));
    void observer.refetch();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signals.length, 2, 'A refresh is on the runtime');
    // A save lands and invalidates the list while that refresh still runs.
    await client.invalidateQueries({ queryKey: shared.queryKey });
    assert.equal(signals.length, 3, 'The invalidation sends its own read');
    assert.equal(signals[1]!.aborted, true, 'The replaced read is aborted');
    finishSecond();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(observer.getCurrentResult().data, ['read after the save']);
  } finally { unsubscribe(); client.clear(); }
});
