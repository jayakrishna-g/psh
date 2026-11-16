import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient } from '@tanstack/react-query';
import { spaceCachedQueryOptions } from '../src/renderer/src/lib/space-query-cache.ts';
import { getPipelineDigest } from '../src/renderer/src/features/mr-hub/lib/pipeline-context.ts';
import type { MrPipelineStatus } from '../src/renderer/src/features/mr-hub/api.ts';

const owner = { accountId: 'alice', spaceId: 'local', runtimeUrl: 'http://runtime.test', generation: 1 };
const mr = { project_id: 5, iid: 1, sha: 'current-head' };
const failure: MrPipelineStatus = { pipelines: [], latest: {
  id: 7, sha: 'current-head', status: 'failed', jobs: [{ id: 1, name: 'unit', stage: 'test', status: 'failed' }],
  jenkins_jobs: [], failed_jobs: [], failure_details: [{ id: 1, name: 'unit', stage: 'test', status: 'failed', trace_tail: 'Private build failure: expected 1 to equal 2' }],
} };

function query(client: QueryClient, overrides: Partial<typeof owner> = {}, payload = failure) {
  const scope = { ...owner, ...overrides };
  return spaceCachedQueryOptions({
    queryClient: client, scope: { accountId: scope.accountId, spaceId: scope.spaceId, resource: ['mr-hub', 'pipeline-status', 5, 1] },
    queryKey: ['mr-hub', 'pipeline-status', 5, 1, scope.runtimeUrl], generation: scope.generation,
    enabled: true, queryFn: async () => payload,
  });
}

test('pipeline prompt context derives from the exact account, Space, endpoint, generation and MR read', async t => {
  const client = new QueryClient(); t.after(() => client.clear());
  await client.fetchQuery(query(client));
  assert.match(getPipelineDigest(client, owner, mr) ?? '', /test → unit/);
  assert.match(getPipelineDigest(client, owner, mr) ?? '', /Private build failure/);
  for (const foreign of [{ accountId: 'bob' }, { spaceId: 'remote' }, { runtimeUrl: 'http://other.test' }, { generation: 2 }]) {
    assert.equal(getPipelineDigest(client, { ...owner, ...foreign }, mr), null);
  }
  assert.equal(getPipelineDigest(client, owner, { ...mr, iid: 2 }), null);
  assert.equal(getPipelineDigest(client, owner, { ...mr, sha: 'new-head' }), null);
  client.clear();
  assert.equal(getPipelineDigest(client, owner, mr), null, 'No second module cache survives eviction');
});

test('pipeline actions never use failed, invalidated, old or in-flight refresh data', async t => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); t.after(() => client.clear());
  const options = query(client);
  await client.fetchQuery(options);
  await client.invalidateQueries({ queryKey: options.queryKey });
  assert.equal(getPipelineDigest(client, owner, mr), null);
  await client.fetchQuery(options);
  await assert.rejects(client.fetchQuery({ ...options, queryFn: async () => { throw new Error('offline'); } }));
  assert.equal(getPipelineDigest(client, owner, mr), null, 'A retained last-known failure is presentation only');
  let release!: (data: MrPipelineStatus) => void;
  const pending = client.fetchQuery({ ...options, queryFn: () => new Promise<MrPipelineStatus>(resolve => { release = resolve; }) });
  assert.equal(getPipelineDigest(client, owner, mr), null);
  release(failure); await pending;
  assert.match(getPipelineDigest(client, owner, mr) ?? '', /unit/);
  client.setQueryData(options.queryKey, failure, { updatedAt: Date.now() - 60_000 });
  assert.equal(getPipelineDigest(client, owner, mr), null);
});

test('a verified green or missing pipeline clears failures without opening the Build tab again', async t => {
  const client = new QueryClient(); t.after(() => client.clear());
  await client.fetchQuery(query(client));
  assert.match(getPipelineDigest(client, owner, mr) ?? '', /unit/);
  await client.fetchQuery(query(client, {}, { pipelines: [], latest: { ...failure.latest!, status: 'success', jobs: [], failure_details: [] } }));
  assert.equal(getPipelineDigest(client, owner, mr), null);
  await client.fetchQuery(query(client, {}, { pipelines: [], latest: null }));
  assert.equal(getPipelineDigest(client, owner, mr), null);
});
