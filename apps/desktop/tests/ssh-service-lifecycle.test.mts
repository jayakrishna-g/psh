import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RuntimeError } from 'cairnly-runtime-bindings/node';

import {
  buildRemoteWorkspaceKey,
  type DesktopStoreSchema,
  type StoredRemoteWorkspace,
} from '../src/main/config/store.ts';
import { buildRemoteHostId } from '../src/main/ssh/host-connection.ts';
import { SpaceManager } from '../src/main/spaces/space-manager.ts';
import { ensureSshSpace } from '../src/main/spaces/space-store.ts';
import { flushSSHConnectionLog } from '../src/main/ssh/connection-log.ts';
import { sshCommands, sshSessions } from '../src/main/ssh/sessions.ts';
import {
  assertRemoteRuntimeValidation,
  SSHService,
  sshFailureNeedsInteractiveAuthentication,
  type SSHHostStateChanged,
} from '../src/main/ssh/service.ts';

test('SSH failure classification prompts only for interactive trust or authentication', () => {
  assert.equal(sshFailureNeedsInteractiveAuthentication(
    'Permission denied (publickey,password).',
  ), true);
  assert.equal(sshFailureNeedsInteractiveAuthentication(
    'Host key verification failed.',
  ), true);
  assert.equal(sshFailureNeedsInteractiveAuthentication(
    "Enter passphrase for key '/Users/test/.ssh/id_ed25519':",
  ), true);
  assert.equal(sshFailureNeedsInteractiveAuthentication(
    'ssh: connect to host build.example.test port 22: Operation timed out',
  ), false);
  assert.equal(sshFailureNeedsInteractiveAuthentication(
    'The remote runtime could not be installed.',
  ), false);
});

function remoteWorkspace(
  id: string,
  remoteRoot: string,
  overrides: Partial<StoredRemoteWorkspace> = {},
): StoredRemoteWorkspace {
  const connection = {
    host: 'build.example.test',
    user: 'developer',
    port: 22,
    remoteRoot,
    identityFile: '~/.ssh/build',
    configAlias: 'build-node',
    ...overrides,
  };
  return {
    id,
    kind: 'ssh',
    label: id,
    workspaceRoot: remoteRoot,
    workspaceKey: buildRemoteWorkspaceKey(connection),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...connection,
  };
}

function createStore(workspaces: StoredRemoteWorkspace[]) {
  const values: DesktopStoreSchema = {
    windowBounds: undefined,
    recentFolders: [],
    currentFolder: null,
    pendingOpenWorkspacePath: null,
    lastActiveWorkspaceId: null,
    authenticatedUserId: 'user-a',
    clientProfileId: 'profile-a',
    onboarding: null,
    onboardingCompletedVersion: null,
    onboardingInstallFingerprint: null,
    onboardingInstallReplacementExpectedAt: null,
    pendingAppLifecycleNotification: null,
    chatIds: {},
    workspaces,
    remoteWorkspaces: [],
    publicSecretsCache: null,
  };
  return {
    values,
    get<K extends keyof DesktopStoreSchema>(key: K): DesktopStoreSchema[K] {
      return values[key];
    },
    set<K extends keyof DesktopStoreSchema>(key: K, value: DesktopStoreSchema[K]): void {
      values[key] = value;
    },
  };
}

class FakeTunnelManager extends EventEmitter {
  connectCalls = 0;
  disconnectCalls: string[] = [];
  healthCheckCalls: Array<{
    id: string;
    options: { disconnectOnFailure?: boolean };
  }> = [];
  healthCheckHandler: ((
    id: string,
    options: { disconnectOnFailure?: boolean },
  ) => Promise<boolean>) | null = null;
  private readonly endpoints = new Map<string, string>();
  private readonly connected = new Set<string>();
  private readonly authTokens = new Map<string, string>();
  private readonly infos = new Map<string, {
    localPort: number;
    remotePort: number;
  }>();

  async connect(opts: { id: string; remotePort: number; authToken?: string }): Promise<{
    localPort: number;
    runtimeUrl: string;
  }> {
    this.connectCalls += 1;
    const runtimeUrl = this.endpoints.get(opts.id)
      ?? `http://127.0.0.1:${41_000 + this.endpoints.size + 1}`;
    const localPort = Number(new URL(runtimeUrl).port);
    this.endpoints.set(opts.id, runtimeUrl);
    this.connected.add(opts.id);
    if (opts.authToken) this.authTokens.set(opts.id, opts.authToken);
    this.infos.set(opts.id, { localPort, remotePort: opts.remotePort });
    return { localPort, runtimeUrl };
  }

  async disconnect(id: string): Promise<void> {
    this.disconnectCalls.push(id);
    this.connected.delete(id);
    this.authTokens.delete(id);
    this.infos.delete(id);
  }

  async releaseEndpoint(id: string): Promise<void> {
    await this.disconnect(id);
    this.endpoints.delete(id);
  }

  async disconnectAll(): Promise<void> {
    this.connected.clear();
    this.endpoints.clear();
    this.authTokens.clear();
    this.infos.clear();
  }

  getRuntimeUrl(id: string): string | null {
    return this.connected.has(id) ? this.endpoints.get(id) ?? null : null;
  }

  getInfo(id: string): {
    localPort: number;
    remotePort: number;
  } | null {
    return this.infos.get(id) ?? null;
  }

  getAuthToken(id: string): string | null {
    return this.authTokens.get(id) ?? null;
  }

  async checkHealth(
    id: string,
    options: { disconnectOnFailure?: boolean } = {},
  ): Promise<boolean> {
    this.healthCheckCalls.push({ id, options });
    if (this.healthCheckHandler) return this.healthCheckHandler(id, options);
    return this.connected.has(id);
  }

  dropCurrent(error = 'connection lost'): void {
    const id = this.connected.values().next().value as string | undefined;
    if (!id) throw new Error('No tunnel is connected');
    this.connected.delete(id);
    this.authTokens.delete(id);
    this.infos.delete(id);
    this.emit('tunnel-disconnected', { id, error });
  }
}

function createWorkspaceManager(
  store: ReturnType<typeof createStore>,
  onActivate: (
    runtimeUrl: string,
    environment: { platform: 'linux' | 'darwin'; shell: string | null },
  ) => void | Promise<void> = () => {},
) {
  return {
    async activateRemoteWorkspace(
      config: StoredRemoteWorkspace,
      runtimeUrl: string,
      options: {
        shouldPersist?: () => boolean;
        environment: { platform: 'linux' | 'darwin'; shell: string | null };
      },
    ): Promise<{ workspaceId: string }> {
      await onActivate(runtimeUrl, options.environment);
      if (options?.shouldPersist && !options.shouldPersist()) {
        throw new Error('Remote workspace activation was superseded before persistence.');
      }
      return { workspaceId: config.id };
    },
    getRemoteWorkspaceById(workspaceId: string): StoredRemoteWorkspace | null {
      return store.values.workspaces.find(
        (workspace): workspace is StoredRemoteWorkspace =>
          workspace.kind === 'ssh' && workspace.id === workspaceId,
      ) ?? null;
    },
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  assert.fail('condition was not reached');
}

test('two explicit logins through one alias bootstrap and publish independent machine endpoints', async (t) => {
  const store = createStore([]);
  const tunnels = new FakeTunnelManager();
  const logins: string[] = [];
  const service = new SSHService(store as never, tunnels as never, createWorkspaceManager(store) as never, {
    bootstrapRemoteRuntime: async (options) => {
      logins.push(options.user);
      return { ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8000, runtimeTransportToken: `transport-${options.user}` };
    },
    getSessionToken: async () => 'synthetic-session', validateRemoteRuntime: async () => {},
    configureRuntimeTransportAuth: () => {}, retrySleep: async () => {}, retryBaseDelayMs: 0,
  });
  t.after(() => service.shutdownConnections());
  const connection = { host: 'build.test', port: 22, configAlias: 'build-node' };
  ensureSshSpace(store as never, { ...connection, user: 'Alice' });
  ensureSshSpace(store as never, { ...connection, user: 'bob' });
  const [alice, bob] = await Promise.all([
    service.connectHostDescriptor({ ...connection, user: 'Alice' }),
    service.connectHostDescriptor({ ...connection, user: 'bob' }),
  ]);
  assert.deepEqual(logins.sort(), ['Alice', 'bob']);
  assert.notEqual(alice.hostId, bob.hostId);
  assert.notEqual(alice.runtimeUrl, bob.runtimeUrl);
  assert.equal(service.listHosts().filter(host => host.connected).length, 2);
  assert.equal(store.values.spaces.filter(space => space.kind === 'ssh').length, 2);
});

for (const existingSelection of [false, true]) {
  test(`SSH identity-key migration preserves ${existingSelection ? 'a newer' : 'the existing'} chat selection and project id`, async (t) => {
    const oldKey = 'ssh://alias:build-node:22/%2Fsrv%2Fproject';
    const newKey = 'ssh://alias:Alice@build-node:22/%2Fsrv%2Fproject';
    const workspace = remoteWorkspace('ws_111111111111', '/srv/project', {
      user: 'Alice', identityFile: undefined, workspaceKey: oldKey,
    });
    const store = createStore([workspace]);
    store.values.chatIds = { [oldKey]: 'chat-legacy', 'local://unrelated': 'chat-local',
      ...(existingSelection ? { [newKey]: 'chat-newer' } : {}),
    };
    store.values.lastActiveWorkspaceId = workspace.id;
    const service = new SSHService(store as never, new FakeTunnelManager() as never, createWorkspaceManager(store) as never);
    t.after(() => service.shutdownConnections());
    assert.equal(store.values.workspaces[0].id, 'ws_111111111111');
    assert.equal(store.values.workspaces[0].workspaceKey, newKey);
    assert.equal(store.values.lastActiveWorkspaceId, 'ws_111111111111');
    assert.deepEqual(store.values.chatIds, {
      [newKey]: existingSelection ? 'chat-newer' : 'chat-legacy', 'local://unrelated': 'chat-local',
    });
  });
}

test('an ambiguous legacy chat selection is never copied into either of two login scopes', async (t) => {
  const oldKey = 'ssh://alias:build-node:22/%2Fsrv%2Fproject';
  const store = createStore([
    remoteWorkspace('ws_111111111111', '/srv/project', { user: 'Alice', identityFile: undefined, workspaceKey: oldKey }),
    remoteWorkspace('ws_222222222222', '/srv/project', { user: 'bob', identityFile: undefined, workspaceKey: oldKey }),
  ]);
  store.values.chatIds = { [oldKey]: 'chat-unknown-owner', 'local://unrelated': 'chat-local' };
  const service = new SSHService(store as never, new FakeTunnelManager() as never, createWorkspaceManager(store) as never);
  t.after(() => service.shutdownConnections());
  assert.deepEqual(store.values.workspaces.map(workspace => workspace.id), ['ws_111111111111', 'ws_222222222222']);
  assert.deepEqual(store.values.chatIds, { 'local://unrelated': 'chat-local' });
});

test('a machine-only Space connects before any project and later folders reuse its runtime', async (t) => {
  const store = createStore([]);
  const tunnels = new FakeTunnelManager();
  let bootstrapCalls = 0;
  let registrations = 0;
  const workspaceManager = createWorkspaceManager(store);
  workspaceManager.activateRemoteWorkspace = async (config) => {
    registrations += 1;
    // Simulate the Runtime registration boundary, including its durable record.
    const registered = { ...config, id: 'ws_registered_project' };
    store.set('workspaces', [...store.values.workspaces, registered]);
    return { workspaceId: registered.id };
  };
  const service = new SSHService(store as never, tunnels as never,
    workspaceManager as never, {
      bootstrapRemoteRuntime: async () => {
        bootstrapCalls += 1;
        return { ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8000, runtimeTransportToken: 'transport-token' };
      },
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      configureRuntimeTransportAuth: () => {},
      retrySleep: async () => {}, retryBaseDelayMs: 0,
    });
  t.after(() => service.shutdownConnections());
  const manager = new SpaceManager(store as never, service, {
    getLocalRuntimeUrl: () => 'http://127.0.0.1:8001', activateWorkspace: async () => null,
    captureWorkspaceAttachmentScope: () => { const account = store.values.authenticatedUserId; return () => store.values.authenticatedUserId === account; },
    getLocalRuntimeConnection: () => ({ connected: true, runtimeUrl: 'http://127.0.0.1:8001', generation: 1, status: 'connected', error: null, failure: null }),
    onLocalRuntimeChanged: () => () => {},
  } as never);
  const connection = { host: 'build.example.test', user: 'developer', port: 22 };
  const space = manager.createSshSpace({ ...connection, preferences: { name: 'Research', icon: 'flask' } });
  service.initializeConnectionRegistry();
  assert.equal(service.listHosts()[0]?.status, 'idle');
  assert.deepEqual(service.listHosts()[0]?.workspaces, []);
  assert.equal(bootstrapCalls, 0);
  const activated = await manager.activate(space.id);
  assert.equal(activated.activated, true);
  assert.deepEqual(activated.endpoint?.workspaceIds, []);
  assert.equal(bootstrapCalls, 1);
  assert.equal(registrations, 0, 'An empty machine must not register a placeholder folder');
  assert.deepEqual(store.values.workspaces, []);
  await assert.rejects(service.addWorkspace({ ...connection, label: 'Expired MR', remoteRoot: '/workspace/expired' }, { shouldPersist: () => false }), /superseded/);
  assert.equal(registrations, 0, 'An expired explicit action cannot register a project');
  const project = await service.addWorkspace({ ...connection, label: 'Project', remoteRoot: '/workspace/project' });
  assert.equal(project.spaceId, space.id);
  assert.equal(bootstrapCalls, 1, 'Adding a project reuses the machine connection');
  assert.equal(registrations, 1);
  assert.deepEqual(manager.getSnapshot().spaces.find(s => s.id === space.id)?.workspaceIds, [project.id]);
  let currentOwner = true;
  workspaceManager.activateRemoteWorkspace = async (_config, _url, options) => {
    currentOwner = false; // Owner leaves while the Runtime registration is in flight.
    if (options.shouldPersist?.() === false) throw new Error('Registration was superseded');
    assert.fail('An expired registration must not reach presentation persistence');
  };
  await assert.rejects(service.addWorkspace({ ...connection, label: 'Late MR', remoteRoot: '/workspace/late' }, { shouldPersist: () => currentOwner }), /superseded/);
  assert.deepEqual(store.values.workspaces.map(workspace => workspace.id), [project.id]);
  await service.removeWorkspace(project.id);
  assert.deepEqual(manager.getSnapshot().spaces.find(s => s.id === space.id)?.workspaceIds, []);
  assert.equal(manager.getSnapshot().spaces.find(s => s.id === space.id)?.connected, true, 'Removing the last folder retains its machine runtime');
});

test('connecting a Space never registers its saved folders', async (t) => {
  const workspace = remoteWorkspace('ws_missing_folder', '/workspace/deleted');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  let registrations = 0;
  const service = new SSHService(store as never, tunnels as never,
    createWorkspaceManager(store, () => {
      registrations += 1;
      throw new Error('Project folder does not exist');
    }) as never, {
      bootstrapRemoteRuntime: async () => ({ ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8000, runtimeTransportToken: 'transport-token' }),
      getSessionToken: async () => 'session-token', validateRemoteRuntime: async () => {},
      configureRuntimeTransportAuth: () => {}, retrySleep: async () => {}, retryBaseDelayMs: 0,
    });
  t.after(() => service.shutdownConnections());
  const connection = await service.connectHost(buildRemoteHostId(workspace));
  assert.equal(service.listHosts()[0]?.status, 'connected');
  assert.equal(connection.runtimeTransportToken, 'transport-token');
  assert.equal(registrations, 0, 'Machine connection must not depend on any folder request');
});

test('a connected machine does not mark an unregistered folder as ready', async (t) => {
  const workspace = remoteWorkspace('ssh_565656565656', '/workspace/project');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  const service = new SSHService(store as never, tunnels as never, createWorkspaceManager(store) as never, {
    bootstrapRemoteRuntime: async () => ({ ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8000, runtimeTransportToken: 'token' }),
    getSessionToken: async () => 'session-token', validateRemoteRuntime: async () => {},
    configureRuntimeTransportAuth: () => {}, retrySleep: async () => {}, retryBaseDelayMs: 0,
  });
  t.after(() => service.shutdownConnections());
  const connected = await service.connectHost(buildRemoteHostId(workspace));
  const host = service.listHosts()[0];
  assert.equal(host.connected, true);
  assert.deepEqual(connected.workspaceIds, [], 'Pending navigation ids cannot authorize folder API calls');
  assert.equal(host.workspaces[0].connected, false);
  assert.equal(host.workspaces[0].runtimeUrl, null);
});

test('a failed project registration leaves its Space and other projects connected', async (t) => {
  const broken = remoteWorkspace('ws_broken_project', '/workspace/deleted');
  const healthy = remoteWorkspace('ws_healthy_project', '/workspace/healthy');
  const store = createStore([broken, healthy]);
  const tunnels = new FakeTunnelManager();
  const workspaceManager = createWorkspaceManager(store);
  workspaceManager.activateRemoteWorkspace = async (config) => {
    if (config.id === broken.id) throw new Error('Project folder does not exist');
    return { workspaceId: config.id };
  };
  let bootstraps = 0;
  const service = new SSHService(store as never, tunnels as never, workspaceManager as never, {
    bootstrapRemoteRuntime: async () => {
      bootstraps += 1;
      return { ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8000, runtimeTransportToken: 'transport-token' };
    },
    getSessionToken: async () => 'session-token', validateRemoteRuntime: async () => {},
    configureRuntimeTransportAuth: () => {}, retrySleep: async () => {}, retryBaseDelayMs: 0,
  });
  t.after(() => service.shutdownConnections());
  await assert.rejects(service.connectWorkspace(broken.id), /Project folder does not exist/);
  assert.equal(service.listHosts()[0]?.status, 'connected');
  assert.equal(tunnels.disconnectCalls.length, 0, 'A folder error must not tear down SSH');
  const connected = await service.connectWorkspace(healthy.id);
  assert.equal(connected.config.id, healthy.id);
  assert.equal(bootstraps, 1, 'Another project reuses the same healthy machine');
});

test('concurrent folder openings share registration without delaying Space connection', async (t) => {
  const workspace = remoteWorkspace('ws_shared_folder', '/workspace/project');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let registrations = 0;
  const service = new SSHService(store as never, tunnels as never,
    createWorkspaceManager(store, async () => { registrations += 1; await gate; }) as never, {
      bootstrapRemoteRuntime: async () => ({ ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8000, runtimeTransportToken: 'token' }),
      getSessionToken: async () => 'session-token', validateRemoteRuntime: async () => {},
      configureRuntimeTransportAuth: () => {}, retrySleep: async () => {}, retryBaseDelayMs: 0,
    });
  const pending: Promise<unknown>[] = [];
  t.after(async () => { release(); await Promise.allSettled(pending); await service.shutdownConnections(); });
  const connection = await service.connectHost(buildRemoteHostId(workspace));
  const first = service.activateConnectedWorkspace(workspace.id);
  const second = service.activateConnectedWorkspace(workspace.id);
  pending.push(first, second);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(registrations, 1, 'Duplicate focused-folder requests must not race persistence');
  const ready = await service.connectHost(buildRemoteHostId(workspace));
  assert.equal(ready.runtimeUrl, connection.runtimeUrl, 'Opening a slow folder cannot hold machine connection');
  release();
  assert.equal((await first)?.config.id, workspace.id);
  assert.equal((await second)?.config.id, workspace.id);
});

test('verified folder registration is reused without rewriting project order or metadata', async (t) => {
  const workspace = remoteWorkspace('ws_shared_folder', '/workspace/project');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  let registrations = 0;
  const manager = createWorkspaceManager(store, () => {
    registrations += 1;
    store.values.workspaces = store.values.workspaces.map(project => ({
      ...project, updatedAt: `2026-01-02T00:00:0${registrations}.000Z`,
    }));
  });
  const service = new SSHService(store as never, tunnels as never, manager as never, {
    bootstrapRemoteRuntime: async () => ({ ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8000, runtimeTransportToken: 'token' }),
    getSessionToken: async () => 'session-token', validateRemoteRuntime: async () => {},
    configureRuntimeTransportAuth: () => {}, retrySleep: async () => {}, retryBaseDelayMs: 0,
  });
  t.after(() => service.shutdownConnections());
  await service.connectWorkspace(workspace.id);
  const reopened = await service.activateConnectedWorkspace(workspace.id);
  assert.equal(registrations, 1, 'A warm project activation does not repeat Runtime registration');
  assert.equal(reopened?.config.updatedAt, '2026-01-02T00:00:01.000Z');
  service.renameWorkspace(workspace.id, 'Renamed project');
  const renamed = await service.activateConnectedWorkspace(workspace.id);
  assert.equal(renamed?.config.label, 'Renamed project', 'A cached registration still returns current Desktop metadata');
  assert.equal(registrations, 1);
  const sibling = remoteWorkspace('ws_new_folder', '/workspace/sibling');
  store.values.workspaces.push(sibling);
  assert.deepEqual((await service.activateConnectedWorkspace(workspace.id))?.workspaceIds, [workspace.id, sibling.id]);
  const hostId = buildRemoteHostId(workspace);
  await service.disconnectHost(hostId);
  await service.connectWorkspace(workspace.id);
  assert.equal(registrations, 2, 'A replacement connection reverifies the folder');
  await service.removeWorkspace(workspace.id);
  store.values.workspaces.push(workspace);
  await service.activateConnectedWorkspace(workspace.id);
  assert.equal(registrations, 3, 'A removed and re-added project cannot borrow its former registration');
});

test('failed folder registration remains retryable and only verified success is cached', async (t) => {
  const workspace = remoteWorkspace('ws_retry_folder', '/workspace/project');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  let registrations = 0;
  const service = new SSHService(store as never, tunnels as never,
    createWorkspaceManager(store, () => {
      registrations += 1;
      if (registrations === 1) throw new Error('Temporary registration failure');
    }) as never, {
      bootstrapRemoteRuntime: async () => ({ ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8000, runtimeTransportToken: 'token' }),
      getSessionToken: async () => 'session-token', validateRemoteRuntime: async () => {},
      configureRuntimeTransportAuth: () => {}, retrySleep: async () => {}, retryBaseDelayMs: 0,
    });
  t.after(() => service.shutdownConnections());
  await assert.rejects(service.connectWorkspace(workspace.id), /Temporary registration failure/);
  assert.equal((await service.activateConnectedWorkspace(workspace.id))?.config.id, workspace.id);
  assert.equal((await service.activateConnectedWorkspace(workspace.id))?.config.id, workspace.id);
  assert.equal(registrations, 2, 'A rejected registration is retried, then reused only after verification');
});

test('adding projects carries the Space draft through the service without reconnecting or renaming a reused Space', async (t) => {
  const store = createStore([]);
  const tunnels = new FakeTunnelManager();
  const service = new SSHService(store as never, tunnels as never, createWorkspaceManager(store) as never);
  t.after(() => service.shutdownConnections());
  const connection = { host: 'build.example.test', user: 'developer', port: 22 };
  const first = await service.addWorkspace({ ...connection, remoteRoot: '/workspace/one', label: 'First project',
    spacePreferences: { name: 'Research', icon: 'flask' } });
  const second = await service.addWorkspace({ ...connection, remoteRoot: '/workspace/two', label: 'Second project',
    spacePreferences: { name: 'Another name', icon: 'rocket' } });
  assert.equal(first.spaceId, second.spaceId);
  const space = store.values.spaces?.find(space => space.id === first.spaceId);
  assert.equal(space?.name, 'Research');
  assert.equal(space?.icon, 'flask');
  assert.equal(store.values.workspaces.length, 2);
  assert.ok(store.values.workspaces.every(workspace => workspace.spaceId === first.spaceId));
  assert.equal(tunnels.connectCalls, 0, 'Saving identity is not connection demand');
  await assert.rejects(service.addWorkspace({ ...connection, host: 'invalid.test', remoteRoot: '/workspace/three',
    label: 'Invalid', spacePreferences: { name: ' ', icon: 'server' } }), /Space name/);
  assert.equal(store.values.workspaces.length, 2);
  assert.equal(store.values.spaces?.filter(space => space.kind === 'ssh').length, 1);
});

test('registry startup is lazy, same-host requests coalesce, and explicit disconnect stops demand', async () => {
  const first = remoteWorkspace('ws_111111111111', '/workspace/one');
  const second = remoteWorkspace('ws_222222222222', '/workspace/two');
  const store = createStore([first, second]);
  const tunnels = new FakeTunnelManager();
  let bootstrapCalls = 0;
  const registeredEnvironments: Array<{ platform: string; shell: string | null }> = [];
  const runtimeAuthChanges: Array<{ runtimeUrl: string; token: string | null }> = [];
  const states: SSHHostStateChanged[] = [];
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store, (_runtimeUrl, environment) => {
      registeredEnvironments.push(environment);
    }) as never,
    {
      bootstrapRemoteRuntime: async () => {
        bootstrapCalls += 1;
        return {
          ok: true,
          platform: 'linux',
          shell: '/bin/bash',
          runtimePort: 8_000,
          runtimeTransportToken: `transport-${bootstrapCalls}`,
        };
      },
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async (runtimeUrl) => {
        assert.deepEqual(runtimeAuthChanges.at(-1), {
          runtimeUrl,
          token: 'transport-1',
        });
      },
      configureRuntimeTransportAuth: (runtimeUrl, token) => {
        runtimeAuthChanges.push({ runtimeUrl, token });
      },
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
    },
  );
  const disconnected: string[] = [];
  service.on('workspace-disconnected', ({ workspaceId }) => disconnected.push(workspaceId));
  service.on('host-state-changed', (state) => states.push(state));

  service.initializeConnectionRegistry();
  assert.equal(bootstrapCalls, 0);
  assert.equal(tunnels.connectCalls, 0);
  assert.equal(service.listHosts()[0]?.status, 'idle');

  const [firstConnection, secondConnection] = await Promise.all([
    service.connectWorkspace(first.id),
    service.connectWorkspace(second.id),
  ]);
  assert.equal(bootstrapCalls, 1);
  assert.equal(tunnels.connectCalls, 1);
  assert.equal(firstConnection.runtimeUrl, secondConnection.runtimeUrl);
  assert.equal(firstConnection.runtimeTransportToken, 'transport-1');
  assert.equal(secondConnection.runtimeTransportToken, 'transport-1');
  assert.equal(
    states.find((state) => state.status === 'connected')?.runtimeTransportToken,
    'transport-1',
  );
  assert.equal(service.listHosts()[0]?.status, 'connected');
  assert.deepEqual(registeredEnvironments, [
    { platform: 'linux', shell: '/bin/bash' },
    { platform: 'linux', shell: '/bin/bash' },
  ]);

  const hostId = buildRemoteHostId(first);
  await service.disconnectHost(hostId);
  assert.equal(service.listHosts()[0]?.status, 'idle');
  assert.deepEqual(new Set(disconnected), new Set([first.id, second.id]));
  assert.deepEqual(runtimeAuthChanges.at(-1), {
    runtimeUrl: firstConnection.runtimeUrl,
    token: null,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(bootstrapCalls, 1, 'explicit disconnect must not auto-reconnect');

  await service.shutdownConnections();
});

test('runtime promotion retains SSH authentication while explicit disconnect closes it', async (t) => {
  const workspace = remoteWorkspace('ws_promotion', '/workspace/promoted');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  let closed = 0;
  t.mock.method(sshSessions, 'close', () => { closed += 1; });
  t.mock.method(sshCommands, 'run', async () => ({ ok: true, stdout: '', stderr: '', exitCode: 0 }));
  const service = new SSHService(
    store as never, tunnels as never, createWorkspaceManager(store) as never,
    {
      bootstrapRemoteRuntime: async () => ({
        ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8_000,
        runtimeTransportToken: 'transport-token',
      }),
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
    },
  );
  const hostId = buildRemoteHostId(workspace);
  await service.connectHost(hostId);
  await service.promoteRemoteRuntime(workspace.id);
  assert.equal(closed, 0);
  await service.disconnectHost(hostId);
  assert.equal(closed, 1);
  await service.shutdownConnections();
});

test('host registry publishes uptime metadata and starts a new log for explicit reconnect', async (t) => {
  const workspace = remoteWorkspace('ws_connection_log', '/workspace/logged');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  const logDirectory = await mkdtemp(join(tmpdir(), 'cairnly-ssh-service-log-'));
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store) as never,
    {
      bootstrapRemoteRuntime: async (options) => {
        options.onProgress?.({ phase: 'checking', message: 'Checking remote runtime...' });
        return {
          ok: true,
          platform: 'linux',
          shell: '/bin/bash',
          runtimePort: 8_000,
          runtimeTransportToken: 'transport-token-must-not-be-logged',
        };
      },
      getSessionToken: async () => 'session-token-must-not-be-logged',
      validateRemoteRuntime: async () => {},
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
      connectionLogDirectory: logDirectory,
    },
  );
  t.after(async () => {
    await service.shutdownConnections();
    await rm(logDirectory, { recursive: true, force: true });
  });

  const hostId = buildRemoteHostId(workspace);
  await service.connectHost(hostId);
  const firstHost = service.listHosts()[0];
  assert.equal(firstHost?.status, 'connected');
  assert.ok(firstHost?.connectedAt && firstHost.connectedAt <= Date.now());
  assert.ok(firstHost?.logFilePath?.startsWith(logDirectory));
  const firstLogPath = firstHost.logFilePath;
  await flushSSHConnectionLog(firstLogPath);
  const firstLog = await readFile(firstLogPath, 'utf8');
  assert.match(firstLog, /"event":"connection.started"/);
  assert.match(firstLog, /"event":"bootstrap.progress"/);
  assert.match(firstLog, /"status":"connected"/);
  assert.doesNotMatch(firstLog, /token-must-not-be-logged/);
  const registryRead = await service.readHostConnectionLog(hostId);
  assert.equal(registryRead.path, firstLogPath);
  assert.match(registryRead.content, /"status":"connected"/);

  await service.disconnectHost(hostId);
  await flushSSHConnectionLog(firstLogPath);
  assert.match(await readFile(firstLogPath, 'utf8'), /"event":"connection.disconnected"/);

  await service.connectHost(hostId);
  const secondHost = service.listHosts()[0];
  assert.ok(secondHost?.connectedAt);
  assert.ok(secondHost?.logFilePath);
  assert.notEqual(secondHost.logFilePath, firstLogPath);
});

test('system resume probes desired connected hosts once without waking idle hosts', async () => {
  const connectedWorkspace = remoteWorkspace('ws_resume_connected', '/workspace/connected');
  const idleWorkspace = remoteWorkspace('ws_resume_idle', '/workspace/idle', {
    host: 'idle.example.test',
    configAlias: 'idle-node',
  });
  const store = createStore([connectedWorkspace, idleWorkspace]);
  const tunnels = new FakeTunnelManager();
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store) as never,
    {
      bootstrapRemoteRuntime: async () => ({
        ok: true,
        platform: 'linux',
        shell: '/bin/bash',
        runtimePort: 8_000,
        runtimeTransportToken: 'transport-token',
      }),
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
    },
  );

  service.initializeConnectionRegistry();
  await service.connectHost(buildRemoteHostId(connectedWorkspace));
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  tunnels.healthCheckHandler = async (id) => {
    await probeGate;
    return Boolean(tunnels.getRuntimeUrl(id));
  };

  const firstRecovery = service.recoverConnectionsAfterSystemResume();
  const secondRecovery = service.recoverConnectionsAfterSystemResume();
  assert.equal(firstRecovery, secondRecovery);
  assert.equal(tunnels.healthCheckCalls.length, 1);
  assert.deepEqual(tunnels.healthCheckCalls[0]?.options, { disconnectOnFailure: true });

  releaseProbe();
  await firstRecovery;
  assert.equal(service.listHosts().find((host) => host.id === buildRemoteHostId(idleWorkspace))?.status, 'idle');

  await service.shutdownConnections();
});

test('a tunnel drop during project registration recovers the machine independently', async () => {
  const workspace = remoteWorkspace('ws_333333333333', '/workspace/project');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  let activations = 0;
  const workspaceManager = createWorkspaceManager(store, () => {
    activations += 1;
    if (activations === 1) tunnels.dropCurrent('dropped during registration');
  });
  let bootstrapCalls = 0;
  const states: SSHHostStateChanged[] = [];
  const service = new SSHService(
    store as never,
    tunnels as never,
    workspaceManager as never,
    {
      bootstrapRemoteRuntime: async () => {
        bootstrapCalls += 1;
        return {
          ok: true,
          platform: 'linux',
          shell: '/bin/bash',
          runtimePort: 8_000 + bootstrapCalls,
          runtimeTransportToken: `transport-${bootstrapCalls}`,
        };
      },
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
    },
  );
  service.on('host-state-changed', (state) => states.push(state));

  const result = await service.connectHost(buildRemoteHostId(workspace));
  assert.equal(activations, 0, 'Machine publication does not register projects');
  await assert.rejects(service.activateConnectedWorkspace(workspace.id), /superseded/);
  await waitUntil(() => service.listHosts()[0]?.status === 'connected');
  assert.equal(bootstrapCalls, 1, 'Transport recovery reuses the known daemon');
  assert.equal(tunnels.connectCalls, 2);
  assert.equal(activations, 1, 'Machine recovery does not retry a project operation');
  assert.equal(result.runtimeUrl, 'http://127.0.0.1:41001');
  assert.deepEqual(
    states.filter((state) => state.status === 'connected').map((state) => state.runtimeUrl),
    ['http://127.0.0.1:41001', 'http://127.0.0.1:41001'],
  );

  await service.shutdownConnections();
});

test('auth reset invalidates old work and serializes the next auth scope on the same host', async () => {
  const workspace = remoteWorkspace('ws_444444444444', '/workspace/project');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let bootstrapCalls = 0;
  let activeBootstraps = 0;
  let maxActiveBootstraps = 0;
  const progressMessages: string[] = [];
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store) as never,
    {
      bootstrapRemoteRuntime: async (options) => {
        bootstrapCalls += 1;
        activeBootstraps += 1;
        maxActiveBootstraps = Math.max(maxActiveBootstraps, activeBootstraps);
        if (bootstrapCalls === 1) {
          options.onProgress?.({ phase: 'starting', message: 'Current account progress' });
          await firstGate;
          options.onProgress?.({ phase: 'starting', message: 'Retired account progress' });
        }
        activeBootstraps -= 1;
        return {
          ok: true,
          platform: 'linux',
          shell: '/bin/bash',
          runtimePort: 8_000 + bootstrapCalls,
          runtimeTransportToken: `transport-${bootstrapCalls}`,
        };
      },
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
    },
  );
  service.on('bootstrap-progress', progress => progressMessages.push(progress.message));
  const hostId = buildRemoteHostId(workspace);
  const oldScope = service.connectHost(hostId);
  await waitUntil(() => bootstrapCalls === 1);

  await service.resetConnectionsForAuthScope();
  store.values.authenticatedUserId = 'user-b';
  const newScope = service.connectHost(hostId);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(bootstrapCalls, 1, 'new auth scope must wait for the old host operation');

  releaseFirst();
  await assert.rejects(oldScope, /superseded/);
  const connected = await newScope;
  assert.equal(bootstrapCalls, 2);
  assert.equal(maxActiveBootstraps, 1);
  assert.deepEqual(progressMessages, ['Current account progress'], 'A retired account must not write to the new account connection dialog');
  assert.equal(connected.runtimeUrl, 'http://127.0.0.1:41001');

  await service.shutdownConnections();
});

test('auth scope changes discard workspace id aliases instead of forming cycles', async () => {
  const pending = remoteWorkspace('ssh_444444444444', '/workspace/project');
  const store = createStore([pending]);
  const tunnels = new FakeTunnelManager();
  const idsByUser = new Map([
    ['user-a', 'ws_aaaaaaaaaaaa'],
    ['user-b', 'ws_bbbbbbbbbbbb'],
  ]);
  const workspaceManager = {
    async activateRemoteWorkspace(
      config: StoredRemoteWorkspace,
      _runtimeUrl: string,
      options?: { shouldPersist?: () => boolean },
    ): Promise<{ workspaceId: string }> {
      const userId = store.values.authenticatedUserId;
      const workspaceId = userId ? idsByUser.get(userId) : null;
      if (!workspaceId) throw new Error(`No runtime workspace id for ${userId}`);
      if (options?.shouldPersist && !options.shouldPersist()) {
        throw new Error('Remote workspace activation was superseded before persistence.');
      }
      store.values.workspaces = store.values.workspaces
        .filter((workspace) => workspace.workspaceKey !== config.workspaceKey);
      store.values.workspaces.push({ ...config, id: workspaceId });
      return { workspaceId };
    },
    getRemoteWorkspaceById(workspaceId: string): StoredRemoteWorkspace | null {
      return store.values.workspaces.find(
        (workspace): workspace is StoredRemoteWorkspace =>
          workspace.kind === 'ssh' && workspace.id === workspaceId,
      ) ?? null;
    },
  };
  const service = new SSHService(
    store as never,
    tunnels as never,
    workspaceManager as never,
    {
      bootstrapRemoteRuntime: async () => ({
        ok: true,
        platform: 'linux',
        shell: '/bin/bash',
        runtimePort: 8_000,
        runtimeTransportToken: 'transport-token',
      }),
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
    },
  );

  const first = await service.connectWorkspace(pending.id);
  assert.equal(first.config.id, 'ws_aaaaaaaaaaaa');

  await service.resetConnectionsForAuthScope();
  store.values.authenticatedUserId = 'user-b';
  const second = await service.connectWorkspace(first.config.id);
  assert.equal(second.config.id, 'ws_bbbbbbbbbbbb');

  await service.resetConnectionsForAuthScope();
  store.values.authenticatedUserId = 'user-a';
  const third = await service.connectWorkspace(second.config.id);
  assert.equal(third.config.id, 'ws_aaaaaaaaaaaa');

  await service.removeWorkspace(second.config.id);
  assert.deepEqual(store.values.workspaces, []);
  await service.shutdownConnections();
});

test('workspace id aliases remain acyclic when one auth scope returns A then B then A', async () => {
  const pending = remoteWorkspace('ssh_454545454545', '/workspace/project');
  const store = createStore([pending]);
  const tunnels = new FakeTunnelManager();
  const runtimeWorkspaceIds = [
    'ws_aaaaaaaaaaaa',
    'ws_bbbbbbbbbbbb',
    'ws_aaaaaaaaaaaa',
  ];
  const workspaceManager = {
    async activateRemoteWorkspace(
      config: StoredRemoteWorkspace,
      _runtimeUrl: string,
      options?: { shouldPersist?: () => boolean },
    ): Promise<{ workspaceId: string }> {
      const workspaceId = runtimeWorkspaceIds.shift();
      if (!workspaceId) throw new Error('No runtime workspace id available');
      if (options?.shouldPersist && !options.shouldPersist()) {
        throw new Error('Remote workspace activation was superseded before persistence.');
      }
      store.values.workspaces = store.values.workspaces
        .filter((workspace) => workspace.workspaceKey !== config.workspaceKey);
      store.values.workspaces.push({ ...config, id: workspaceId });
      return { workspaceId };
    },
    getRemoteWorkspaceById(workspaceId: string): StoredRemoteWorkspace | null {
      return store.values.workspaces.find(
        (workspace): workspace is StoredRemoteWorkspace =>
          workspace.kind === 'ssh' && workspace.id === workspaceId,
      ) ?? null;
    },
  };
  const service = new SSHService(
    store as never,
    tunnels as never,
    workspaceManager as never,
    {
      bootstrapRemoteRuntime: async () => ({
        ok: true,
        platform: 'linux',
        shell: '/bin/bash',
        runtimePort: 8_000,
        runtimeTransportToken: 'transport-token',
      }),
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
    },
  );
  const hostId = buildRemoteHostId(pending);

  const first = await service.connectWorkspace(pending.id);
  assert.equal(first.config.id, 'ws_aaaaaaaaaaaa');
  await service.disconnectHost(hostId);

  const second = await service.connectWorkspace(first.config.id);
  assert.equal(second.config.id, 'ws_bbbbbbbbbbbb');
  await service.disconnectHost(hostId);

  const third = await service.connectWorkspace(second.config.id);
  assert.equal(third.config.id, 'ws_aaaaaaaaaaaa');

  await service.removeWorkspace(second.config.id);
  assert.deepEqual(store.values.workspaces, []);
  await service.shutdownConnections();
});

test('a connected host drop preserves its endpoint and reuses the remote daemon', async () => {
  const first = remoteWorkspace('ws_555555555555', '/workspace/one');
  const second = remoteWorkspace('ws_666666666666', '/workspace/two');
  const store = createStore([first, second]);
  const tunnels = new FakeTunnelManager();
  let bootstrapCalls = 0;
  const disconnected: string[] = [];
  const states: SSHHostStateChanged[] = [];
  const runtimeAuthChanges: Array<{ runtimeUrl: string; token: string | null }> = [];
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store) as never,
    {
      bootstrapRemoteRuntime: async () => {
        bootstrapCalls += 1;
        return {
          ok: true,
          platform: 'linux',
          shell: '/bin/bash',
          runtimePort: 8_000 + bootstrapCalls,
          runtimeTransportToken: `transport-${bootstrapCalls}`,
        };
      },
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      configureRuntimeTransportAuth: (runtimeUrl, token) => {
        runtimeAuthChanges.push({ runtimeUrl, token });
      },
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
    },
  );
  service.on('workspace-disconnected', ({ workspaceId }) => disconnected.push(workspaceId));
  service.on('host-state-changed', (state) => states.push(state));

  const initial = await service.connectHost(buildRemoteHostId(first));
  tunnels.dropCurrent();
  assert.equal(service.listHosts()[0]?.status, 'connecting');
  assert.equal(service.listHosts()[0]?.runtimeUrl, 'http://127.0.0.1:41001');
  assert.deepEqual(states.at(-1), {
    ...states.find((state) => state.status === 'connected'),
    status: 'connecting',
    connected: false,
    attempts: 0,
    error: 'connection lost',
    connectedAt: null,
  });
  assert.deepEqual(disconnected, [], 'transient recovery must not publish workspace disconnects');

  await waitUntil(() => service.listHosts()[0]?.status === 'connected' && tunnels.connectCalls === 2);
  assert.equal(bootstrapCalls, 1);
  assert.equal(tunnels.connectCalls, 2);
  assert.equal(service.listHosts()[0]?.runtimeUrl, 'http://127.0.0.1:41001');
  assert.equal(service.listHosts()[0]?.generation, initial.generation);
  assert.equal(service.listHosts()[0]?.status, 'connected');
  assert.deepEqual(disconnected, []);
  assert.deepEqual(runtimeAuthChanges, [
    { runtimeUrl: 'http://127.0.0.1:41001', token: 'transport-1' },
    { runtimeUrl: 'http://127.0.0.1:41001', token: 'transport-1' },
  ]);

  await service.shutdownConnections();
});

test('removing a workspace while registration is in flight cannot persist it again', async () => {
  const removed = remoteWorkspace('ws_999999999999', '/workspace/removed');
  const retained = remoteWorkspace('ws_aaaaaaaaaaaa', '/workspace/retained');
  const store = createStore([removed, retained]);
  const tunnels = new FakeTunnelManager();
  let activationStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    activationStarted = resolve;
  });
  let releaseActivation!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseActivation = resolve;
  });
  let activationCalls = 0;
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store, async () => {
      activationCalls += 1;
      if (activationCalls === 1) {
        activationStarted();
        await gate;
      }
    }) as never,
    {
      bootstrapRemoteRuntime: async () => ({
        ok: true,
        platform: 'linux',
        shell: '/bin/bash',
        runtimePort: 8_000,
        runtimeTransportToken: 'transport-token',
      }),
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
    },
  );

  const connection = service.connectWorkspace(removed.id);
  await started;
  await service.removeWorkspace(removed.id);
  releaseActivation();
  await assert.rejects(connection, /superseded/);

  assert.equal(
    store.values.workspaces.some((workspace) => workspace.id === removed.id),
    false,
  );
  assert.equal(
    store.values.workspaces.some((workspace) => workspace.id === retained.id),
    true,
  );
  assert.equal(service.listHosts()[0]?.workspaces.length, 1);
  assert.equal(service.listHosts()[0]?.status, 'connected');
  assert.equal(tunnels.connectCalls, 1, 'Removing a folder must not reconnect its machine');

  await service.shutdownConnections();
});

test('failed hosts notify once after three visible attempts and continue quiet retries', async () => {
  const workspace = remoteWorkspace('ws_777777777777', '/workspace/project');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  let bootstrapCalls = 0;
  const states: SSHHostStateChanged[] = [];
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store) as never,
    {
      bootstrapRemoteRuntime: async () => {
        bootstrapCalls += 1;
        return { ok: false, phase: 'check', error: 'host unavailable' };
      },
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
      quietRetryDelayMs: () => 20,
    },
  );
  service.on('host-state-changed', (state) => states.push(state));
  const hostId = buildRemoteHostId(workspace);

  await assert.rejects(service.connectHost(hostId), /Could not reach the remote machine/);
  assert.equal(bootstrapCalls, 3);
  assert.deepEqual(
    states.filter((state) => state.status === 'connecting').map((state) => state.attempts),
    [1, 2, 3],
  );
  assert.equal(
    states.filter((state) => state.status === 'unreachable' && state.notifyUser).length,
    1,
  );

  await waitUntil(() => bootstrapCalls === 4);
  await service.disconnectHost(hostId);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(bootstrapCalls, 4);
  assert.equal(
    states.filter((state) => state.status === 'unreachable' && state.notifyUser).length,
    1,
  );

  await service.shutdownConnections();
});

test('interactive SSH authentication failures stop after the direct attempt', async () => {
  const workspace = remoteWorkspace('ws_interactive_auth', '/workspace/project');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  let bootstrapCalls = 0;
  const states: SSHHostStateChanged[] = [];
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store) as never,
    {
      bootstrapRemoteRuntime: async () => {
        bootstrapCalls += 1;
        return {
          ok: false,
          phase: 'check',
          error: 'Permission denied (publickey,password).',
        };
      },
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      retrySleep: async () => assert.fail('interactive authentication must not back off'),
      retryBaseDelayMs: 0,
      quietRetryDelayMs: () => 60_000,
    },
  );
  service.on('host-state-changed', (state) => states.push(state));
  const hostId = buildRemoteHostId(workspace);

  await assert.rejects(service.connectHost(hostId), /Could not reach the remote machine/);

  assert.equal(bootstrapCalls, 1);
  assert.deepEqual(
    states.filter((state) => state.status === 'connecting').map((state) => state.attempts),
    [1],
  );
  assert.equal(service.listHosts()[0]?.failure?.interactiveAuthRequired, true);
  assert.equal(
    states.filter((state) => state.status === 'unreachable' && state.notifyUser).length,
    0,
    'the authentication dialog owns this failure instead of an unavailable notification',
  );

  await service.disconnectHost(hostId);
  await service.shutdownConnections();
});

test('terminal remote runtime failures stop after one attempt and append runtime diagnostics', async (t) => {
  const workspace = remoteWorkspace('ws_runtime_fail', '/workspace/project');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  const logDirectory = await mkdtemp(join(tmpdir(), 'cairnly-ssh-runtime-failure-log-'));
  let bootstrapCalls = 0;
  const states: SSHHostStateChanged[] = [];
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store) as never,
    {
      bootstrapRemoteRuntime: async () => {
        bootstrapCalls += 1;
        return {
          ok: false,
          phase: 'auth',
          error: 'database migration failed at /private/remote/path',
          runtimeFailure: {
            code: 'migration_failed_terminal',
            message: 'Runtime data migration failed.',
            retryable: false,
            requestId: 'request-123',
          },
          runtimeDiagnostics: [{
            source: 'runtime.log',
            content: 'migration traceback\nAuthorization: Bearer [redacted]',
            truncated: false,
            sizeBytes: 54,
          }],
        };
      },
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      retrySleep: async () => assert.fail('terminal failure must not back off'),
      retryBaseDelayMs: 0,
      quietRetryDelayMs: () => 5,
      connectionLogDirectory: logDirectory,
    },
  );
  t.after(async () => {
    await service.shutdownConnections();
    await rm(logDirectory, { recursive: true, force: true });
  });
  service.on('host-state-changed', (state) => states.push(state));

  await assert.rejects(
    service.connectHost(buildRemoteHostId(workspace)),
    /could not prepare its local data/,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(bootstrapCalls, 1);
  assert.equal(tunnels.connectCalls, 0);
  assert.equal(service.listHosts()[0]?.status, 'runtime_failed');
  assert.deepEqual(service.listHosts()[0]?.failure, {
    kind: 'runtime_startup',
    code: 'migration_failed_terminal',
    phase: 'auth',
    message: 'The remote runtime could not prepare its local data.',
    retryable: false,
    requestId: 'request-123',
  });
  assert.equal(
    states.filter((state) => state.status === 'runtime_failed' && state.notifyUser).length,
    1,
  );
  const logPath = service.listHosts()[0]?.logFilePath;
  assert.ok(logPath);
  await flushSSHConnectionLog(logPath);
  const connectionLog = await readFile(logPath, 'utf8');
  assert.match(connectionLog, /"event":"runtime\.log\.tail"/);
  assert.match(connectionLog, /migration traceback/);
  assert.match(connectionLog, /Authorization: Bearer \[redacted\]/);
  assert.ok(
    connectionLog.indexOf('"event":"runtime.log.tail"')
      < connectionLog.indexOf('"event":"connection.failed"'),
  );
});

for (const [code, message] of [
  ['runtime_storage_owned', 'Another runtime is using this remote data directory. Cairnly could not safely take it over.'],
  ['runtime_stop_failed', 'The previous remote runtime could not be stopped safely.'],
  ['runtime_upgrade_refused', 'The remote runtime could not be upgraded safely.'],
]) {
  test(`auth staging reports ${code} as a lifecycle failure`, async (t) => {
    const workspace = remoteWorkspace('ws_ownership_failure', '/workspace/project');
    const store = createStore([workspace]);
    const tunnels = new FakeTunnelManager();
    const service = new SSHService(store as never, tunnels as never, createWorkspaceManager(store) as never, {
      bootstrapRemoteRuntime: async () => ({
        ok: false, phase: 'auth', error: message,
        runtimeFailure: { code, message, retryable: false },
      }),
      getSessionToken: async () => 'synthetic-session',
      validateRemoteRuntime: async () => assert.fail('a refused owner must not be connected'),
      retrySleep: async () => assert.fail('non-retryable failure must not retry'),
    });
    t.after(() => service.shutdownConnections());
    await assert.rejects(service.connectHost(buildRemoteHostId(workspace)), { message });
    assert.equal(service.listHosts()[0]?.failure?.kind, 'runtime_startup');
    assert.equal(service.listHosts()[0]?.failure?.code, code);
    assert.equal(tunnels.connectCalls, 0);
  });
}

test('confirmed force stop recovers an empty machine Space without registering a folder', async (t) => {
  const store = createStore([]);
  const tunnels = new FakeTunnelManager();
  let stops = 0;
  let bootstraps = 0;
  const commands: string[] = [];
  t.mock.method(sshCommands, 'run', async (_opts, command: string) => {
    commands.push(command); stops += 1;
    return { ok: true, stdout: '{"ok":true}', stderr: '', exitCode: 0 };
  });
  const service = new SSHService(store as never, tunnels as never, createWorkspaceManager(store, () => assert.fail('recovery registered a folder')) as never, {
    bootstrapRemoteRuntime: async () => {
      bootstraps += 1;
      return stops ? { ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8000, runtimeTransportToken: 'fresh-token' }
        : { ok: false, phase: 'start', error: 'Previous Runtime survived', runtimeFailure: {
          code: 'runtime_stop_failed', message: 'Previous Runtime survived', retryable: false,
          forceStopTarget: { pid: 321, processStartedAt: 123.5 },
        } };
    },
    getSessionToken: async () => 'session-token', validateRemoteRuntime: async () => {},
    configureRuntimeTransportAuth: () => {}, retrySleep: async () => {}, retryBaseDelayMs: 0,
  });
  t.after(() => service.shutdownConnections());
  const manager = new SpaceManager(store as never, service, {
    getLocalRuntimeUrl: () => 'http://local.test', activateWorkspace: async () => null,
    captureWorkspaceAttachmentScope: () => { const account = store.values.authenticatedUserId; return () => store.values.authenticatedUserId === account; },
    getLocalRuntimeConnection: () => ({ connected: true, runtimeUrl: 'http://local.test', generation: 1, status: 'connected', error: null }),
    onLocalRuntimeChanged: () => () => {},
  } as never);
  const space = manager.createSshSpace({ host: 'build.example.test', user: 'developer', port: 22, preferences: { name: 'Build', icon: 'server' } });
  await assert.rejects(manager.activate(space.id));
  const failed = manager.getSnapshot().spaces.find(candidate => candidate.id === space.id)!;
  assert.equal(failed.failure?.canForceStop, true);
  const confirmation = { spaceId: space.id, accountId: 'user-a', generation: failed.generation, forceStopId: failed.failure!.forceStopId! };
  store.set('lastActiveSpaceId', 'space_local');
  await assert.rejects(manager.forceRestart(confirmation), /changed|available/i);
  assert.equal(stops, 0, 'Switching away revokes a pending confirmation');
  store.set('lastActiveSpaceId', space.id);
  const endpoint = await manager.forceRestart(confirmation);
  assert.ok(endpoint?.runtimeUrl);
  assert.equal(stops, 1);
  assert.equal(bootstraps, 2);
  assert.match(commands[0], /--user-id 'user-a' --json --force --expected-pid 321 --expected-started-at 123\.5/);
  assert.ok(!commands[0].includes('session-token'));
  assert.deepEqual(store.values.workspaces, []);
  assert.equal(manager.getSnapshot().spaces.find(candidate => candidate.id === space.id)?.connected, true);
  await assert.rejects(manager.forceRestart(confirmation), /changed|available/i);
  assert.equal(stops, 1, 'Old confirmation cannot kill a recovered runtime');
});

for (const changed of ['account', 'generation', 'attempt', 'unverified', 'refused'] as const) {
  test(`force stop refuses ${changed} ownership without sending an SSH command`, async (t) => {
    const workspace = remoteWorkspace('ws_force_failure', '/workspace/project');
    const store = createStore([workspace]);
    const tunnels = new FakeTunnelManager();
    t.mock.method(sshCommands, 'run', async () => assert.fail('unconfirmed runtime signalled'));
    const service = new SSHService(store as never, tunnels as never, createWorkspaceManager(store) as never, {
      bootstrapRemoteRuntime: async () => ({ ok: false, phase: 'start', error: 'Stop refused', runtimeFailure: {
        code: changed === 'refused' ? 'runtime_storage_owned' : 'runtime_stop_failed', message: 'Stop refused', retryable: false,
        ...(changed !== 'unverified' ? { forceStopTarget: { pid: 321, processStartedAt: 123.5 } } : {}),
      } }),
      getSessionToken: async () => 'session-token', validateRemoteRuntime: async () => {}, retrySleep: async () => {},
    });
    t.after(() => service.shutdownConnections());
    const hostId = buildRemoteHostId(workspace);
    await assert.rejects(service.connectHost(hostId));
    const generation = service.listHosts()[0].generation;
    const spaceId = store.values.spaces.find(space => space.kind === 'ssh')!.id;
    store.set('lastActiveSpaceId', spaceId);
    if (changed === 'account') store.values.authenticatedUserId = 'user-b';
    await assert.rejects(service.forceStopHostRuntime(hostId, {
      accountId: 'user-a', generation: generation + (changed === 'generation' ? 1 : 0), spaceId,
      forceStopId: changed === 'attempt' ? 'retired-failure' : service.listHosts()[0]?.failure?.forceStopId ?? '',
    }), /changed|available|verified/i);
  });
}

for (const response of ['refused', 'malformed', 'account-changed', 'space-changed', 'account-changed-during-release'] as const) {
  test(`force recovery never reboots over a ${response} stop result`, async (t) => {
    const store = createStore([]);
    const tunnels = new FakeTunnelManager();
    let bootstraps = 0;
    const service = new SSHService(store as never, tunnels as never, createWorkspaceManager(store) as never, {
      bootstrapRemoteRuntime: async () => {
        bootstraps += 1;
        return { ok: false, phase: 'start', error: 'Runtime survived', runtimeFailure: {
          code: 'runtime_stop_failed', message: 'Runtime survived', retryable: false,
          forceStopTarget: { pid: 321, processStartedAt: 123.5 },
        } };
      },
      getSessionToken: async () => 'session-token', validateRemoteRuntime: async () => {}, retrySleep: async () => {},
    });
    t.after(() => service.shutdownConnections());
    const states: SSHHostStateChanged[] = [];
    service.on('host-state-changed', state => states.push(state));
    if (response === 'account-changed-during-release') {
      let swapped = false;
      t.mock.method(tunnels, 'releaseEndpoint', async () => {
        if (swapped) return;
        swapped = true;
        store.set('authenticatedUserId', 'user-b');
        await service.resetConnectionsForAuthScope();
        states.length = 0;
      });
    }
    t.mock.method(sshCommands, 'run', async () => {
      if (response === 'account-changed') {
        store.set('authenticatedUserId', 'user-b');
        await service.resetConnectionsForAuthScope();
        return { ok: true, stdout: '{"ok":true}', stderr: '', exitCode: 0 };
      }
      if (response === 'space-changed') store.set('lastActiveSpaceId', 'space_local');
      if (response === 'space-changed' || response === 'account-changed-during-release') return { ok: true, stdout: '{"ok":true}', stderr: '', exitCode: 0 };
      return { ok: true, stdout: response === 'malformed' ? 'not-json' : '{"ok":false,"error":"runtime_stop_failed","message":"Permission denied"}', stderr: '', exitCode: 0 };
    });
    const manager = new SpaceManager(store as never, service, {
      getLocalRuntimeUrl: () => 'http://local.test', activateWorkspace: async () => null,
      captureWorkspaceAttachmentScope: () => { const account = store.values.authenticatedUserId; return () => store.values.authenticatedUserId === account; },
      getLocalRuntimeConnection: () => ({ connected: true, runtimeUrl: 'http://local.test', generation: 1, status: 'connected', error: null }),
      onLocalRuntimeChanged: () => () => {},
    } as never);
    const space = manager.createSshSpace({ host: 'build.example.test', user: 'developer', port: 22, preferences: { name: 'Build', icon: 'server' } });
    await assert.rejects(manager.activate(space.id));
    const failed = manager.getSnapshot().spaces.find(candidate => candidate.id === space.id)!;
    await assert.rejects(manager.forceRestart({ spaceId: space.id, accountId: 'user-a', generation: failed.generation, forceStopId: failed.failure!.forceStopId! }));
    assert.equal(bootstraps, 1, 'A refused or unverified stop cannot start another Runtime writer');
    assert.equal(tunnels.connectCalls, 0);
    assert.equal(manager.getSnapshot().spaces.find(candidate => candidate.id === space.id)?.connected, false);
    if (response === 'account-changed-during-release') assert.deepEqual(states, [], 'Retired force-stop cleanup cannot publish host state into a new account');
  });
}

test('a bootstrap result without transport auth is never tunneled or published', async () => {
  const workspace = remoteWorkspace('ws_bbbbbbbbbbbb', '/workspace/project');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store) as never,
    {
      bootstrapRemoteRuntime: async () => ({
        ok: true,
        platform: 'linux',
        shell: '/bin/bash',
        runtimePort: 8_000,
      }),
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {
        assert.fail('runtime without transport auth must not be validated');
      },
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
      quietRetryDelayMs: () => 60_000,
    },
  );

  await assert.rejects(
    service.connectHost(buildRemoteHostId(workspace)),
    /could not authenticate/i,
  );
  assert.equal(tunnels.connectCalls, 0);
  assert.equal(service.listHosts()[0]?.runtimeUrl, null);
  assert.equal(service.listHosts()[0]?.status, 'runtime_failed');
  assert.deepEqual(service.listHosts()[0]?.failure, {
    kind: 'runtime_authentication',
    code: 'runtime_transport_auth_missing',
    phase: 'auth',
    message: 'The remote runtime could not authenticate.',
    retryable: false,
  });
  await service.shutdownConnections();
});

for (const scenario of [
  { status: 500, code: 'internal_error', kind: 'runtime_validation', failureCode: 'runtime_validation_failed', retryable: true },
  { status: 503, code: 'unavailable', kind: 'runtime_validation', failureCode: 'runtime_validation_failed', retryable: true },
  { status: 401, code: 'runtime_transport_unauthorized', kind: 'runtime_authentication', failureCode: 'runtime_transport_unauthorized', retryable: false },
  { status: 409, code: 'client_version_incompatible', kind: 'runtime_incompatible', failureCode: 'runtime_api_incompatible', retryable: false },
  { status: 409, code: 'conflict', kind: 'runtime_validation', failureCode: 'runtime_validation_failed', retryable: false },
]) {
  test(`Runtime validation HTTP ${scenario.status}/${scenario.code} is not an unreachable machine`, async t => {
    const workspace = remoteWorkspace('ws_cccccccccccc', '/workspace/project');
    const store = createStore([workspace]);
    const tunnels = new FakeTunnelManager();
    const logDirectory = await mkdtemp(join(tmpdir(), 'cairnly-runtime-validation-'));
    const authUpdates: Array<string | null> = [];
    let validationCalls = 0;
    const service = new SSHService(store as never, tunnels as never,
      createWorkspaceManager(store, () => assert.fail('unverified Runtime cannot register projects')) as never, {
        bootstrapRemoteRuntime: async () => ({ ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8_000, runtimeTransportToken: 'transport-token' }),
        getSessionToken: async () => 'session-token',
        validateRemoteRuntime: async () => {
          validationCalls += 1;
          throw new RuntimeError(scenario.status, {
            code: scenario.code, message: 'Runtime validation failed', request_id: 'validation-request-id',
          });
        },
        configureRuntimeTransportAuth: (_url, token) => { authUpdates.push(token); },
        retrySleep: async () => { assert.equal(scenario.retryable, true); },
        retryBaseDelayMs: 0,
        quietRetryDelayMs: () => 60_000,
        connectionLogDirectory: logDirectory,
      });
    t.after(async () => { await service.shutdownConnections(); await rm(logDirectory, { recursive: true, force: true }); });

    await assert.rejects(service.connectHost(buildRemoteHostId(workspace)));
    const host = service.listHosts()[0]!;
    assert.equal(host.status, 'runtime_failed');
    assert.equal(host.runtimeUrl, null);
    assert.equal(host.failure?.kind, scenario.kind);
    assert.equal(host.failure?.code, scenario.failureCode);
    assert.equal(host.failure?.retryable, scenario.retryable);
    assert.equal(host.failure?.requestId, 'validation-request-id');
    assert.notEqual(host.failure?.interactiveAuthRequired, true, 'An HTTP failure must not ask for SSH credentials');
    assert.equal(validationCalls, scenario.retryable ? 3 : 1);
    assert.equal(authUpdates.at(-1), null, 'Unverified Runtime transport credentials are retired');
    await flushSSHConnectionLog(host.logFilePath!);
    const log = await readFile(host.logFilePath!, 'utf8');
    assert.ok(log.includes('validation-request-id'), 'Connection diagnostics retain the Runtime request ID');
    assert.ok(log.includes(scenario.code), 'The original API error code remains diagnostic evidence');
  });
}

test('a rejected remote runtime session fails once without reachability retries', async () => {
  const workspace = remoteWorkspace('ws_cccccccccccc', '/workspace/project');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  let bootstrapCalls = 0;
  let validationCalls = 0;
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store) as never,
    {
      bootstrapRemoteRuntime: async () => {
        bootstrapCalls += 1;
        return {
          ok: true,
          platform: 'linux',
          shell: '/bin/bash',
          runtimePort: 8_000,
          runtimeTransportToken: 'transport-token',
        };
      },
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async (_runtimeUrl, expectedUserId) => {
        validationCalls += 1;
        assertRemoteRuntimeValidation({
          compatible: true,
          remoteUserId: '',
          expectedUserId,
        });
      },
      retrySleep: async () => assert.fail('terminal auth failure must not back off'),
      retryBaseDelayMs: 0,
      quietRetryDelayMs: () => 1,
    },
  );

  await assert.rejects(
    service.connectHost(buildRemoteHostId(workspace)),
    /could not authenticate/i,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(bootstrapCalls, 1);
  assert.equal(validationCalls, 1);
  assert.equal(tunnels.connectCalls, 1);
  assert.equal(service.listHosts()[0]?.status, 'runtime_failed');
  assert.deepEqual(service.listHosts()[0]?.failure, {
    kind: 'runtime_authentication',
    code: 'runtime_session_rejected',
    phase: 'auth',
    message: 'The remote runtime could not authenticate.',
    retryable: false,
  });
  await service.shutdownConnections();
});

test('an incompatible remote runtime fails once without connection retries', async () => {
  const workspace = remoteWorkspace('ws_dddddddddddd', '/workspace/project');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  let bootstrapCalls = 0;
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store) as never,
    {
      bootstrapRemoteRuntime: async () => {
        bootstrapCalls += 1;
        return {
          ok: true,
          platform: 'linux',
          shell: '/bin/bash',
          runtimePort: 8_000,
          runtimeTransportToken: 'transport-token',
        };
      },
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async (_runtimeUrl, expectedUserId) => {
        assertRemoteRuntimeValidation({
          compatible: false,
          remoteUserId: expectedUserId,
          expectedUserId,
        });
      },
      retrySleep: async () => assert.fail('terminal compatibility failure must not back off'),
      retryBaseDelayMs: 0,
      quietRetryDelayMs: () => 1,
    },
  );

  await assert.rejects(
    service.connectHost(buildRemoteHostId(workspace)),
    /not compatible/i,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(bootstrapCalls, 1);
  assert.equal(tunnels.connectCalls, 1);
  assert.equal(service.listHosts()[0]?.status, 'runtime_failed');
  assert.deepEqual(service.listHosts()[0]?.failure, {
    kind: 'runtime_incompatible',
    code: 'runtime_api_incompatible',
    phase: 'start',
    message: 'The remote runtime is not compatible with this Cairnly version.',
    retryable: false,
  });
  await service.shutdownConnections();
});

test('SSH connects without a Cairnly Cloud session and skips cloud auth staging', async (t) => {
  const workspace = remoteWorkspace('ws_eeeeeeeeeeee', '/workspace/project');
  const store = createStore([workspace]);
  store.values.authenticatedUserId = 'ada';
  const tunnels = new FakeTunnelManager();
  const bootstraps: Array<{ userId?: string; sessionToken?: string }> = [];
  const validations: string[] = [];
  let stageCalls = 0;
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store) as never,
    {
      bootstrapRemoteRuntime: async (options) => {
        bootstraps.push({ userId: options.userId, sessionToken: options.sessionToken });
        return { ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8_000, runtimeTransportToken: 'transport-token' };
      },
      stageRemoteRuntimeAuth: async () => {
        stageCalls += 1;
        return { ok: true };
      },
      getSessionToken: async () => null,
      validateRemoteRuntime: async (_runtimeUrl, expectedUserId) => {
        validations.push(expectedUserId);
        assertRemoteRuntimeValidation({ compatible: true, remoteUserId: 'ada', expectedUserId });
      },
      configureRuntimeTransportAuth: () => {},
      retrySleep: async () => assert.fail('a connect without Cairnly Cloud must not back off'),
      retryBaseDelayMs: 0,
      quietRetryDelayMs: () => 1,
    },
  );
  t.after(() => service.shutdownConnections());

  await service.connectHost(buildRemoteHostId(workspace));

  assert.deepEqual(bootstraps, [{ userId: 'ada', sessionToken: undefined }],
    'the remote runtime runs under the local account id with no cloud token');
  assert.deepEqual(validations, ['ada']);
  assert.equal(service.listHosts()[0]?.connected, true);

  await service.restageSessionToken();
  assert.equal(stageCalls, 0, 'cloud auth is never staged while Cairnly Cloud is not connected');
});

test('a remote runtime owned by another local profile is rejected', () => {
  assert.throws(
    () => assertRemoteRuntimeValidation({ compatible: true, remoteUserId: 'bob', expectedUserId: 'ada' }),
    (error: { failure?: { code?: string }; diagnosticMessage?: string }) =>
      error.failure?.code === 'runtime_user_mismatch' && /different local profile/.test(error.diagnosticMessage ?? ''),
  );
  assert.doesNotThrow(
    () => assertRemoteRuntimeValidation({ compatible: true, remoteUserId: 'ada', expectedUserId: 'ada' }),
  );
});

test('picker save publishes only the registered workspace id and rolls back atomically', async () => {
  const successfulStore = createStore([]);
  const successfulTunnels = new FakeTunnelManager();
  const runtimeWorkspaceId = 'ws_888888888888';
  const successfulManager = {
    async activateRemoteWorkspace(
      config: StoredRemoteWorkspace,
    ): Promise<{ workspaceId: string }> {
      const registered = { ...config, id: runtimeWorkspaceId };
      successfulStore.values.workspaces = successfulStore.values.workspaces
        .filter((workspace) => workspace.workspaceKey !== config.workspaceKey);
      successfulStore.values.workspaces.push(registered);
      return { workspaceId: runtimeWorkspaceId };
    },
    getRemoteWorkspaceById(workspaceId: string): StoredRemoteWorkspace | null {
      return successfulStore.values.workspaces.find(
        (workspace): workspace is StoredRemoteWorkspace =>
          workspace.kind === 'ssh' && workspace.id === workspaceId,
      ) ?? null;
    },
  };
  const successfulService = new SSHService(
    successfulStore as never,
    successfulTunnels as never,
    successfulManager as never,
    {
      bootstrapRemoteRuntime: async () => ({
        ok: true,
        platform: 'linux',
        shell: '/bin/bash',
        runtimePort: 8_000,
        runtimeTransportToken: 'transport-token',
      }),
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
    },
  );
  const successfulStates: SSHHostStateChanged[] = [];
  successfulService.on('host-state-changed', (state) => successfulStates.push(state));
  (successfulService as unknown as {
    pickerSessions: Map<string, {
      id: string;
      host: string;
      user: string;
      port: number;
      identityFile: string;
      configAlias: string;
      createdAt: string;
      expiresAt: number;
    }>;
  }).pickerSessions.set('picker-success', {
    id: 'picker-success',
    host: 'build.example.test',
    user: 'developer',
    port: 22,
    identityFile: '~/.ssh/build',
    configAlias: 'build-node',
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: Date.now() + 60_000,
  });

  const saved = await successfulService.savePickerSession({
    sessionId: 'picker-success',
    label: 'Project',
    remoteRoot: '/workspace/project',
  });
  assert.equal(saved.id, runtimeWorkspaceId);
  assert.deepEqual(successfulStore.values.workspaces.map((workspace) => workspace.id), [
    runtimeWorkspaceId,
  ]);
  assert.deepEqual(
    successfulStates
      .filter((state) => state.status === 'connected')
      .map((state) => state.workspaceIds),
    [[], [runtimeWorkspaceId]],
  );
  await successfulService.shutdownConnections();

  const failedStore = createStore([]);
  const failedTunnels = new FakeTunnelManager();
  const concurrentLocalWorkspace = {
    id: 'ws_777777777777',
    kind: 'local' as const,
    label: 'Added while SSH was connecting',
    workspaceRoot: '/workspace/local',
    workspaceKey: '/workspace/local',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const failedService = new SSHService(
    failedStore as never,
    failedTunnels as never,
    {
      async activateRemoteWorkspace(): Promise<{ workspaceId: string }> {
        if (!failedStore.values.workspaces.some(
          (workspace) => workspace.id === concurrentLocalWorkspace.id,
        )) {
          failedStore.values.workspaces.push(concurrentLocalWorkspace);
        }
        throw new Error('registration rejected');
      },
      getRemoteWorkspaceById(): StoredRemoteWorkspace | null {
        return null;
      },
    } as never,
    {
      bootstrapRemoteRuntime: async () => ({
        ok: true,
        platform: 'linux',
        shell: '/bin/bash',
        runtimePort: 8_000,
        runtimeTransportToken: 'transport-token',
      }),
      getSessionToken: async () => 'session-token',
      validateRemoteRuntime: async () => {},
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
    },
  );
  const failedStates: SSHHostStateChanged[] = [];
  failedService.on('host-state-changed', (state) => failedStates.push(state));
  (failedService as unknown as {
    pickerSessions: Map<string, {
      id: string;
      host: string;
      user: string;
      port: number;
      createdAt: string;
      expiresAt: number;
    }>;
  }).pickerSessions.set('picker-failure', {
    id: 'picker-failure',
    host: 'failed.example.test',
    user: 'developer',
    port: 22,
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: Date.now() + 60_000,
  });

  await assert.rejects(
    failedService.savePickerSession({
      sessionId: 'picker-failure',
      label: 'Failed project',
      remoteRoot: '/workspace/project',
    }),
    /registration rejected/,
  );
  assert.deepEqual(failedStore.values.workspaces, [concurrentLocalWorkspace]);
  const retainedSpace = failedService.listHosts();
  assert.equal(retainedSpace.length, 1);
  assert.equal(retainedSpace[0]?.status, 'connected');
  assert.deepEqual(retainedSpace[0]?.workspaces, []);
  assert.equal(failedStates.at(-1)?.status, 'connected');
  assert.equal(failedTunnels.disconnectCalls.length, 0, 'A failed first folder must leave the machine connected');
  assert.deepEqual(failedStates.at(-1)?.workspaceIds, []);
  await failedService.shutdownConnections();
});

test('remote workspace rename persists without connecting its host', async () => {
  const workspace = remoteWorkspace('ws_999999999999', '/workspace/rename');
  const store = createStore([workspace]);
  const tunnels = new FakeTunnelManager();
  let bootstrapCalls = 0;
  const states: SSHHostStateChanged[] = [];
  const service = new SSHService(
    store as never,
    tunnels as never,
    createWorkspaceManager(store) as never,
    {
      bootstrapRemoteRuntime: async () => {
        bootstrapCalls += 1;
        throw new Error('rename must not bootstrap');
      },
      getSessionToken: async () => null,
      validateRemoteRuntime: async () => {},
      retrySleep: async () => {},
      retryBaseDelayMs: 0,
    },
  );
  service.on('host-state-changed', (state) => states.push(state));

  const renamed = service.renameWorkspace(workspace.id, '  Renamed remote project  ');

  assert.equal(renamed.label, 'Renamed remote project');
  assert.equal(renamed.connected, false);
  assert.equal(renamed.runtimeUrl, null);
  assert.equal(store.values.workspaces[0]?.label, 'Renamed remote project');
  assert.equal(service.listWorkspaces()[0]?.label, 'Renamed remote project');
  assert.deepEqual(states.at(-1)?.workspaceIds, [workspace.id]);
  assert.equal(service.listHosts()[0]?.workspaces[0]?.label, 'Renamed remote project');
  assert.equal(bootstrapCalls, 0);
  assert.equal(tunnels.connectCalls, 0);
  await service.shutdownConnections();
});

type StagedAuth = {
  host: string;
  user?: string;
  sshPort?: number;
  configAlias?: string;
  userId: string;
  sessionToken: string;
};

test('a refreshed session token is staged to connected hosts only', async (t) => {
  const store = createStore([]);
  const tunnels = new FakeTunnelManager();
  let sessionToken = 'access-token-1';
  const staged: StagedAuth[] = [];
  const service = new SSHService(store as never, tunnels as never, createWorkspaceManager(store) as never, {
    bootstrapRemoteRuntime: async (options) => (options.user === 'bob'
      ? {
        ok: false, phase: 'auth', error: 'runtime refused',
        runtimeFailure: { code: 'runtime_upgrade_refused', message: 'runtime refused', retryable: false },
      }
      : { ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8000, runtimeTransportToken: 'transport-alice' }),
    stageRemoteRuntimeAuth: async (options) => {
      staged.push(options);
      return { ok: true };
    },
    getSessionToken: async () => sessionToken, validateRemoteRuntime: async () => {},
    configureRuntimeTransportAuth: () => {}, retrySleep: async () => {}, retryBaseDelayMs: 0,
  });
  t.after(() => service.shutdownConnections());
  const connection = { host: 'build.test', port: 22, configAlias: 'build-node' };
  ensureSshSpace(store as never, { ...connection, user: 'Alice' });
  ensureSshSpace(store as never, { ...connection, user: 'bob' });
  await service.connectHostDescriptor({ ...connection, user: 'Alice' });
  await assert.rejects(service.connectHostDescriptor({ ...connection, user: 'bob' }));
  assert.deepEqual(staged, [], 'connecting stages through bootstrap, not the restage path');

  sessionToken = 'access-token-2';
  await service.restageSessionToken();

  assert.deepEqual(staged.map(({ host, user, sshPort, configAlias, userId, sessionToken: token }) => ({
    host, user, sshPort, configAlias, userId, sessionToken: token,
  })), [{
    host: 'build.test', user: 'Alice', sshPort: 22, configAlias: 'build-node',
    userId: 'user-a', sessionToken: 'access-token-2',
  }]);
});

test('restaging is skipped without a local session token or a connected host', async (t) => {
  const store = createStore([]);
  const tunnels = new FakeTunnelManager();
  let sessionToken: string | null = 'access-token-1';
  let tokenReads = 0;
  const staged: StagedAuth[] = [];
  const service = new SSHService(store as never, tunnels as never, createWorkspaceManager(store) as never, {
    bootstrapRemoteRuntime: async () => (
      { ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8000, runtimeTransportToken: 'transport' }
    ),
    stageRemoteRuntimeAuth: async (options) => {
      staged.push(options);
      return { ok: true };
    },
    getSessionToken: async () => {
      tokenReads += 1;
      return sessionToken;
    },
    validateRemoteRuntime: async () => {},
    configureRuntimeTransportAuth: () => {}, retrySleep: async () => {}, retryBaseDelayMs: 0,
  });
  t.after(() => service.shutdownConnections());

  await service.restageSessionToken();
  assert.equal(tokenReads, 0, 'no connected host: nothing to stage');

  const connection = { host: 'build.test', user: 'Alice', port: 22, configAlias: 'build-node' };
  ensureSshSpace(store as never, connection);
  await service.connectHostDescriptor(connection);
  sessionToken = null;
  await service.restageSessionToken();
  assert.deepEqual(staged, []);
});

test('a failed restage is logged for that host and does not throw', async (t) => {
  const store = createStore([]);
  const tunnels = new FakeTunnelManager();
  const logDirectory = await mkdtemp(join(tmpdir(), 'cairnly-ssh-restage-log-'));
  const service = new SSHService(store as never, tunnels as never, createWorkspaceManager(store) as never, {
    bootstrapRemoteRuntime: async () => (
      { ok: true, platform: 'linux', shell: '/bin/bash', runtimePort: 8000, runtimeTransportToken: 'transport' }
    ),
    stageRemoteRuntimeAuth: async () => ({
      ok: false,
      error: 'ssh: connect to host build.test port 22: Connection refused',
      runtimeFailure: { code: 'ssh_unreachable', message: 'unreachable', retryable: true },
    }),
    getSessionToken: async () => 'access-token-2', validateRemoteRuntime: async () => {},
    configureRuntimeTransportAuth: () => {}, retrySleep: async () => {}, retryBaseDelayMs: 0,
    connectionLogDirectory: logDirectory,
  });
  t.after(async () => {
    await service.shutdownConnections();
    await rm(logDirectory, { recursive: true, force: true });
  });
  const connection = { host: 'build.test', user: 'Alice', port: 22, configAlias: 'build-node' };
  ensureSshSpace(store as never, connection);
  await service.connectHostDescriptor(connection);

  await service.restageSessionToken();

  const host = service.listHosts().find((entry) => entry.connected);
  assert.ok(host?.logFilePath);
  await flushSSHConnectionLog(host.logFilePath);
  const entries = (await readFile(host.logFilePath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const failure = entries.find((entry) => entry.event === 'auth.restage_failed');
  assert.equal(failure?.level, 'warn');
  assert.match(String(failure?.detail?.error), /Connection refused/);
  assert.equal(host.connected, true, 'a failed restage leaves the host connected');
  assert.doesNotMatch(JSON.stringify(entries), /access-token-2/, 'the token never reaches the log');
});
