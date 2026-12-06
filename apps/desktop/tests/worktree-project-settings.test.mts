import assert from 'node:assert/strict';
import test from 'node:test';
import { WorktreeWorkspaceLifecycle } from '../src/main/services/git/worktree-workspace.ts';
import { RuntimeHostGitTransport } from '../src/main/services/git/runtime.ts';
import { buildRemoteHostId } from '../src/main/ssh/host-connection.ts';
import { ProjectSettingsSync } from '../src/main/services/project-settings.ts';

const LOOK = { icon: 'rocket', color: 'blue' } as const;

function setup(t: test.TestContext, { remote = false, appearance = LOOK as unknown } = {}) {
  const source = remote
    ? { id: 'source', kind: 'ssh', label: 'cairnly', appearance, host: 'build.test', user: 'dev', port: 22 }
    : { id: 'source', kind: 'local', label: 'cairnly', appearance };
  const created = { workspaceId: 'created', workspaceRoot: '/wt/cairnly-grizzly', worktree: { sourceWorkspaceId: 'source' }, gitWorktree: {}, warnings: [] };
  const events: string[] = [];
  const writes: Array<[string, unknown]> = [];
  let finishCreatedSettings!: () => void;
  const createdSettingsWritten = new Promise<void>((resolve) => { finishCreatedSettings = resolve; });
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    const settings = new URL(request.url).pathname.match(/^\/api\/workspaces\/([^/]+)\/settings$/);
    if (settings) {
      events.push(`settings:${settings[1]}`);
      writes.push([settings[1], await request.json()]);
      if (settings[1] === 'created') finishCreatedSettings();
      return Response.json({ version: 1 });
    }
    events.push('runtime:create');
    return new Response(JSON.stringify(created), { headers: { 'Content-Type': 'application/json' } });
  });
  const updates: Array<[string, unknown]> = [];
  const connection = { connected: true, runtimeUrl: 'http://runtime.test', generation: 0 };
  const owner = { accountId: 'alice', runtimeUrl: connection.runtimeUrl, generation: 0 };
  const orchestrator = {
    getLocalRuntimeUrl: () => connection.runtimeUrl,
    isRuntimeTrulyReady: () => connection.connected,
    getLocalRuntimeConnection: () => connection,
    assertExperimentalFeatureEnabled() {},
    captureWorkspaceAttachmentScope: (_kind: string, accountId: string) => {
      if (accountId !== owner.accountId) throw new Error('superseded account');
      return () => true;
    },
    getWorkspaceManager: () => ({
      getLocalWorkspaceById: () => remote ? null : source,
      getRemoteWorkspaceById: () => remote ? source : null,
    }),
    listLocalWorkspaces: () => [{ id: 'created', label: 'cairnly-grizzly', workspace_root: created.workspaceRoot }],
    attachLocalWorkspace: async () => ({ workspaceId: 'created' }),
    updateLocalWorkspace: async (id: string, patch: unknown) => { updates.push([id, patch]); },
  };
  const remotes = {
    listHosts: () => remote ? [{ ...source, ...connection, id: buildRemoteHostId(source as never) }] : [],
    connectHost: async () => { assert.fail('Creating a worktree must not reconnect or change its Space'); },
    addWorkspace: async () => ({ ...source, id: 'created', label: 'cairnly-grizzly' }),
    updateWorkspace: (id: string, patch: { appearance: unknown }) => {
      updates.push([id, patch]);
      return { ...source, id, label: 'cairnly-grizzly', appearance: patch.appearance };
    },
  };
  const projectSettings = new ProjectSettingsSync(async () => connection);
  const warnings: string[] = [];
  const runtime = new RuntimeHostGitTransport(orchestrator as never, remotes as never);
  const service = new WorktreeWorkspaceLifecycle(
    orchestrator as never, runtime, remotes as never, (message) => warnings.push(message), projectSettings,
  );
  return { service, events, updates, writes, warnings, remotes, owner, createdSettingsWritten };
}

for (const remote of [false, true]) {
  test(`a ${remote ? 'SSH' : 'local'} worktree imports its project's settings and keeps its own name`, async (t) => {
    const context = setup(t, { remote });
    const result = await context.service.create('source', { workspaceName: 'cairnly-grizzly', branchName: 'cairnly-grizzly' }, context.owner);
    await context.createdSettingsWritten;
    // The source's settings.json is written before Runtime copies it.
    assert.deepEqual(context.events.slice(0, 2), ['settings:source', 'runtime:create']);
    assert.deepEqual(context.writes[0], ['source', { label: 'cairnly', appearance: LOOK }]);
    assert.deepEqual(context.updates, [['created', { appearance: LOOK }]]);
    assert.deepEqual(context.writes[1], ['created', { label: 'cairnly-grizzly', appearance: LOOK }]);
    assert.deepEqual((result as { appearance?: unknown }).appearance, LOOK);
    assert.deepEqual(context.warnings, []);
  });
}

test('a project without a custom look imports nothing into the new record', async (t) => {
  const context = setup(t, { appearance: null });
  await context.service.create('source', { workspaceName: 'cairnly-otter', branchName: 'cairnly-otter' }, context.owner);
  await context.createdSettingsWritten;
  assert.deepEqual(context.updates, []);
  assert.deepEqual(context.writes[1], ['created', { label: 'cairnly-otter', appearance: null }]);
});

test('a failed look import never fails the created worktree', async (t) => {
  const context = setup(t, { remote: true });
  context.remotes.updateWorkspace = () => { throw new Error('store locked'); };
  const result = await context.service.create('source', { workspaceName: 'cairnly-lynx', branchName: 'cairnly-lynx' }, context.owner);
  assert.equal(result.id, 'created');
  assert.match(context.warnings[0] ?? '', /created without its project's look/);
});

test('settings.json writes go to the runtime only while connected, and failures only warn', async (t) => {
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    requests.push({ method: request.method, path: new URL(request.url).pathname, body: await request.json() });
    return new Response(JSON.stringify({ version: 1 }), { status, headers: { 'Content-Type': 'application/json' } });
  });
  const warnings: unknown[] = [];
  let connected = false;
  const sync = new ProjectSettingsSync(async () => ({ connected, runtimeUrl: connected ? 'http://runtime.test' : null }), (message) => warnings.push(message));

  await sync.write('ws_1', { label: 'cairnly' });
  assert.deepEqual(requests, [], 'a disconnected host is never contacted');

  connected = true;
  await sync.write('ws_1', { label: 'cairnly', appearance: LOOK });
  assert.deepEqual(requests[0], { method: 'PATCH', path: '/api/workspaces/ws_1/settings', body: { label: 'cairnly', appearance: LOOK } });

  status = 404; // an older runtime without the endpoint
  await assert.doesNotReject(sync.write('ws_1', { label: 'cairnly' }));
  assert.equal(warnings.length, 1);
});

test('existing projects get their settings.json once per session, retried only while unreachable', async (t) => {
  const paths: string[] = [];
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (request: Request) => {
    paths.push(new URL(request.url).pathname);
    return new Response(JSON.stringify({ version: 1 }), { status, headers: { 'Content-Type': 'application/json' } });
  });
  const reachable = new Set<string>(['ws_a']);
  const sync = new ProjectSettingsSync(async (id) => ({
    connected: reachable.has(id),
    runtimeUrl: reachable.has(id) ? 'http://runtime.test' : null,
  }), () => {});
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const projects = [{ id: 'ws_a', label: 'a' }, { id: 'ws_b', label: 'b' }];

  sync.backfillOnce(projects);
  await settle();
  assert.deepEqual(paths, ['/api/workspaces/ws_a/settings']);

  // ws_b's host connects; ws_a is already done.
  reachable.add('ws_b');
  status = 404;
  sync.backfillOnce(projects);
  await settle();
  assert.deepEqual(paths, ['/api/workspaces/ws_a/settings', '/api/workspaces/ws_b/settings']);

  // ws_b refused (an older runtime): not retried this session.
  sync.backfillOnce(projects);
  await settle();
  assert.equal(paths.length, 2);
});
