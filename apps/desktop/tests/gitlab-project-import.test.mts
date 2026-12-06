import assert from 'node:assert/strict';
import test from 'node:test';
import { configureRuntimeAuthToken } from 'cairnly-runtime-bindings/node';
import { GitlabProjectImportService } from '../src/main/services/git/import-gitlab-project.ts';
import { RuntimeHostGitTransport } from '../src/main/services/git/runtime.ts';

const request = {
  target: { kind: 'local' as const }, projectName: 'Project',
  owner: { accountId: 'alice', runtimeUrl: 'http://local-clone.test', generation: 1 },
  configuredGitlabUrl: 'https://gitlab.test', cloneUrl: 'https://gitlab.test/group/repo.git',
  cloneRoot: '~/Code', projectPath: 'group/repo', token: 'fake-private-credential',
};
const result = { workspaceId: 'runtime-clone', workspaceRoot: '/runtime-home/Code/group/repo' };

function fixture(t: any) {
  let localUrl: string | null = 'http://local-clone.test';
  let localReady = true;
  let localGeneration = 1;
  let failAttach = false;
  let session = 0;
  let focusedProject = 'original-project';
  let beforeSshAttachment: (() => Promise<void>) | undefined;
  const hosts = [{ id: 'host1', host: 'remote.test', user: 'dev', port: 2022, identityFile: '/key', configAlias: 'devbox', connected: false, runtimeUrl: null as string | null, generation: 1 }];
  const attached: any[] = [];
  const connects: string[] = [];
  const orchestrator = {
    getLocalRuntimeUrl: () => localUrl,
    getLocalRuntimeConnection: () => ({ runtimeUrl: localReady ? localUrl : null, generation: localGeneration }),
    isRuntimeTrulyReady: () => localReady,
    assertExperimentalFeatureEnabled: () => {},
    captureWorkspaceAttachmentScope: (_kind: string, accountId = 'alice') => {
      if (accountId !== 'alice') throw new Error('Project import account was superseded.');
      const owner = session;
      return () => owner === session;
    },
    attachLocalWorkspace: async (path: string, url: string, label: string, isCurrent: () => boolean) => {
      if (failAttach || !isCurrent()) throw new Error('attach failed');
      attached.push([path, url, label]);
      return { workspaceId: 'desktop-local' };
    },
    initializeForWorkspace: async (...args: unknown[]) => {
      if (failAttach) throw new Error('window failed');
      focusedProject = 'desktop-local';
      attached.push(args);
      return { workspaceId: 'desktop-local' };
    },
  };
  const ssh = {
    listHosts: () => hosts,
    connectHost: async (id: string) => {
      connects.push(id);
      hosts[0].runtimeUrl = 'http://ssh-clone.test'; hosts[0].connected = true;
      return { runtimeUrl: hosts[0].runtimeUrl };
    },
    addWorkspace: async (input: unknown, options: { shouldPersist?: () => boolean } = {}) => {
      await beforeSshAttachment?.();
      if (options.shouldPersist && !options.shouldPersist()) throw new Error('attachment superseded');
      if (failAttach) throw new Error('attach failed');
      attached.push(input);
      return { id: 'desktop-ssh' };
    },
  };
  const requests: Request[] = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (req: Request) => {
    requests.push(req.clone());
    return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
  });
  const runtime = new RuntimeHostGitTransport(orchestrator as any, ssh as any);
  const service = new GitlabProjectImportService(runtime, orchestrator as any, ssh as any);
  return { service, runtime, requests, fetch, attached, connects, hosts,
    focus: (id: string) => { focusedProject = id; }, focused: () => focusedProject,
    changeSession: () => { session += 1; },
    beforeSshAttachment: (wait: () => Promise<void>) => { beforeSshAttachment = wait; },
    restartLocal: () => { localGeneration += 1; },
    disconnect: () => { localUrl = null; }, setLocalReady: (ready: boolean) => { localReady = ready; },
    failAttach: () => { failAttach = true; } };
}

test('local and SSH imports use one authenticated Runtime clone API before Desktop attachment', async (t) => {
  const f = fixture(t);
  f.hosts[0].connected = true;
  f.hosts[0].runtimeUrl = 'http://ssh-clone.test';
  configureRuntimeAuthToken('local-auth', 'http://local-clone.test');
  configureRuntimeAuthToken('remote-auth', 'http://ssh-clone.test');
  assert.deepEqual(await f.service.create(request), { workspaceId: 'desktop-local', kind: 'local' });
  assert.deepEqual(await f.service.create({ ...request, owner: { ...request.owner, runtimeUrl: 'http://ssh-clone.test' }, target: { kind: 'ssh', hostId: 'host1' } }), { workspaceId: 'desktop-ssh', kind: 'ssh' });
  assert.deepEqual(f.requests.map(r => new URL(r.url).host), ['local-clone.test', 'ssh-clone.test']);
  assert.deepEqual(f.requests.map(r => r.headers.get('Authorization')), ['Bearer local-auth', 'Bearer remote-auth']);
  for (const req of f.requests) {
    assert.equal(new URL(req.url).pathname, '/api/git/clone');
    assert.deepEqual(await req.json(), {
      configuredGitlabUrl: request.configuredGitlabUrl, cloneUrl: request.cloneUrl,
      cloneRoot: request.cloneRoot, projectPath: request.projectPath, token: request.token,
    });
    assert.ok(!req.url.includes(request.token));
  }
  assert.deepEqual(f.connects, []);
  assert.deepEqual(f.attached, [[result.workspaceRoot, 'http://local-clone.test', 'Project'], {
    label: 'Project', host: 'remote.test', user: 'dev', port: 2022, remoteRoot: result.workspaceRoot,
    identityFile: '/key', configAlias: 'devbox',
  }]);
});

test('a local clone finishing after a Space switch attaches without taking focus', async (t) => {
  const f = fixture(t);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  f.fetch.mock.mockImplementationOnce(async () => { await gate; return Response.json(result); });
  const importing = f.service.create(request);
  await new Promise(resolve => setImmediate(resolve));
  f.focus('remote-project');
  finish();
  assert.deepEqual(await importing, { workspaceId: 'desktop-local', kind: 'local' });
  assert.equal(f.focused(), 'remote-project');
});

test('a clone from an expired account or SSH generation is preserved but never attached', async (t) => {
  for (const change of ['account', 'endpoint'] as const) {
    const f = fixture(t);
    f.hosts[0].connected = true;
    f.hosts[0].runtimeUrl = 'http://ssh-clone.test';
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    f.fetch.mock.mockImplementationOnce(async () => { await gate; return Response.json(result); });
    const importing = f.service.create({ ...request, owner: { ...request.owner, runtimeUrl: 'http://ssh-clone.test' }, target: { kind: 'ssh', hostId: 'host1' } });
    await new Promise(resolve => setImmediate(resolve));
    if (change === 'account') f.changeSession();
    else f.hosts[0].generation += 1; // Reused tunnel URL is still a new connection.
    finish();
    await assert.rejects(importing, /Repository was cloned at .*Reopen that folder/);
    assert.deepEqual(f.attached, []);
    assert.equal(f.fetch.mock.callCount(), 1, 'Stale attachment neither retries nor deletes the clone');
    t.mock.restoreAll();
  }
});

test('retirement during SSH attachment preserves the clone without persisting a project', async t => {
  for (const change of ['account', 'endpoint'] as const) {
    const f = fixture(t);
    f.hosts[0].connected = true;
    f.hosts[0].runtimeUrl = 'http://ssh-clone.test';
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const attaching = new Promise<void>(resolve => { started = resolve; });
    f.beforeSshAttachment(async () => { started(); await gate; });
    const importing = f.service.create({ ...request, owner: { ...request.owner, runtimeUrl: 'http://ssh-clone.test' }, target: { kind: 'ssh', hostId: 'host1' } });
    await attaching;
    if (change === 'account') f.changeSession();
    else f.hosts[0].generation += 1;
    release();
    await assert.rejects(importing, /Repository was cloned at .*Reopen that folder/);
    assert.deepEqual(f.attached, [], 'A post-clone attachment must retain the original import authority until persistence');
    assert.equal(f.fetch.mock.callCount(), 1, 'Recovery must neither delete nor repeat the clone');
    t.mock.restoreAll();
  }
});

test('an IPC import queued for another account or endpoint is rejected before sending credentials', async t => {
  const f = fixture(t);
  for (const owner of [
    { ...request.owner, accountId: 'bob' },
    { ...request.owner, runtimeUrl: 'http://retired.test' },
  ]) await assert.rejects(f.service.create({ ...request, owner }), /superseded/);
  assert.equal(f.fetch.mock.callCount(), 0);
});

test('a queued local import cannot send credentials to a replacement daemon at the same address', async t => {
  const f = fixture(t);
  f.restartLocal();
  await assert.rejects(f.service.create(request), /superseded/);
  assert.equal(f.fetch.mock.callCount(), 0);
  assert.deepEqual(f.attached, []);
});

test('an import queued before disconnect does not reconnect or send credentials', async t => {
  const f = fixture(t);
  await assert.rejects(f.service.create({ ...request, owner: { ...request.owner, runtimeUrl: 'http://ssh-clone.test' }, target: { kind: 'ssh', hostId: 'host1' } }), /disconnected/);
  assert.deepEqual(f.connects, []);
  assert.equal(f.fetch.mock.callCount(), 0);
});

test('read-only discovery does not connect hosts, and missing endpoints never fall back to native Git', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.runtime.client('host1'), /disconnected/);
  assert.deepEqual(f.connects, []);
  await assert.rejects(f.runtime.client('unknown', true), /Unknown SSH host/);
  f.disconnect();
  await assert.rejects(f.service.create(request), /disconnected/);
  assert.equal(f.fetch.mock.callCount(), 0);
});

test('local host Git refuses a retained URL during restart while SSH remains available', async (t) => {
  const f = fixture(t);
  f.setLocalReady(false);
  f.hosts[0].connected = true;
  f.hosts[0].runtimeUrl = 'http://ssh-clone.test';

  await assert.rejects(f.runtime.client(), /disconnected/);
  assert.equal((await f.runtime.client('host1')).runtimeUrl, 'http://ssh-clone.test');
  assert.equal(f.fetch.mock.callCount(), 0);
});

test('failed clone does not retry or attach, and failed attachment preserves Runtime clone', async (t) => {
  const f = fixture(t);
  f.fetch.mock.mockImplementationOnce(async () => new Response(JSON.stringify({ detail: 'clone failed' }), { status: 503 }));
  await assert.rejects(f.service.create(request), /clone failed/);
  assert.equal(f.fetch.mock.callCount(), 1);
  assert.deepEqual(f.attached, []);
  f.failAttach();
  await assert.rejects(f.service.create(request), /Repository was cloned at .*Reopen that folder/);
  assert.equal(f.fetch.mock.callCount(), 2);
});
