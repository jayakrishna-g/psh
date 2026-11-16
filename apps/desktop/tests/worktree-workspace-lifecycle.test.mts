import assert from 'node:assert/strict';
import test from 'node:test';
import { WorktreeWorkspaceLifecycle } from '../src/main/services/git/worktree-workspace.ts';
import { RuntimeHostGitTransport } from '../src/main/services/git/runtime.ts';
import { buildRemoteHostId } from '../src/main/ssh/host-connection.ts';

function setup(t: test.TestContext, remote = false) {
  const source = remote
    ? { id: 'source', kind: 'ssh', host: 'build.test', user: 'dev', port: 2222, identityFile: '/keys/dev', configAlias: 'build' }
    : { id: 'source', kind: 'local' };
  const descriptor = { sourceWorkspaceId: 'source', sourceWorkspaceRoot: '/repo', gitCommonDir: '/repo/.git',
    branch: 'feature', baseRef: 'abc', path: '/runtime/worktrees/feature', workspaceName: 'Feature', creationId: 'created' };
  const created = { workspaceId: 'created', workspaceRoot: descriptor.path, worktree: descriptor, gitWorktree: {}, warnings: [] };
  const requests: Array<{ url: string; body: unknown }> = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (request: Request) => {
    requests.push({ url: request.url, body: await request.json() });
    return new Response(JSON.stringify(created), { headers: { 'Content-Type': 'application/json' } });
  });
  const attachments: unknown[] = [];
  const attachmentScopes: Array<() => boolean> = [];
  const connection = { connected: true, runtimeUrl: remote ? 'http://remote.test' : 'http://local.test', generation: 1 };
  const owner = { accountId: 'alice', runtimeUrl: connection.runtimeUrl, generation: 1 };
  let session = 1;
  const manager = {
    getLocalWorkspaceById: () => remote ? null : source,
    getRemoteWorkspaceById: () => remote ? source : null,

  };
  const orchestrator = {
    getWorkspaceManager: () => manager,
    assertExperimentalFeatureEnabled() {},
    isRuntimeTrulyReady: () => connection.connected,
    getLocalRuntimeUrl: () => connection.runtimeUrl,
    getLocalRuntimeConnection: () => connection,
    captureWorkspaceAttachmentScope: (_kind: string, account: string) => {
      if (account !== 'alice') throw new Error('superseded account');
      const captured = session;
      return () => captured === session;
    },
    listLocalWorkspaces: () => [{ id: 'created', label: 'Feature', workspace_root: created.workspaceRoot }],
    initializeForWorkspace: async (...args: unknown[]) => {
      attachments.push(args);
      return { workspaceId: created.workspaceId };
    },
    attachLocalWorkspace: async (...args: unknown[]) => {
      attachmentScopes.push(args[3] as () => boolean);
      attachments.push(args);
      return { workspaceId: created.workspaceId };
    },
  };
  const remotes = { listHosts: () => remote ? [{ ...source, ...connection, id: buildRemoteHostId(source as never) }] : [],
    connectHost: async () => { assert.fail('Worktree creation must not reconnect'); },
    addWorkspace: async (input: unknown, _options?: { shouldPersist: () => boolean }) => {
    attachmentScopes.push(_options!.shouldPersist);
    attachments.push(input);
    return { ...source, id: 'created', remoteRoot: created.workspaceRoot };
  } };
  const runtime = new RuntimeHostGitTransport(orchestrator as never, remotes as never);
  const service = new WorktreeWorkspaceLifecycle(orchestrator as never, runtime, remotes as never);
  return { service, requests, attachments, attachmentScopes, orchestrator, remotes, fetch, created, owner, connection, replaceSession: () => { session += 1; } };
}

test('creation publishes the committed project without activating a different Space', async (t) => {
  const context = setup(t);
  context.orchestrator.initializeForWorkspace = async () => {
    assert.fail('A completed worktree must not initialize or select a workspace');
  };
  const result = await context.service.create('source', { workspaceName: 'Feature', branchName: 'feature' }, context.owner);
  assert.equal(result.id, 'created');
  assert.equal(context.attachments.length, 1);
});

for (const remote of [false, true]) {
  test(`${remote ? 'SSH' : 'local'} creation attaches the Runtime result using one typed request`, async (t) => {
    const context = setup(t, remote);
    const request = { workspaceName: 'Feature', branchName: 'feature' };
    const result = await context.service.create('source', request, context.owner);
    assert.equal(result.id, 'created');
    assert.equal(context.requests.length, 1);
    assert.equal(new URL(context.requests[0].url).pathname, '/api/workspaces/source/git/worktree-workspaces');
    assert.deepEqual(context.requests[0].body, request);
    if (remote) {
      assert.deepEqual(context.attachments, [{ label: 'Feature', host: 'build.test', user: 'dev', port: 2222,
        remoteRoot: context.created.workspaceRoot, identityFile: '/keys/dev', configAlias: 'build' }]);
    } else {
      assert.deepEqual((context.attachments[0] as unknown[]).slice(0, 3), [context.created.workspaceRoot, context.owner.runtimeUrl, 'Feature']);
      assert.equal(context.attachments.length, 1);
      assert.deepEqual((result as any).worktree, context.created.worktree);
    }
    assert.equal(context.attachmentScopes[0](), true);
    context.connection.generation += 1;
    assert.equal(context.attachmentScopes[0](), false, 'Persistence is revoked by an endpoint generation change');
  });
}

test('a failed Desktop attachment preserves the Runtime workspace and provides its recovery path', async (t) => {
  const context = setup(t);
  context.orchestrator.attachLocalWorkspace = async () => { throw new Error('workspace attachment failed'); };
  await assert.rejects(context.service.create('source', { workspaceName: 'Feature', branchName: 'feature' }, context.owner),
    /Worktree was created at \/runtime\/worktrees\/feature.*Reopen that folder/);
  assert.equal(context.requests.length, 1);
});

test('a failed Runtime transaction does not create a Desktop workspace', async (t) => {
  const context = setup(t);
  context.fetch.mock.mockImplementation(async () => new Response(JSON.stringify({ detail: 'Branch already exists' }), {
    status: 409, headers: { 'Content-Type': 'application/json' },
  }));
  await assert.rejects(context.service.create('source', { workspaceName: 'Feature', branchName: 'feature' }, context.owner), /already exists/);
  assert.deepEqual(context.attachments, []);
});

for (const remote of [false, true]) {
  test(`${remote ? 'SSH' : 'local'} worktree creation rejects a superseded account or endpoint before Git writes`, async (t) => {
    const context = setup(t, remote);
    const request = { workspaceName: 'Feature', branchName: 'feature' };
    for (const owner of [{ ...context.owner, accountId: 'bob' }, { ...context.owner, generation: 0 }, { ...context.owner, runtimeUrl: 'http://wrong.test' }]) {
      await assert.rejects(context.service.create('source', request, owner), /superseded/);
    }
    assert.deepEqual(context.requests, []);
    assert.deepEqual(context.attachments, []);
  });

  test(`${remote ? 'SSH' : 'local'} completion after a replaced login preserves the committed folder without publishing it`, async (t) => {
    const context = setup(t, remote);
    context.fetch.mock.mockImplementation(async () => {
      context.replaceSession();
      return Response.json(context.created);
    });
    await assert.rejects(context.service.create('source', { workspaceName: 'Feature', branchName: 'feature' }, context.owner), /Worktree was created.*Reopen that folder/);
    assert.deepEqual(context.attachments, []);
  });

  test(`${remote ? 'SSH' : 'local'} worktree creation never reconnects an unavailable Runtime`, async (t) => {
    const context = setup(t, remote);
    context.connection.connected = false;
    await assert.rejects(context.service.create('source', { workspaceName: 'Feature', branchName: 'feature' }, context.owner), /disconnected/);
    assert.deepEqual(context.requests, []);
    assert.deepEqual(context.attachments, []);
  });

  for (const change of ['disconnect', 'restart', 'new-url']) {
    test(`${remote ? 'SSH' : 'local'} worktree completion after ${change} cannot attach to a replacement Runtime`, async (t) => {
      const context = setup(t, remote);
      context.fetch.mock.mockImplementation(async () => {
        if (change === 'disconnect') context.connection.connected = false;
        if (change === 'restart') context.connection.generation += 1;
        if (change === 'new-url') context.connection.runtimeUrl = 'http://replacement.test';
        return Response.json(context.created);
      });
      await assert.rejects(context.service.create('source', { workspaceName: 'Feature', branchName: 'feature' }, context.owner), /Worktree was created.*Reopen that folder/);
      assert.deepEqual(context.attachments, []);
    });
  }
}
