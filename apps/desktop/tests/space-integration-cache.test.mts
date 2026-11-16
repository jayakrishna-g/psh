import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { getSpaceCacheSnapshot, spaceCachedQueryOptions } from '../src/renderer/src/lib/space-query-cache.ts';
import * as integrations from '../src/renderer/src/lib/space-integration-cache.ts';

const owner = { accountId: 'alice', spaceId: 'build', service: 'gitlab' as const };
const options = (client: QueryClient, resource: readonly unknown[], generation = 2, scope = owner) => ({ ...spaceCachedQueryOptions({
  queryClient: client, scope: { ...scope, resource }, generation,
  queryKey: [...resource, 'http://runtime.test'], enabled: true, queryFn: async () => 'old identity',
}), gcTime: Infinity });

test('credential changes advance only the owning integration lifetime even when no remote views are cached', async () => {
  const client = new QueryClient();
  try {
    const revision = integrations.getSpaceIntegrationRevision(client, owner);
    await integrations.resetSpaceIntegrationCache(client, owner);
    assert.notEqual(integrations.getSpaceIntegrationRevision(client, owner), revision, 'Local component drafts and captured intents need a new credential lifetime, not just empty query data');
    const next = integrations.getSpaceIntegrationRevision(client, owner);
    await integrations.resetSpaceIntegrationCache(client, owner);
    assert.notEqual(integrations.getSpaceIntegrationRevision(client, owner), next);
    assert.equal(integrations.getSpaceIntegrationRevision(client, { ...owner, service: 'harness' }), 0);
    assert.equal(integrations.getSpaceIntegrationRevision(client, { ...owner, accountId: 'bob' }), 0);
    assert.equal(integrations.getSpaceIntegrationRevision(client, { ...owner, spaceId: 'research' }), 0);
  } finally { client.clear(); }
});

test('credential retirement clears older generations and late reads without dropping mounted observers', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const previous = options(client, ['mr-hub', 'list', 'mine'], 1);
  const current = options(client, ['mr-hub', 'list', 'mine']);
  await client.fetchQuery(previous);
  await client.fetchQuery(current);
  let finishOld!: (data: string) => void;
  let finishNew!: (data: string) => void;
  let requests = 0;
  const observer = new QueryObserver(client, { ...current, queryFn: ({ signal }) => {
    requests++;
    return new Promise<string>(resolve => {
      const finish = (data: string) => { if (!signal.aborted) resolve(data); };
      if (requests === 1) finishOld = finish; else finishNew = finish;
    });
  } });
  const unsubscribe = observer.subscribe(() => {});
  try {
    const reset = integrations.resetSpaceIntegrationCache(client, owner);
    assert.equal(observer.getCurrentResult().data, undefined, 'Mounted content cannot keep the previous identity during refresh');
    assert.equal(getSpaceCacheSnapshot(client, previous.meta), undefined, 'Old generations cannot be borrowed again');
    assert.equal(requests, 2, 'The mounted query restarts using the new credential');
    finishOld('late old response');
    finishNew('new identity');
    await reset;
    assert.equal(observer.getCurrentResult().data, 'new identity');
    assert.equal(client.getQueryData(previous.queryKey), undefined);
    assert.equal(client.getQueryCache().find({ queryKey: current.queryKey })?.getObserversCount(), 1);
  } finally { unsubscribe(); client.clear(); }
});

test('credential reset rejects a transport that ignores cancellation and preserves unrelated owners and services', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const preserved = [
    options(client, ['mr-hub', 'list'], 2, { ...owner, accountId: 'bob' }),
    options(client, ['mr-hub', 'list'], 2, { ...owner, spaceId: 'research' }),
    options(client, ['scheduled-tasks', 'list']), options(client, ['harness', 'deploys']),
    options(client, ['git-repositories']), options(client, ['mr-hub', 'checkout-workspace', '/repo']),
    options(client, ['mr-hub', 'existing-chat', '1!2', '/repo']),
  ];
  await Promise.all(preserved.map(query => client.fetchQuery(query)));
  let finish!: (data: string) => void;
  const late = { ...options(client, ['gitlab-projects', 'https://gitlab.test']),
    ...spaceCachedQueryOptions({ queryClient: client, scope: { ...owner, resource: ['gitlab-projects', 'https://gitlab.test'] }, generation: 2,
      queryKey: ['gitlab-projects', 'http://runtime.test'], enabled: true, queryFn: () => new Promise<string>(resolve => { finish = resolve; }),
    }), gcTime: Infinity,
  };
  const pending = client.fetchQuery(late).catch(() => undefined);
  try {
    await integrations.resetSpaceIntegrationCache(client, owner);
    finish('late private repositories');
    await pending;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(client.getQueryData(late.queryKey), undefined);
    assert.equal(getSpaceCacheSnapshot(client, late.meta), undefined);
    preserved.forEach(query => assert.equal(client.getQueryData(query.queryKey), 'old identity'));
  } finally { client.clear(); }
});

test('Harness reset retires both eager pipeline traces and separately loaded logs, not GitLab reviews or other services', async () => {
  const client = new QueryClient();
  const resources = [
    ['harness', 'status'], ['harness', 'deploys'], ['mr-hub', 'pipeline-status', 1, 2], ['mr-hub', 'job-log', 1, 2, 'build'],
    ['mr-hub', 'list'], ['mr-hub', 'changes', 1, 2], ['gitlab-projects', 'https://gitlab.test'], ['scheduled-tasks', 'list'],
  ];
  const queries = resources.map(resource => options(client, resource));
  await Promise.all(queries.map(query => client.fetchQuery(query)));
  try {
    await integrations.resetSpaceIntegrationCache(client, { ...owner, service: 'harness' });
    assert.deepEqual(queries.map(query => client.getQueryData(query.queryKey)), [undefined, undefined, undefined, undefined, 'old identity', 'old identity', 'old identity', 'old identity']);
  } finally { client.clear(); }
});

test('failed refresh cannot resurrect the removed identity, while an acknowledged status is published without another read', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const status = options(client, ['mr-hub', 'gitlab-status']);
  const olderStatus = options(client, ['mr-hub', 'gitlab-status'], 1);
  const list = options(client, ['mr-hub', 'list']);
  await Promise.all([status, olderStatus, list].map(query => client.fetchQuery(query)));
  let statusReads = 0;
  const statusObserver = new QueryObserver(client, { ...status, staleTime: Infinity, queryFn: async () => { statusReads++; return 'unexpected status'; } });
  const listObserver = new QueryObserver(client, { ...list, queryFn: async () => { throw new Error('new identity unavailable'); } });
  const stopStatus = statusObserver.subscribe(() => {});
  const stopList = listObserver.subscribe(() => {});
  try {
    await integrations.resetSpaceIntegrationCache(client, owner, { queryKey: status.queryKey, data: 'acknowledged new status' });
    assert.equal(statusObserver.getCurrentResult().data, 'acknowledged new status');
    assert.equal(statusReads, 0);
    assert.equal(client.getQueryData(olderStatus.queryKey), undefined);
    assert.equal(listObserver.getCurrentResult().isError, true);
    assert.equal(getSpaceCacheSnapshot(client, list.meta), undefined);
  } finally { stopStatus(); stopList(); client.clear(); }
});
