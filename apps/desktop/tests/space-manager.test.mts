import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { build } from 'esbuild';

import type { DesktopStoreSchema, StoredRemoteWorkspace } from '../src/main/config/store.ts';
import { buildRemoteHostId } from '../src/main/ssh/host-connection.ts';
import { SpaceManager } from '../src/main/spaces/space-manager.ts';
import { LOCAL_SPACE_ID } from '../src/shared/space-types.ts';

const REMOTE_SPACE_ID = 'space_123456789abc';

test('Space pairing updates persist and older icon/name/color edits preserve the main-area color', () => {
  const store = fakeStore();
  const manager = new SpaceManager(store as never, { listHosts: () => [] } as never, localRuntime('http://local.test') as never);
  const paired = manager.updatePreferences(REMOTE_SPACE_ID, { name: 'Build', icon: 'server', color: '#A78BFA', surface: '#CCD0DA' });
  assert.equal(paired.spaces.find(space => space.id === REMOTE_SPACE_ID)?.surface, '#ccd0da');
  const renamed = manager.updatePreferences(REMOTE_SPACE_ID, { name: 'Build lab', icon: 'flask', color: '#45c995' });
  assert.equal(renamed.spaces.find(space => space.id === REMOTE_SPACE_ID)?.surface, '#ccd0da');
  assert.throws(() => manager.updatePreferences(REMOTE_SPACE_ID, { name: 'Build', icon: 'server', color: '#a78bfa', surface: 'red' }), /valid.*color/i);
});

// External Runtime lifecycle boundary; the real projection/publication is
// covered with Orchestrator in orchestrator-runtime-lifecycle.test.cjs.
function localRuntime(runtimeUrl: string | null) {
  return {
    captureWorkspaceAttachmentScope: () => () => true,
    getLocalRuntimeUrl: () => runtimeUrl,
    getLocalRuntimeConnection: () => ({
      runtimeUrl, connected: !!runtimeUrl, status: runtimeUrl ? 'connected' : 'idle', generation: 1, error: null,
    }),
    onLocalRuntimeChanged: () => () => {},
  };
}

function remoteWorkspace(): StoredRemoteWorkspace {
  return {
    id: 'ws_111111111111',
    kind: 'ssh',
    label: 'Cairnly',
    workspaceRoot: '/workspace/cairnly',
    workspaceKey: 'ssh://cairnly',
    remoteRoot: '/workspace/cairnly',
    host: 'build.internal',
    user: 'developer',
    port: 22,
    configAlias: 'build-box',
    spaceId: REMOTE_SPACE_ID,
    createdAt: '2026-08-31T00:00:00.000Z',
    updatedAt: '2026-08-31T00:00:00.000Z',
  };
}

function fakeStore() {
  const workspace = remoteWorkspace();
  const values = {
    workspaces: [workspace],
    spaces: [
      {
        id: LOCAL_SPACE_ID,
        kind: 'local',
        name: 'This Mac',
        lastActiveWorkspaceId: null,
        createdAt: '2026-08-31T00:00:00.000Z',
        updatedAt: '2026-08-31T00:00:00.000Z',
      },
      {
        id: REMOTE_SPACE_ID,
        kind: 'ssh',
        name: 'Build',
        host: workspace.host,
        user: workspace.user,
        port: workspace.port,
        configAlias: workspace.configAlias,
        lastActiveWorkspaceId: workspace.id,
        createdAt: '2026-08-31T00:00:00.000Z',
        updatedAt: '2026-08-31T00:00:00.000Z',
      },
    ],
    lastActiveWorkspaceId: null,
    lastActiveSpaceId: LOCAL_SPACE_ID,
    authenticatedUserId: 'alice',
  } as unknown as DesktopStoreSchema;
  const listeners = new Set<() => void>();
  return {
    values,
    get<K extends keyof DesktopStoreSchema>(key: K): DesktopStoreSchema[K] {
      return values[key];
    },
    set<K extends keyof DesktopStoreSchema>(key: K, value: DesktopStoreSchema[K]): void {
      values[key] = value;
      listeners.forEach((listener) => listener());
    },
    onDidAnyChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

class FakeSshService extends EventEmitter {
  connected = false;
  fail = false;
  readonly hostId = buildRemoteHostId(remoteWorkspace());

  listHosts() {
    return [{
      id: this.hostId,
      label: 'Build',
      host: 'build.internal',
      user: 'developer',
      port: 22,
      configAlias: 'build-box',
      status: this.connected ? 'connected' : 'idle',
      connected: this.connected,
      runtimeUrl: this.connected ? 'http://127.0.0.1:41234' : null,
      localPort: this.connected ? 41234 : null,
      remotePort: this.connected ? 8000 : null,
      generation: this.connected ? 1 : 0,
      attempts: 0,
      error: null,
      failure: null,
      connectedAt: this.connected ? 1 : null,
      logFilePath: null,
      workspaces: [],
    }];
  }

  async connectHostDescriptor() {
    if (this.fail) throw new Error('offline');
    this.connected = true;
    this.emit('host-state-changed', {});
    return {
      hostId: this.hostId,
      runtimeUrl: 'http://127.0.0.1:41234',
      runtimeTransportToken: 'transport-token',
      environment: { platform: 'linux', shell: '/bin/bash' },
      generation: 1,
      workspaceIds: ['ws_111111111111'],
    };
  }

  async disconnectHost(hostId: string) {
    assert.equal(hostId, this.hostId);
    this.connected = false;
    return { workspaceIds: ['ws_111111111111'] };
  }
}

test('disconnecting an active SSH Space retires pending connection ownership without removing its data', async () => {
  const store = fakeStore();
  const ssh = new FakeSshService();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const connect = ssh.connectHostDescriptor.bind(ssh);
  ssh.connectHostDescriptor = async () => { await gate; return connect(); };
  store.set('lastActiveSpaceId', REMOTE_SPACE_ID);
  const manager = new SpaceManager(store as never, ssh as never, localRuntime('http://local.test') as never);
  const old = manager.connect(REMOTE_SPACE_ID);
  await manager.disconnect({ spaceId: REMOTE_SPACE_ID, accountId: 'alice', generation: 0 });
  release();
  await assert.rejects(old, /superseded/i);
  assert.equal(store.values.lastActiveSpaceId, REMOTE_SPACE_ID, 'Disconnect leaves the offline Space selected');
  assert.equal(store.values.workspaces.length, 1, 'Project registration and all remote data remain');
  assert.ok(store.values.spaces.some(space => space.id === REMOTE_SPACE_ID));
});

test('removing a Space unregisters its projects and selects This Mac without deleting runtime data', async () => {
  const store = fakeStore();
  const ssh = new FakeSshService();
  store.set('lastActiveSpaceId', REMOTE_SPACE_ID);
  const removed: string[] = [];
  Object.assign(ssh, { removeWorkspace: async (id: string) => {
    removed.push(id);
    store.set('workspaces', store.values.workspaces.filter(workspace => workspace.id !== id));
  } });
  const manager = new SpaceManager(store as never, ssh as never, {
    ...localRuntime('http://local.test'), activateWorkspace: async () => null,
  } as never);
  await manager.remove({ spaceId: REMOTE_SPACE_ID, accountId: 'alice', generation: 0 });
  assert.deepEqual(removed, ['ws_111111111111']);
  assert.equal(manager.getSnapshot().activeSpaceId, LOCAL_SPACE_ID);
  assert.equal(manager.getSnapshot().spaces.some(space => space.id === REMOTE_SPACE_ID), false, 'Reconciliation must not recreate a removed Space');
  assert.equal(store.values.workspaces.length, 0);
});

test('Space removal refuses retired account or endpoint confirmations and cannot remove This Mac', async () => {
  const store = fakeStore();
  const ssh = new FakeSshService();
  const manager = new SpaceManager(store as never, ssh as never, localRuntime('http://local.test') as never);
  for (const request of [
    { spaceId: REMOTE_SPACE_ID, accountId: 'bob', generation: 0 },
    { spaceId: REMOTE_SPACE_ID, accountId: 'alice', generation: 9 },
    { spaceId: LOCAL_SPACE_ID, accountId: 'alice', generation: 1 },
  ]) await assert.rejects(manager.remove(request), /changed|SSH Space/i);
  assert.equal(store.values.spaces.length, 2);
  assert.equal(store.values.workspaces.length, 1);
});

test('Space removal includes registrations that finish while its transport is disconnecting', async () => {
  const store = fakeStore();
  const ssh = new FakeSshService();
  let release!: () => void;
  ssh.disconnectHost = async () => { await new Promise<void>(resolve => { release = resolve; }); return { workspaceIds: [] }; };
  Object.assign(ssh, { removeWorkspace: async (id: string) => {
    store.set('workspaces', store.values.workspaces.filter(workspace => workspace.id !== id));
  } });
  const manager = new SpaceManager(store as never, ssh as never, localRuntime('http://local.test') as never);
  const removing = manager.remove({ spaceId: REMOTE_SPACE_ID, accountId: 'alice', generation: 0 });
  store.set('workspaces', [...store.values.workspaces, { ...remoteWorkspace(), id: 'ws_late', workspaceRoot: '/workspace/late' }]);
  release();
  await removing;
  assert.equal(store.values.workspaces.length, 0);
  assert.equal(manager.getSnapshot().spaces.some(space => space.id === REMOTE_SPACE_ID), false);
});

test('Space removal cannot continue after sign-out and return to the same account', async () => {
  const store = fakeStore();
  const ssh = new FakeSshService();
  let sessionCurrent = true;
  let release!: () => void;
  ssh.disconnectHost = async () => { await new Promise<void>(resolve => { release = resolve; }); return { workspaceIds: [] }; };
  const removed: string[] = [];
  Object.assign(ssh, { removeWorkspace: async (id: string) => { removed.push(id); } });
  const manager = new SpaceManager(store as never, ssh as never, {
    ...localRuntime('http://local.test'), captureWorkspaceAttachmentScope: () => () => sessionCurrent,
  } as never);
  const removing = manager.remove({ spaceId: REMOTE_SPACE_ID, accountId: 'alice', generation: 0 });
  sessionCurrent = false;
  release();
  await assert.rejects(removing, /superseded/i);
  assert.deepEqual(removed, []);
  assert.equal(store.values.workspaces.length, 1);
});

test('activating an SSH Space publishes its endpoint without overriding the renderer working view', async () => {
  const store = fakeStore();
  const ssh = new FakeSshService();
  const activated: Array<string | null> = [];
  const manager = new SpaceManager(
    store as never,
    ssh as never,
    {
      ...localRuntime('http://127.0.0.1:8001'),
      activateWorkspace: async (workspaceId: string | null) => {
        activated.push(workspaceId);
        return null;
      },
    } as never,
  );

  const result = await manager.activate(REMOTE_SPACE_ID);
  assert.equal(store.values.lastActiveSpaceId, REMOTE_SPACE_ID);
  assert.equal(result.snapshot.activeSpaceId, REMOTE_SPACE_ID);
  assert.equal(result.endpoint?.runtimeUrl, 'http://127.0.0.1:41234');
  assert.deepEqual(activated, [null], 'Clear outgoing focus, but let the current renderer route choose the project');
});

test('a failed SSH activation stays selected instead of falling back local', async () => {
  const store = fakeStore();
  const ssh = new FakeSshService();
  ssh.fail = true;
  const manager = new SpaceManager(
    store as never,
    ssh as never,
    {
      ...localRuntime('http://127.0.0.1:8001'),
      activateWorkspace: async () => null,
    } as never,
  );

  await assert.rejects(manager.activate(REMOTE_SPACE_ID), /offline/);
  assert.equal(store.values.lastActiveSpaceId, REMOTE_SPACE_ID);
  assert.equal(manager.getSnapshot().activeSpaceId, REMOTE_SPACE_ID);
});

test('SSH reconnect uses only its transport authority, never This Mac credential access', async () => {
  const store = fakeStore();
  const ssh = new FakeSshService();
  const manager = new SpaceManager(store as never, ssh as never, {
    captureWorkspaceAttachmentScope: () => () => true,
    onLocalRuntimeChanged: () => () => {},
    getLocalRuntimeConnection: () => assert.fail('SSH connect must not read This Mac to copy integration credentials'),
  } as never);
  // Exercise the connection entry point without snapshot reads (which legitimately
  // project local runtime health). suppress only the snapshot publication boundary.
  manager.publishChanged = () => {};
  assert.equal((await manager.connect(REMOTE_SPACE_ID))?.runtimeUrl, 'http://127.0.0.1:41234');
  assert.equal((await manager.connect(REMOTE_SPACE_ID))?.runtimeUrl, 'http://127.0.0.1:41234');
});

test('reconnecting an inactive Space awaits transport readiness without selecting a Space or project', async () => {
  const store = fakeStore();
  const ssh = new FakeSshService();
  const focused: Array<string | null> = [];
  let release!: () => void;
  const transportReady = new Promise<void>(resolve => { release = resolve; });
  const connect = ssh.connectHostDescriptor.bind(ssh);
  let connects = 0;
  ssh.connectHostDescriptor = async () => { connects++; await transportReady; return connect(); };
  const manager = new SpaceManager(store as never, ssh as never, {
    ...localRuntime('http://local.test'),
    activateWorkspace: async (id: string | null) => { focused.push(id); },
  } as never);
  assert.equal(typeof manager.connect, 'function', 'Reconnect needs a machine-only entry point');
  let completed = false;
  const connection = manager.connect(REMOTE_SPACE_ID).then(result => { completed = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false, 'Do not publish a usable endpoint before transport authentication is ready');
  assert.equal(store.values.lastActiveSpaceId, LOCAL_SPACE_ID);
  assert.deepEqual(focused, []);
  const shared = manager.connect(REMOTE_SPACE_ID);
  release();
  const endpoint = await connection;
  assert.equal(await shared, endpoint, 'Concurrent retries share transport bootstrap and the same endpoint');
  assert.equal(endpoint?.runtimeUrl, 'http://127.0.0.1:41234');
  assert.equal(connects, 1);
  assert.equal(manager.getSnapshot().activeSpaceId, LOCAL_SPACE_ID);
  assert.deepEqual(focused, [], 'A background retry never restores a project');
});

test('pending Space connections cannot cross accounts or clear a replacement connection', async () => {
  const store = fakeStore();
  const ssh = new FakeSshService();
  let connects = 0;
  const connect = ssh.connectHostDescriptor.bind(ssh);
  const transports: Array<() => void> = [];
  ssh.connectHostDescriptor = async () => {
    connects += 1;
    await new Promise<void>(resolve => transports.push(resolve));
    return connect();
  };
  const manager = new SpaceManager(store as never, ssh as never, {
    ...localRuntime('http://local.test'),
    captureWorkspaceAttachmentScope: (_kind: string, expectedAccount: string) => {
      const account = store.values.authenticatedUserId;
      assert.equal(expectedAccount, account);
      return () => store.values.authenticatedUserId === account;
    },
  } as never);
  const old = manager.connect(REMOTE_SPACE_ID);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(transports.length, 1);
  store.set('authenticatedUserId', 'bob');
  const replacement = manager.connect(REMOTE_SPACE_ID);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connects, 2, 'A new account cannot join an old account\'s pending connection');
  assert.equal(transports.length, 2);
  transports[0]();
  await assert.rejects(old, /superseded|changed/i);
  const joined = manager.connect(REMOTE_SPACE_ID);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connects, 2, 'Old cleanup must not remove the new account\'s pending connection');
  transports[1]();
  assert.equal(await joined, await replacement);
});

test('machine-only reconnect IPC validates requests and preserves SSH authentication gates', async () => {
  // Bundle the real IPC module, replacing only Electron's process registration
  // boundary; requests execute the real SpaceManager and connection flow.
  const compiled = await build({
    entryPoints: [fileURLToPath(new URL('../src/main/ipc/spaces.ts', import.meta.url))],
    bundle: true, platform: 'node', format: 'cjs', write: false, external: ['electron'],
  });
  const handlers = new Map<string, (_event: unknown, request: unknown) => unknown>();
  const module = { exports: {} as { registerSpacesIpc: (manager: SpaceManager, orchestrator: unknown) => void } };
  runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, require: (id: string) => {
    assert.equal(id, 'electron');
    return { ipcMain: { handle: (channel: string, handler: typeof handlers extends Map<string, infer H> ? H : never) => handlers.set(channel, handler) } };
  } });
  const store = fakeStore();
  const ssh = new FakeSshService();
  let runtimeReady = true;
  const orchestrator = {
    isSshAvailable: () => runtimeReady,
    ...localRuntime('http://local.test'),
    activateWorkspace: async () => assert.fail('Retry must not change focus'),
  };
  const manager = new SpaceManager(store as never, ssh as never, orchestrator as never);
  module.exports.registerSpacesIpc(manager, orchestrator);
  const reconnect = handlers.get('spaces:connect')!;
  const forceRestart = handlers.get('spaces:force-restart')!;
  assert.equal(typeof reconnect, 'function');
  for (const request of [null, 'space_remote', {}, { spaceId: 42 }]) {
    assert.throws(() => reconnect(null, request), /valid Space id/);
    assert.throws(() => forceRestart(null, request), /valid Space id/);
  }
  runtimeReady = false;
  assert.throws(() => reconnect(null, { spaceId: REMOTE_SPACE_ID }), /must be ready/);
  assert.throws(() => forceRestart(null, { spaceId: REMOTE_SPACE_ID }), /must be ready/);
  assert.equal(ssh.connected, false);
  runtimeReady = true;
  for (const request of [{}, { accountId: 'alice', generation: -1, forceStopId: 'failure' }, { accountId: 'alice', generation: 1.5, forceStopId: 'failure' }, { accountId: 'alice', generation: 1 }]) {
    assert.throws(() => forceRestart(null, { spaceId: REMOTE_SPACE_ID, ...request }), /confirmed account and connection/);
  }
  await reconnect(null, { spaceId: REMOTE_SPACE_ID });
  assert.equal(ssh.connected, true);
  assert.equal(store.values.lastActiveSpaceId, LOCAL_SPACE_ID);
});

test('failed or invalid Space reconnects do not clear focus or change selection', async () => {
  const store = fakeStore();
  const ssh = new FakeSshService();
  ssh.fail = true;
  const manager = new SpaceManager(store as never, ssh as never, {
    ...localRuntime('http://local.test'),
    activateWorkspace: async () => assert.fail('Reconnect must not activate a project'),
  } as never);
  assert.equal(typeof manager.connect, 'function');
  await assert.rejects(manager.connect(REMOTE_SPACE_ID), /offline/);
  await assert.rejects(manager.connect('missing'), /not found/);
  assert.equal(await manager.connect(LOCAL_SPACE_ID), null);
  assert.equal(store.values.lastActiveSpaceId, LOCAL_SPACE_ID);
});

test('SSH selection stays on its machine when local Runtime readiness refuses the connection', async () => {
  const compiled = await build({
    entryPoints: [fileURLToPath(new URL('../src/main/ipc/spaces.ts', import.meta.url))],
    bundle: true, platform: 'node', format: 'cjs', write: false, external: ['electron'],
  });
  const handlers = new Map<string, (_event: unknown, request: unknown) => unknown>();
  const module = { exports: {} as { registerSpacesIpc: (manager: SpaceManager, orchestrator: unknown) => void } };
  runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, require: () => ({
    ipcMain: { handle: (channel: string, handler: (_event: unknown, request: unknown) => unknown) => handlers.set(channel, handler) },
  }) });
  const store = fakeStore();
  const ssh = new FakeSshService();
  const focused: Array<string | null> = [];
  let ready = false;
  const orchestrator = {
    ...localRuntime(null),
    assertExperimentalFeatureEnabled: () => {},
    isSshAvailable: () => ready,
    activateWorkspace: async (id: string | null) => { focused.push(id); },
  };
  const manager = new SpaceManager(store as never, ssh as never, orchestrator as never);
  module.exports.registerSpacesIpc(manager, orchestrator);
  const activate = handlers.get('spaces:activate')!;
  await assert.rejects(async () => activate(null, { spaceId: REMOTE_SPACE_ID }), /must be ready/);
  assert.equal(manager.getSnapshot().activeSpaceId, REMOTE_SPACE_ID, 'A failed connection must not render the remote route on This Mac');
  assert.deepEqual(focused, [null], 'The old project loses focus before connection admission');
  assert.equal(manager.getSnapshot().spaces.find(space => space.id === REMOTE_SPACE_ID)?.runtimeUrl, null);
  assert.equal(ssh.connected, false, 'Readiness refusal must not start SSH or send credentials');
  ready = true;
  await activate(null, { spaceId: REMOTE_SPACE_ID });
  assert.equal(ssh.connected, true, 'The selected machine can retry when local authentication is ready');
  ready = false;
  await activate(null, { spaceId: LOCAL_SPACE_ID });
  assert.equal(manager.getSnapshot().activeSpaceId, LOCAL_SPACE_ID, 'Local recovery must remain selectable');
});

test('activating This Mac overrides a previous remote workspace selection', async () => {
  const store = fakeStore();
  store.values.lastActiveWorkspaceId = 'ws_111111111111';
  store.values.lastActiveSpaceId = REMOTE_SPACE_ID;
  const ssh = new FakeSshService();
  const manager = new SpaceManager(
    store as never,
    ssh as never,
    {
      ...localRuntime('http://127.0.0.1:8001'),
      activateWorkspace: async () => null,
    } as never,
  );

  const result = await manager.activate(LOCAL_SPACE_ID);
  assert.equal(result.snapshot.activeSpaceId, LOCAL_SPACE_ID);
  assert.equal(store.values.lastActiveSpaceId, LOCAL_SPACE_ID);
  assert.equal(result.endpoint, null);
  assert.equal(ssh.connected, false);
});

test('workspace store changes republish the owning Space projection', async () => {
  const store = fakeStore();
  const manager = new SpaceManager(
    store as never,
    new FakeSshService() as never,
    {
      ...localRuntime('http://127.0.0.1:8001'),
      activateWorkspace: async () => null,
    } as never,
  );
  const snapshots: Array<ReturnType<SpaceManager['getSnapshot']>> = [];
  manager.on('changed', (snapshot) => snapshots.push(snapshot));

  store.set('workspaces', [
    ...store.values.workspaces,
    {
      id: 'ws_local_new',
      kind: 'local',
      label: 'Local project',
      workspaceRoot: '/tmp/local-project',
      workspaceKey: 'local-project',
      spaceId: LOCAL_SPACE_ID,
      createdAt: '2026-08-31T00:00:00.000Z',
      updatedAt: '2026-08-31T00:00:00.000Z',
    },
  ]);
  await Promise.resolve();

  assert.deepEqual(
    snapshots.at(-1)?.spaces.find((space) => space.id === LOCAL_SPACE_ID)?.workspaceIds,
    ['ws_local_new'],
  );
});

test('a slow SSH activation cannot restore a project after a newer Space selection', async () => {
  const store = fakeStore();
  const ssh = new FakeSshService();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const connect = ssh.connectHostDescriptor.bind(ssh);
  ssh.connectHostDescriptor = async () => { await gate; return connect(); };
  const restored: Array<string | null> = [];
  const manager = new SpaceManager(store as never, ssh as never, {
    ...localRuntime('http://127.0.0.1:8001'),
    activateWorkspace: async (id: string | null) => { restored.push(id); },
  } as never);

  const remote = manager.activate(REMOTE_SPACE_ID);
  await manager.activate(LOCAL_SPACE_ID);
  release();
  const obsolete = await remote;
  assert.equal(obsolete.activated, false);
  assert.equal(manager.getSnapshot().activeSpaceId, LOCAL_SPACE_ID);
  assert.ok(!restored.includes('ws_111111111111'));
  assert.ok(restored.includes(null), 'switching clears the previous focused workspace');
});

test('Space customization validates IPC input and only changes presentation', () => {
  const store = fakeStore();
  const manager = new SpaceManager(store as never, new FakeSshService() as never, {
    ...localRuntime('http://127.0.0.1:8001'),
  } as never);
  const before = store.values.spaces.find((space) => space.id === REMOTE_SPACE_ID)!;
  manager.updatePreferences(REMOTE_SPACE_ID, { name: '  Build lab  ', icon: 'flask', color: '#C0FFEE' });
  const after = store.values.spaces.find((space) => space.id === REMOTE_SPACE_ID)!;
  assert.deepEqual(after, { ...before, name: 'Build lab', icon: 'flask', color: '#c0ffee', updatedAt: after.updatedAt });
  const current = JSON.stringify(store.values);
  for (const invalid of [
    { name: '', icon: 'flask', color: '#c0ffee' },
    { name: 'Lab', icon: '<svg>', color: '#c0ffee' },
    { name: 'Lab', icon: 'flask', color: 'url(https://example.com)' },
  ]) assert.throws(() => manager.updatePreferences(REMOTE_SPACE_ID, invalid as never));
  assert.equal(JSON.stringify(store.values), current);
});

test('creating a machine Space persists no project and survives a restart', () => {
  const store = fakeStore();
  const ssh = new FakeSshService();
  const makeManager = () => new SpaceManager(store as never, ssh as never, {
    ...localRuntime('http://127.0.0.1:8001'),
  } as never);
  const manager = makeManager();
  const projectsBefore = structuredClone(store.values.workspaces);
  const created = manager.createSshSpace({
    host: ' research.internal ', user: ' dev ', port: 2222, identityFile: '/test/key',
    preferences: { name: ' Research ', icon: 'flask' },
  });
  assert.equal(created.name, 'Research');
  assert.equal(created.icon, 'flask');
  assert.deepEqual(created.connection, { host: 'research.internal', user: 'dev', port: 2222, identityFile: '/test/key', configAlias: undefined });
  assert.deepEqual(created.workspaceIds, []);
  assert.equal(created.lastActiveWorkspaceId, null);
  assert.deepEqual(store.values.workspaces, projectsBefore);
  assert.equal(store.values.lastActiveSpaceId, LOCAL_SPACE_ID);
  assert.equal(ssh.connected, false, 'Saving a machine does not start the runtime');
  assert.deepEqual(makeManager().getSnapshot().spaces.find(s => s.id === created.id), created);
  const duplicate = manager.createSshSpace({
    host: 'research.internal', user: 'dev', port: 2222, identityFile: '/test/key',
    preferences: { name: 'Other', icon: 'rocket' },
  });
  assert.equal(duplicate.id, created.id);
  assert.equal(duplicate.name, 'Research');
});

test('machine creation rejects invalid connections and identity without saving anything', () => {
  const store = fakeStore();
  const manager = new SpaceManager(store as never, new FakeSshService() as never, {
    ...localRuntime(null),
  } as never);
  const before = structuredClone(store.values);
  const valid = { host: 'build.internal', user: 'dev', port: 22, preferences: { name: 'Lab', icon: 'server' } };
  for (const invalid of [
    null, [], { ...valid, host: '' }, { ...valid, host: '-oProxyCommand=evil' },
    { ...valid, user: 'bad\nuser' }, { ...valid, port: 0 }, { ...valid, port: 65536 },
    { ...valid, identityFile: '/key\nfile' }, { ...valid, configAlias: '-bad' },
    { ...valid, preferences: { name: '', icon: 'server' } },
    { ...valid, preferences: { name: 'Lab', icon: 'invalid' } },
  ]) assert.throws(() => manager.createSshSpace(invalid), /SSH|Space/);
  assert.deepEqual(store.values, before);
});

test('an empty Space activates its machine endpoint without creating or restoring a folder', async () => {
  const store = fakeStore();
  store.values.workspaces = [];
  const ssh = new FakeSshService();
  const connect = ssh.connectHostDescriptor.bind(ssh);
  ssh.connectHostDescriptor = async () => ({ ...await connect(), workspaceIds: [] });
  const activated: Array<string | null> = [];
  const manager = new SpaceManager(store as never, ssh as never, {
    ...localRuntime('http://127.0.0.1:8001'),
    activateWorkspace: async (id: string | null) => { activated.push(id); },
  } as never);
  const result = await manager.activate(REMOTE_SPACE_ID);
  assert.equal(result.activated, true);
  assert.equal(result.endpoint?.runtimeUrl, 'http://127.0.0.1:41234');
  assert.deepEqual(result.endpoint?.workspaceIds, []);
  assert.deepEqual(activated, [null]);
  assert.deepEqual(store.values.workspaces, []);
});
