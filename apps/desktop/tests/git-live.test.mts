import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient } from '@tanstack/react-query';
Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: {} } });
test('file events refresh status, metadata resets history, and cleanup cancels pending work', async () => {
  const { subscribeGitChanges } = await import('../src/renderer/src/features/git/state/git-live.ts');
  const client = new QueryClient();
  const status = ['source-control', 'url', 'ws', '.', 'status'];
  const graph = ['source-control', 'url', 'ws', '.', 'graph', 'auto'];
  const other = ['source-control', 'other-url', 'ws', '.', 'status'];
  for (const key of [status, graph, other]) client.setQueryData(key, { value: 1 });
  let listener: (event: any) => void = () => {};
  const stop = subscribeGitChanges(client, 'ws', 'url', cb => { listener = cb; return () => {}; }, 5);
  const pause = () => new Promise(resolve => setTimeout(resolve, 30));
  listener({ workspace_id: 'ws', paths: ['.git/index.lock', '.git/objects/aa/bb'], resync: false });
  await pause();
  assert.equal(client.getQueryState(status)?.isInvalidated, false);
  listener({ workspace_id: 'ws', paths: ['src/a.ts'], resync: false });
  listener({ workspace_id: 'ws', paths: ['src/b.ts'], resync: false });
  await pause();
  assert.equal(client.getQueryState(status)?.isInvalidated, true);
  assert.ok(client.getQueryData(graph));
  assert.equal(client.getQueryState(other)?.isInvalidated, false);
  listener({ workspace_id: 'ws', paths: [], resync: false, git: 'all' });
  await pause();
  assert.equal(client.getQueryState(graph)?.isInvalidated, true);
  assert.ok(client.getQueryData(graph), 'history stays visible while it refreshes');
  client.setQueryData(status, {});
  listener({ workspace_id: 'ws', paths: ['new.txt'], resync: false });
  stop();
  await pause();
  assert.equal(client.getQueryState(status)?.isInvalidated, false);
  client.clear();
});

test('Git metadata classification ignores noise and distinguishes index from refs and conflicts', async () => {
  const { gitChangeScope } = await import('../src/renderer/src/features/git/state/git-live.ts');
  for (const [paths, expected] of [
    [['.git/index'], 'index'], [['nested/.git/HEAD'], 'all'],
    [['.git/refs/heads/main'], 'all'], [['.git/packed-refs'], 'all'],
    [['.git/rebase-merge/head-name'], 'all'], [['.git/MERGE_HEAD'], 'all'],
    [['.git/index.lock', '.git/objects/aa/hash', '.git/logs/HEAD'], undefined],
    [['.git'], 'all'], [['.gitignore'], 'index'], [['file.txt'], 'index'],
  ] as const) {
    assert.equal(gitChangeScope({ workspace_id: 'ws', paths: [...paths], resync: false }), expected);
  }
  assert.equal(gitChangeScope({ workspace_id: 'ws', paths: [], resync: true }), 'all');
});

test('multiple panels share refresh work and release their subscription only after the last closes', async () => {
  const { subscribeGitChanges } = await import('../src/renderer/src/features/git/state/git-live.ts');
  const client = new QueryClient();
  let watches = 0;
  let stops = 0;
  const watch = () => { watches++; return () => { stops++; }; };
  const a = subscribeGitChanges(client, 'ws', 'url', watch);
  const b = subscribeGitChanges(client, 'ws', 'url', watch);
  assert.equal(watches, 1);
  a();
  assert.equal(stops, 0);
  b();
  assert.equal(stops, 1);
  a();
  assert.equal(stops, 1);
  client.clear();
});
