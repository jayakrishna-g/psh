import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { affectedFileQuery, subscribeWorkspaceFileChanges } from '../src/renderer/src/features/files/lib/workspace-files-live.ts';
import { workspaceDirectoryExists } from '../src/renderer/src/features/files/lib/workspace-directory-listings.ts';
import type { WorkspaceFileListResult } from '../src/renderer/src/lib/rpc.ts';

// The live watcher exposes completion through the query client. Wait for that
// boundary rather than guessing how long cancellation and refetch will take.
function nextRefresh(t: TestContext, client: QueryClient): Promise<void> {
  const refetch = client.refetchQueries.bind(client);
  return new Promise<void>((resolve) => {
    t.mock.method(client, 'refetchQueries', async (...args: Parameters<typeof refetch>) => {
      await refetch(...args);
      resolve();
    });
  });
}

test('cached descendants retire only when a complete ancestor proves they are gone', () => {
  const listing = (path: string, entries: Array<{ path: string; kind: string }>, truncated = false) =>
    ({ path, entries, truncated }) as WorkspaceFileListResult;
  const root = listing('', [{ path: 'src', kind: 'directory' }]);
  const nested = listing('src/nested', [{ path: 'src/nested/deeper', kind: 'directory' }]);
  assert.equal(workspaceDirectoryExists('src/nested/deeper', [root, nested]), true, 'unloaded parents cannot prove deletion');
  assert.equal(workspaceDirectoryExists('src/nested/deeper', [root, listing('src', [], true), nested]), true, 'a truncated list cannot prove deletion');
  assert.equal(workspaceDirectoryExists('src/nested/deeper', [root, listing('src', []), nested]), false, 'stale descendant listings must not resurrect a removed parent');
  assert.equal(workspaceDirectoryExists('src', [listing('', [{ path: 'src', kind: 'file' }])]), false, 'a directory replaced by a file is no longer expandable');
});

test('live invalidation targets affected directories and stays in its workspace and endpoint', () => {
  const affected = (key: unknown[], paths = new Set(['src/a.ts']), resync = false) =>
    affectedFileQuery(key, 'ws', 'http://runtime', paths, resync);
  const key = (dir: string) => ['fs-children', 'workspace:ws', dir, true, 'http://runtime'];
  assert.equal(affected(key('src')), true);
  assert.equal(affected(key('unrelated')), false);
  assert.equal(affected(key('src/nested'), new Set(['src'])), true);
  assert.equal(affected(key('')), false);
  assert.equal(affected(key(''), new Set(), true), true);
  assert.equal(affected(['workspace-file-index', 'ws', false, 'http://runtime']), true);
  assert.equal(affected(['workspace-file-index', 'other', false, 'http://runtime']), false);
  assert.equal(affected(['workspace-file-index', 'ws', false, 'http://old']), false);
});

test('Explorer and picker share a watch, clear both caches, and never eagerly fetch an inactive index', { timeout: 10_000 }, async (t) => {
  const client = new QueryClient();
  t.after(() => client.clear());
  let watched = 0;
  let stopped = 0;
  let receive!: (event: any) => void;
  const watch = (fn: typeof receive) => { watched++; receive = fn; return () => { stopped++; }; };
  let mainCacheInvalidated = 0;
  let reads = 0;
  const indexKey = ['workspace-file-index', 'ws', false, 'http://runtime'];
  const treeKey = ['fs-children', 'workspace:ws', '', true, 'http://runtime'];
  client.setQueryData(indexKey, ['old.ts']);
  const observer = new QueryObserver(client, {
    queryKey: treeKey,
    queryFn: async () => { reads++; return mainCacheInvalidated ? ['new.ts'] : ['old.ts']; },
    staleTime: Infinity,
  });
  const off = observer.subscribe(() => {});
  t.after(off);
  await setImmediate();
  const subscribe = () => subscribeWorkspaceFileChanges(client, 'ws', 'http://runtime', watch, async () => { mainCacheInvalidated++; });
  const first = subscribe();
  const second = subscribe();
  t.after(first); t.after(second);
  assert.equal(watched, 1);
  const refreshed = nextRefresh(t, client);
  for (let i = 0; i < 5; i++) receive({ workspace_id: 'ws', paths: ['new.ts'], resync: false });
  await refreshed;
  await setImmediate();
  assert.equal(mainCacheInvalidated, 1, 'bursts clear the main-process index once');
  assert.equal(reads, 2);
  assert.deepEqual(observer.getCurrentResult().data, ['new.ts']);
  assert.equal(client.getQueryState(indexKey)?.isInvalidated, true);
  assert.equal(client.getQueryState(indexKey)?.fetchStatus, 'idle');
  assert.deepEqual(client.getQueryData(indexKey), ['old.ts'], 'closed @ remains cached but stale until opened');
  first();
  assert.equal(stopped, 0);
  second();
  assert.equal(stopped, 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  receive({ workspace_id: 'ws', paths: [], resync: true });
  t.mock.timers.tick(10_000);
  await setImmediate();
  assert.equal(reads, 2, 'disposed callbacks cannot refresh queries');
});

test('a live event retires a stale request and Git ignore changes refresh every loaded folder', { timeout: 10_000 }, async (t) => {
  const client = new QueryClient();
  t.after(() => client.clear());
  let receive!: (event: any) => void;
  let resolveOld!: (value: string[]) => void;
  let reads = 0;
  const observer = new QueryObserver(client, {
    queryKey: ['fs-children', 'workspace:ws', 'nested', true, 'url'],
    queryFn: () => ++reads === 1 ? new Promise<string[]>((resolve) => { resolveOld = resolve; }) : Promise.resolve(['fresh']),
    staleTime: Infinity,
  });
  const off = observer.subscribe(() => {});
  t.after(off);
  const stop = subscribeWorkspaceFileChanges(client, 'ws', 'url', (fn) => { receive = fn; return () => {}; }, async () => {});
  t.after(stop);
  const refreshed = nextRefresh(t, client);
  receive({ workspace_id: 'ws', paths: ['.gitignore'], resync: false });
  await refreshed;
  await setImmediate();
  resolveOld(['stale']);
  await setImmediate();
  assert.deepEqual(observer.getCurrentResult().data, ['fresh']);
});

test('refreshing a removed subtree does not read vanished directories', { timeout: 10_000 }, async (t) => {
  const client = new QueryClient();
  t.after(() => client.clear());
  let receive!: (event: any) => void;
  const rootKey = ['fs-children', 'workspace:ws', '', true, 'url'];
  const childKey = ['fs-children', 'workspace:ws', 'removed', true, 'url'];
  client.setQueryData(rootKey, { path: '', entries: [{ path: 'removed', kind: 'directory' }], truncated: false });
  client.setQueryData(childKey, { path: 'removed', entries: [], truncated: false });
  let missingReads = 0;
  const root = new QueryObserver(client, { queryKey: rootKey, staleTime: Infinity,
    queryFn: async () => ({ path: '', entries: [], truncated: false }) });
  const child = new QueryObserver(client, { queryKey: childKey, staleTime: Infinity,
    queryFn: async () => { missingReads++; throw new Error('Directory no longer exists'); } });
  t.after(root.subscribe(() => {}));
  t.after(child.subscribe(() => {}));
  t.after(subscribeWorkspaceFileChanges(client, 'ws', 'url', (fn) => { receive = fn; return () => {}; }, async () => {}));
  const refreshed = nextRefresh(t, client);
  receive({ workspace_id: 'ws', paths: ['removed'], resync: false });
  await refreshed;
  await setImmediate();
  assert.equal(missingReads, 0);
  assert.deepEqual(client.getQueryData(rootKey), { path: '', entries: [], truncated: false });
});

for (const [label, paths, resync, refreshWorkspace] of [
  ['routine Git metadata', ['.git/index.lock', '.git/FETCH_HEAD', '.git/logs/HEAD', '.git/objects/ab/cd', '.git/refs/heads/main'], false, false],
  ['nested repository metadata', ['vendor/repo/.git/logs/HEAD'], false, false],
  ['Git index', ['.git/index'], false, true],
  ['Git excludes', ['.git/info/exclude'], false, true],
  ['Git config', ['.git/config'], false, true],
  ['nested ignore rules', ['nested/.gitignore'], false, true],
  ['nested Git index', ['nested/.git/index'], false, true],
  ['Git directory replacement', ['.git'], false, true],
  ['explicit resync', [], true, true],
] as const) {
  test(`${label} ${refreshWorkspace ? 'refreshes' : 'does not refresh'} unrelated listings and the file index`, { timeout: 10_000 }, async (t) => {
    const client = new QueryClient();
    t.after(() => client.clear());
    let receive!: (event: any) => void;
    let directoryReads = 0;
    let indexReads = 0;
    let cacheClears = 0;
    const directoryKey = ['fs-children', 'workspace:ws', 'src', true, 'url'];
    const indexKey = ['workspace-file-index', 'ws', false, 'url'];
    client.setQueryData(directoryKey, { path: 'src', entries: [], truncated: false });
    client.setQueryData(indexKey, ['src/a.ts']);
    const directory = new QueryObserver(client, { queryKey: directoryKey, staleTime: Infinity,
      queryFn: async () => { directoryReads++; return { path: 'src', entries: [], truncated: false }; } });
    const index = new QueryObserver(client, { queryKey: indexKey, staleTime: Infinity,
      queryFn: async () => { indexReads++; return ['src/a.ts']; } });
    t.after(directory.subscribe(() => {}));
    t.after(index.subscribe(() => {}));
    t.after(subscribeWorkspaceFileChanges(client, 'ws', 'url', (fn) => {
      receive = fn; return () => {};
    }, async () => { cacheClears++; }));
    const refreshed = nextRefresh(t, client);
    receive({ workspace_id: 'ws', paths, resync });
    await refreshed;
  await setImmediate();
    assert.equal(directoryReads, refreshWorkspace ? 1 : 0);
    assert.equal(indexReads, refreshWorkspace ? 1 : 0);
    assert.equal(cacheClears, refreshWorkspace ? 1 : 0);
  });
}

test('Git metadata still refreshes its own expanded directory without affecting the path index', () => {
  const paths = new Set(['.git/logs/HEAD']);
  assert.equal(affectedFileQuery(['fs-children', 'workspace:ws', '.git/logs', true, 'url'], 'ws', 'url', paths, false), true);
  assert.equal(affectedFileQuery(['workspace-file-index', 'ws', false, 'url'], 'ws', 'url', paths, false), false);
  assert.equal(affectedFileQuery(['workspace-file-index', 'ws', false, 'url'], 'ws', 'url', new Set([...paths, 'src/a.ts']), false), true);
});
