import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import {
  invalidateWorkspaceChatQueries,
  RemoteWorkspaceChatRefreshGate,
  workspaceChatCachePolicy,
} from '../src/renderer/src/lib/workspace-chat-cache.ts';
import { queryKeys } from '../src/renderer/src/lib/query-keys.ts';

test('fresh remote chat lists are reused across navigation', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const policy = workspaceChatCachePolicy(true);
  let fetchCount = 0;
  const queryKey = queryKeys.workspaceChats(
    'http://127.0.0.1:41000',
    'ws_remote',
    1,
    5,
  );
  const queryFn = async () => ({ fetchCount: ++fetchCount });

  const first = await queryClient.fetchQuery({ queryKey, queryFn, ...policy });
  const second = await queryClient.fetchQuery({ queryKey, queryFn, ...policy });

  assert.deepEqual(first, { fetchCount: 1 });
  assert.deepEqual(second, first);
  assert.equal(fetchCount, 1);
  assert.equal(policy.staleTime, 5 * 60_000);
  assert.equal(policy.gcTime, 30 * 60_000);
  queryClient.clear();
});

test('remote endpoint refreshes are deduplicated independently of transport registration', () => {
  const gate = new RemoteWorkspaceChatRefreshGate();
  const endpoint = {
    hostId: 'host-one',
    runtimeUrl: 'http://127.0.0.1:41000',
    generation: 1,
    workspaceIds: ['ws_two', 'ws_one'],
  };

  assert.equal(gate.shouldRefresh(endpoint), true);
  assert.equal(gate.shouldRefresh({
    ...endpoint,
    workspaceIds: ['ws_one', 'ws_two', 'ws_one'],
  }), false);
  assert.equal(gate.shouldRefresh({ ...endpoint, generation: 2 }), true);
  assert.equal(gate.shouldRefresh({ ...endpoint, generation: 1 }), false);

  gate.reset(endpoint.hostId);
  assert.equal(gate.shouldRefresh({ ...endpoint, generation: 2 }), true);

  gate.clear();
  assert.equal(gate.shouldRefresh(endpoint), true);
});

test('workspace readiness refetches an active chat list without remounting it', async () => {
  const workspaceId = 'ws_remote';
  const runtimeUrl = 'http://127.0.0.1:41000';
  let fetchCount = 0;
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
  const observer = new QueryObserver(queryClient, {
    queryKey: queryKeys.workspaceChats(runtimeUrl, workspaceId, 1, 5),
    queryFn: async () => {
      fetchCount += 1;
      return { fetchCount };
    },
    staleTime: Infinity,
  });
  const unsubscribe = observer.subscribe(() => {});

  await observer.refetch();
  assert.equal(fetchCount, 1);

  await invalidateWorkspaceChatQueries(queryClient, [workspaceId]);

  assert.equal(fetchCount, 2);
  assert.deepEqual(observer.getCurrentResult().data, { fetchCount: 2 });
  unsubscribe();
  queryClient.clear();
});

test('endpoint generations produce distinct workspace chat cache entries', () => {
  const first = queryKeys.workspaceChats(
    'http://127.0.0.1:41000',
    'ws_remote',
    1,
    5,
  );
  const replacement = queryKeys.workspaceChats(
    'http://127.0.0.1:41000',
    'ws_remote',
    2,
    5,
  );

  assert.notDeepEqual(first, replacement);
});

test('workspace readiness refetches the flat Projects list, which every chat refresh reaches', async () => {
  let fetchCount = 0;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const queryKey = queryKeys.crossProjectChats('http://127.0.0.1:41000', ['ws_one', 'ws_remote'], '1.1', 30, 'recent');
  const observer = new QueryObserver(queryClient, {
    queryKey,
    queryFn: async () => ({ fetchCount: ++fetchCount }),
    staleTime: Infinity,
  });
  const unsubscribe = observer.subscribe(() => {});

  await observer.refetch();
  await invalidateWorkspaceChatQueries(queryClient, ['ws_remote']);
  assert.equal(fetchCount, 2);
  // Nothing to refresh leaves it alone.
  await invalidateWorkspaceChatQueries(queryClient, []);
  assert.equal(fetchCount, 2);
  // The app-wide chat refresh reaches it as well.
  await queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChatsAll() });
  assert.equal(fetchCount, 3);
  unsubscribe();
  queryClient.clear();
});
