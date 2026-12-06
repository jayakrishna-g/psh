import assert from 'node:assert/strict';
import test from 'node:test';
import { RuntimeGitClient } from 'cairnly-runtime-bindings/git';
import { LegacyGitMetadataMigration, navigationRecord } from '../src/main/services/git/legacy-metadata.ts';
import { WorkspaceRepositoryIdentityService } from '../src/main/services/git/repository-identity.ts';
import { RuntimeGitTransport } from '../src/main/services/git/runtime.ts';
import { repositoryStateFor } from '../src/renderer/src/features/workspace/lib/repository-state.ts';
import type { StoredWorkspace } from '../src/main/config/store.ts';

const legacy = { sourceWorkspaceId: 'desktop-source', sourceWorkspaceRoot: '/repo', gitCommonDir: '/repo/.git',
  path: '/worktree', branch: 'old-branch', baseRef: 'main' };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
function fixture() {
  let rows = [{ id: 'workspace', kind: 'local', label: 'Original', workspaceRoot: '/worktree',
    workspaceKey: 'local://worktree', createdAt: 'before', updatedAt: 'before', worktree: legacy,
    gitIdentity: { branch: 'stale', remotes: [] } }] as StoredWorkspace[];
  let writes = 0;
  const store = { get: () => rows, set: (_key: string, next: StoredWorkspace[]) => { rows = next; writes++; } };
  return { store, migration: new LegacyGitMetadataMigration(store), rows: () => rows, writes: () => writes };
}

test('navigation projection hides legacy Git fields before Runtime is available', () => {
  const { rows } = fixture();
  const record = navigationRecord(rows()[0]);
  assert.equal(record.label, 'Original');
  assert.equal('worktree' in record, false);
  assert.equal('gitIdentity' in record, false);
  assert.equal('worktree' in rows()[0], true);
});

for (const status of ['adopted', 'already_owned', 'obsolete']) {
  test(`Runtime acknowledgement ${status} removes only legacy fields from Desktop`, async (t) => {
    const context = fixture();
    const requests: Request[] = [];
    t.mock.method(globalThis, 'fetch', async (request: Request) => {
      requests.push(request);
      assert.deepEqual(await request.json(), legacy);
      return json({ status, worktree: { branch: 'current' } });
    });
    await context.migration.migrate(new RuntimeGitClient('http://local.test', 'workspace'));
    assert.equal(new URL(requests[0].url).pathname, '/api/workspaces/workspace/git/worktree-metadata/adopt');
    assert.equal(requests.length, 1);
    assert.deepEqual(context.rows()[0], navigationRecord(fixture().rows()[0]));
    assert.equal(context.writes(), 1);
    await context.migration.migrate(new RuntimeGitClient('http://local.test', 'workspace'));
    assert.equal(requests.length, 1);
    assert.equal(context.writes(), 1);
  });
}

test('a failed import retains legacy data and retries against the new Runtime endpoint', async (t) => {
  const context = fixture();
  const hosts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    hosts.push(new URL(request.url).host);
    return hosts.length === 1 ? json({ detail: 'Runtime unavailable' }, 503) : json({ status: 'adopted' });
  });
  await assert.rejects(context.migration.migrate(new RuntimeGitClient('http://old.test', 'workspace')), /unavailable/);
  assert.deepEqual(context.rows()[0].worktree, legacy);
  assert.equal(context.writes(), 0);
  await context.migration.migrate(new RuntimeGitClient('http://new.test', 'workspace'));
  assert.deepEqual(hosts, ['old.test', 'new.test']);
  assert.equal(context.rows()[0].worktree, undefined);
});

test('concurrent imports share one request and preserve navigation edits during the response', async (t) => {
  const context = fixture();
  let reply!: (response: Response) => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    started();
    return new Promise<Response>((resolve) => { reply = resolve; });
  });
  const client = new RuntimeGitClient('http://host.test', 'workspace');
  const pending = [context.migration.migrate(client), context.migration.migrate(client)];
  await ready;
  context.store.set('workspaces', [{ ...context.rows()[0], label: 'Renamed while importing' }]);
  reply(json({ status: 'adopted' }));
  await Promise.all(pending);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(context.rows()[0].label, 'Renamed while importing');
  assert.equal(context.rows()[0].worktree, undefined);
});

test('a newer legacy descriptor is not discarded by an older acknowledgement', async (t) => {
  const context = fixture();
  t.mock.method(globalThis, 'fetch', async () => {
    context.store.set('workspaces', [{ ...context.rows()[0], worktree: { ...legacy, path: '/another' } }]);
    return json({ status: 'adopted' });
  });
  await context.migration.migrate(new RuntimeGitClient('http://host.test', 'workspace'));
  assert.equal(context.rows()[0].worktree?.path, '/another');
});

test('Runtime recovery provenance remains internal and is never re-imported as legacy metadata', async t => {
  const context = fixture();
  context.store.set('workspaces', [{ ...context.rows()[0], kind: 'local', worktreeMetadataSource: 'runtime' }]);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Recovery metadata must not be imported'); });

  await context.migration.migrate(new RuntimeGitClient('http://host.test', 'workspace'));

  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(context.rows()[0].worktree, legacy);
  assert.equal('gitIdentity' in context.rows()[0], false);
  const publicRecord = navigationRecord(context.rows()[0]);
  assert.equal('worktree' in publicRecord, false);
  assert.equal('worktreeMetadataSource' in publicRecord, false);
});

test('a delayed legacy acknowledgement cannot discard a newer Runtime recovery copy of the same descriptor', async t => {
  const context = fixture();
  t.mock.method(globalThis, 'fetch', async () => {
    context.store.set('workspaces', [{ ...context.rows()[0], kind: 'local', worktreeMetadataSource: 'runtime' }]);
    return json({ status: 'already_owned' });
  });

  await context.migration.migrate(new RuntimeGitClient('http://host.test', 'workspace'));

  assert.deepEqual(context.rows()[0].worktree, legacy);
  const record = context.rows()[0];
  assert.ok(record.kind === 'local');
  assert.equal(record.worktreeMetadataSource, 'runtime');
});

test('catalog UI reads retain available hosts and report per-workspace migration/disconnection failures', async (t) => {
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    const { workspaceIds } = await request.json();
    return json({ repositories: [], workspaces: workspaceIds.map((workspaceId: string) => ({
      workspaceId, workspaceRoot: '/repo', identity: { branch: 'live' }, worktree: null, error: null,
    })) });
  });
  const transport = new RuntimeGitTransport(async (id) => ({ connected: id !== 'offline', runtimeUrl: 'http://live.test' }));
  const service = new WorkspaceRepositoryIdentityService(transport, async (client) => {
    if (client.workspaceId === 'legacy-error') throw new Error('Legacy metadata import failed');
  });
  const result = await service.statesMany(['good', 'offline', 'legacy-error']);
  assert.equal(result.good.identity?.branch, 'live');
  assert.equal(result.good.runtimeUrl, 'http://live.test');
  assert.match(result.offline.error!, /disconnected/);
  assert.match(result['legacy-error'].error!, /import failed/);
  await assert.rejects(service.refreshMany(['good', 'offline']), /disconnected/);
});

test('workspace views discard endpoint-stale, disconnected, and errored Git snapshots', () => {
  const state = { workspaceId: 'ws', workspaceRoot: '/repo', runtimeUrl: 'http://old.test',
    identity: { branch: 'stale' }, worktree: { branch: 'stale' }, error: null } as any;
  assert.equal(repositoryStateFor({ ws: state }, 'ws', 'http://new.test'), null);
  assert.equal(repositoryStateFor({ ws: state }, 'ws', null), null);
  assert.equal(repositoryStateFor({ ws: state }, 'ws', 'http://old.test/'), state);
  assert.equal(repositoryStateFor({ ws: { ...state, error: 'Repository unavailable' } }, 'ws', 'http://old.test')?.worktree, null);
});
