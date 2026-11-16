import assert from 'node:assert/strict';
import test from 'node:test';

// QueryObserver runs its client polling loop without needing a DOM renderer.
const electronAPI: Record<string, unknown> = {};
Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI } });
const { QueryClient, QueryObserver } = await import('@tanstack/react-query');
const { gitResourceQueryOptions } = await import('../src/renderer/src/features/git/state/git-queries.ts');

test('hidden conversations suspend Git reads and polling, then refresh on reveal', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let requests = 0;
  electronAPI.gitStatus = async () => {
    requests++;
    return { is_repo: true, branch: `read-${requests}`, files: [] };
  };
  const cache = new QueryClient();
  const options = (visible: boolean) => gitResourceQueryOptions('workspace', 'http://runtime.test', 'status', {
    enabled: true, poll: true, visible,
  });
  const observer = new QueryObserver(cache, options(false));
  let ready!: () => void;
  const first = new Promise<void>((resolve) => { ready = resolve; });
  const unsubscribe = observer.subscribe((result) => { if (result.isSuccess) ready(); });
  t.after(() => { unsubscribe(); cache.clear(); });
  t.mock.timers.tick(30_000);
  assert.equal(requests, 0);
  observer.setOptions(options(true));
  await first;
  assert.equal(requests, 1);
  observer.setOptions(options(false));
  t.mock.timers.tick(30_000);
  assert.equal(requests, 1);
  observer.setOptions(options(true));
  assert.equal(requests, 2);
});

test('workspace invalidation and removal include source-control and historical caches', async () => {
  const { invalidateGitWorkspace, clearGitWorkspace } = await import('../src/renderer/src/features/git/state/git-queries.ts');
  const cache = new QueryClient();
  const keys = ['source-control', 'commit-diff', 'commit-files'].map(family => [family, 'http://host', 'workspace', '.', 'hash']);
  const other = ['source-control', 'http://host', 'other', '.', 'status'];
  for (const key of [...keys, other]) cache.setQueryData(key, { value: 1 });
  await invalidateGitWorkspace(cache, 'workspace');
  assert.equal(cache.getQueryState(keys[0])?.isInvalidated, true);
  assert.equal(cache.getQueryState(other)?.isInvalidated, false);
  clearGitWorkspace(cache, 'workspace');
  for (const key of keys) assert.equal(cache.getQueryState(key), undefined);
  assert.ok(cache.getQueryState(other));
  cache.clear();
});

test('index invalidation leaves the loaded graph and immutable commit diffs alone', async () => {
  const { invalidateGitWorkspace } = await import('../src/renderer/src/features/git/state/git-queries.ts');
  const cache = new QueryClient();
  const status = ['source-control', 'http://host', 'workspace', '.', 'status'];
  const graph = ['source-control', 'http://host', 'workspace', '.', 'graph', 'auto'];
  for (const key of [status, graph]) cache.setQueryData(key, {});
  await invalidateGitWorkspace(cache, 'workspace', 'index');
  assert.equal(cache.getQueryState(status)?.isInvalidated, true);
  assert.equal(cache.getQueryState(graph)?.isInvalidated, false);
  cache.clear();
});

test('history refresh keeps the newest loaded page visible and drops older pages', async () => {
  const { invalidateGitWorkspace } = await import('../src/renderer/src/features/git/state/git-queries.ts');
  const cache = new QueryClient();
  const graph = ['source-control', 'http://host', 'workspace', '.', 'graph', 'auto'];
  const other = ['source-control', 'http://host', 'other', '.', 'graph', 'auto'];
  const pages = { pages: [{ commits: ['head'] }, { commits: ['older'] }], pageParams: [0, 100] };
  cache.setQueryData(graph, pages);
  cache.setQueryData(other, pages);
  await invalidateGitWorkspace(cache, 'workspace');
  assert.deepEqual(cache.getQueryData(graph), { pages: [{ commits: ['head'] }], pageParams: [0] });
  assert.equal(cache.getQueryState(graph)?.isInvalidated, true);
  assert.deepEqual(cache.getQueryData(other), pages);
  cache.clear();
});


test('an event-driven Git bar can use a slower recovery poll while visible', () => {
  const interval = gitResourceQueryOptions('workspace', 'http://runtime.test', 'status', {
    enabled: true, poll: 60_000, visible: true,
  });
  assert.equal(interval.refetchInterval, 60_000);
  assert.equal(gitResourceQueryOptions('workspace', 'http://runtime.test', 'status', {
    enabled: true, poll: 60_000, visible: false,
  }).refetchInterval, false);
});
