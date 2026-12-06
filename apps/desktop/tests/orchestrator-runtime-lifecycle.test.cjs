const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const test = require('node:test');
const { createServer } = require('node:http');
const { createRuntimeAuthRenderer } = require('./fixtures/runtime-auth-renderer.cjs');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const defaultRuntimeCliStatus = () => ({
  running: true,
  pid: 1234,
  port: 7000,
  lockPath: null,
  version: 'test',
  authToken: null,
  healthy: true,
});
let runtimeCliStatusImpl = async () => defaultRuntimeCliStatus();
let runtimeCliStopCalls = 0;

const fakeRuntimeCli = {
  status: async () => await runtimeCliStatusImpl(),
  ensureReady: async () => 'http://127.0.0.1:7000',
  freshInstallAndStart: async () => 'http://127.0.0.1:7000',
  restart: async () => 'http://127.0.0.1:7000',
  stop: async () => {
    runtimeCliStopCalls += 1;
  },
  invoke: async () => ({ status: 0, stdout: '', stderr: '' }),
  authToken: () => null,
  commandInfo: () => ({ mode: 'packaged', command: 'cairnly-local-runtime', argsPrefix: [] }),
};

let latestWorkspaceManager = null;

class FakeWorkspaceManager {
  constructor() {
    latestWorkspaceManager = this;
    this.authenticatedUserId = null;
    this.remoteWorkspaces = new Map();
    this.warmRuntimeAssetsImpl = async () => {};
    this.warmRuntimeAssetsCalls = 0;
    this.ensureRuntimeImpl = async () => ({ runtimeUrl: 'http://127.0.0.1:7000' });
    this.restartImpl = async () => 'http://127.0.0.1:7000';
  }

  getRuntimeCli() {
    return fakeRuntimeCli;
  }

  listLocalWorkspaces() {
    return [];
  }

  getAuthenticatedUserId() {
    return this.authenticatedUserId;
  }

  setAuthenticatedUserId(userId) {
    this.authenticatedUserId = userId;
  }

  async ensureRuntime(...args) {
    return await this.ensureRuntimeImpl(...args);
  }

  async warmRuntimeAssets(...args) {
    this.warmRuntimeAssetsCalls += 1;
    return await this.warmRuntimeAssetsImpl(...args);
  }

  async restart(...args) {
    return await this.restartImpl(...args);
  }

  async ensureReady() {
    return await this.getRuntimeCli().ensureReady();
  }

  async activateLocalWorkspace() {
    throw new Error('activateLocalWorkspace should not be called in this test');
  }

  getLocalWorkspaceById() {
    return null;
  }

  getLocalWorkspaceByRoot() {
    return null;
  }

  getRemoteWorkspaceById(workspaceId) {
    return this.remoteWorkspaces.get(workspaceId) ?? null;
  }

  getRemoteBinding(workspace) {
    return {
      workspaceId: workspace.id,
      workspacePath: workspace.workspaceRoot,
      label: workspace.label,
      kind: 'ssh',
      remoteWorkspaceId: workspace.id,
    };
  }
}

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') {
    return {
      app: {
        getVersion: () => '0.0.0-test',
        getPath: () => '/tmp',
        getAppPath: () => process.cwd(),
        isPackaged: false,
      },
      BrowserWindow: class BrowserWindow {},
      shell: { openExternal: async () => {} },
      session: {
        fromPartition: () => ({
          cookies: {
            remove: async () => {},
            set: async () => {},
          },
        }),
      },
    };
  }
  if (
    request === './workspace-manager'
    || request === './workspace-manager.js'
    || request.endsWith('/workspace-manager')
    || request.endsWith('/workspace-manager.js')
  ) {
    return { WorkspaceManager: FakeWorkspaceManager };
  }
  return originalLoad.call(this, request, parent, isMain);
};

require('tsx/cjs');

const { Orchestrator } = require('../src/main/workspaces/orchestrator.ts');
const { WorkspaceManager: RealWorkspaceManager } = require('../src/main/workspaces/workspace-manager.ts');
const { SpaceManager } = require('../src/main/spaces/space-manager.ts');
const { deleteLocalWorkspaceRecord, listRemovedLocalWorkspaceRecords, forgetRemovedLocalWorkspaceRecords,
  archiveUnlistedLocalWorkspaceRecord } = require('../src/main/config/store.ts');
const { restoreRemovedLocalWorkspace } = require('../src/main/workspaces/removed-workspaces.ts');
Module._load = originalLoad;

function createStore() {
  const values = new Map([
    ['workspaces', []],
    ['authenticatedUserId', null],
    ['clientProfileId', 'test-client-profile'],
    ['lastActiveWorkspaceId', null],
    ['experimentalFeatures', { ssh_workspaces: false, acp_harnesses: false }],
  ]);
  return {
    get: (key) => values.get(key),
    set: (key, value) => {
      values.set(key, value);
    },
    delete: (key) => {
      values.delete(key);
    },
    clear: () => {
      values.clear();
    },
  };
}

function createIssueStore() {
  const issues = [];
  return {
    issues,
    add: (issue) => {
      const added = { id: `issue-${issues.length + 1}`, ...issue };
      issues.push(added);
      return added;
    },
    dismiss: () => true,
    dismissMatching: () => 0,
  };
}

function createHarness() {
  latestWorkspaceManager = null;
  runtimeCliStatusImpl = async () => defaultRuntimeCliStatus();
  runtimeCliStopCalls = 0;
  const issueStore = createIssueStore();
  const store = createStore();
  const orchestrator = new Orchestrator(store, issueStore);
  orchestrator.log = () => {};
  const workspaceManager = latestWorkspaceManager;
  assert.ok(workspaceManager, 'Orchestrator should construct a workspace manager');

  const supervisorStarts = [];
  orchestrator.runtimeSupervisor = {
    start: (runtimeUrl) => {
      supervisorStarts.push(runtimeUrl);
    },
    stop: () => {},
  };
  orchestrator.refreshRuntimeMetadata = async () => null;

  return { orchestrator, workspaceManager, supervisorStarts, issueStore, store };
}

function localProjectHarness(runtimeUrl) {
  const harness = createHarness();
  const { store, orchestrator, workspaceManager } = harness;
  const project = { id: 'ws_aaaaaaaaaaaa', kind: 'local', label: 'My project',
    workspaceRoot: '/repo/project', workspaceKey: 'local:///repo/project',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-10-04T12:00:00Z',
    appearance: { icon: 'rocket', color: 'teal' } };
  store.set('workspaces', [project]);
  store.set('removedWorkspaces', []);
  workspaceManager.store = store;
  for (const method of ['readWorkspaces', 'writeWorkspaces', 'records', 'rememberRuntimeWorkspace']) {
    workspaceManager[method] = RealWorkspaceManager.prototype[method];
  }
  workspaceManager.listLocalWorkspaces = () => store.get('workspaces').map(row => ({
    id: row.id, kind: 'local', label: row.label, workspace_root: row.workspaceRoot, updated_at: row.updatedAt,
  }));
  workspaceManager.listRemovedLocalWorkspaces = () => listRemovedLocalWorkspaceRecords(store).map(row => ({
    id: row.id, label: row.label, workspace_root: row.workspaceRoot, removed_at: row.removedAt, folder_exists: true,
  }));
  workspaceManager.getLocalWorkspaceById = id => store.get('workspaces').find(row => row.id === id) ?? null;
  workspaceManager.deleteLocalWorkspace = (id, removedAt) => deleteLocalWorkspaceRecord(store, id, removedAt);
  orchestrator.localRuntimeUrl = runtimeUrl;
  orchestrator.state = { ...orchestrator.state, user: { id: 'user-a' }, runtimeUrl, runtimeStatus: 'ready' };
  return { ...harness, project };
}

async function localHttpRuntime(t, handle) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const req = new Request(input, init);
    const text = await req.text();
    const request = { path: new URL(req.url).pathname, method: req.method, body: text ? JSON.parse(text) : null };
    requests.push(request);
    const result = await handle(request);
    return new Response(JSON.stringify(result.body), {
      status: result.status ?? 200, headers: { 'Content-Type': 'application/json' },
    });
  });
  return { runtimeUrl: 'http://127.0.0.1:7350', requests };
}

function chatReference(workspaceId, chatId, overrides = {}) {
  return {
    workspace_id: workspaceId, chat_id: chatId, chat_url: `cairnly://workspace/${workspaceId}/chat/${chatId}`,
    title: 'Existing conversation', status: 'active', workspace_root: '/repo/existing',
    workspace_key: null, workspace_name: 'Existing project', workspace_archived: false,
    archive_updated_at: null, is_manager: false,
    created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-02T00:00:00Z',
    appearance: { icon: 'rocket', color: 'teal' }, worktree: null, ...overrides,
  };
}

test('chat links resolve an existing local conversation without creating or dispatching work', async t => {
  const { runtimeUrl, requests } = await localHttpRuntime(t, request => {
    assert.equal(request.method, 'GET');
    assert.equal(request.path, '/api/chats/chat_existing/reference');
    return { body: chatReference('ws_aaaaaaaaaaaa', 'chat_existing', { workspace_root: '/repo/project' }) };
  });
  const { orchestrator, project, store } = localProjectHarness(runtimeUrl);
  const before = structuredClone(store.get('workspaces'));
  const target = await orchestrator.resolveChatDeepLink?.({ url: 'cairnly://workspace/ws_aaaaaaaaaaaa/chat/chat_existing' }) ?? null;
  assert.deepEqual(target, { workspaceId: project.id, chatId: 'chat_existing', registered: false });
  assert.equal(requests.length, 1);
  assert.deepEqual(store.get('workspaces'), [{ ...before[0], runtimeWorkspaceKey: null }]);
  assert.equal(store.get('lastActiveWorkspaceId'), null, 'Resolution cannot take focus before the renderer accepts it');
});

test('a Coordinator link remembers its unlisted Runtime project with original IDs and registration key', async t => {
  const source = chatReference('ws_bbbbbbbbbbbb', 'manager_fixture', { is_manager: true });
  const target = chatReference('ws_cccccccccccc', 'chat_existing');
  const { runtimeUrl, requests } = await localHttpRuntime(t, request => {
    assert.equal(request.method, 'GET', 'Chat navigation must not modify Runtime registrations or history');
    return { body: request.path === '/api/chats/manager_fixture/reference' ? source : target };
  });
  const { orchestrator, workspaceManager, store, project } = localProjectHarness(runtimeUrl);
  workspaceManager.store = store;
  workspaceManager.rememberRuntimeWorkspace = RealWorkspaceManager.prototype.rememberRuntimeWorkspace;
  const result = await orchestrator.resolveChatDeepLink?.({
    url: 'cairnly://workspace/ws_cccccccccccc/chat/chat_existing',
    sourceWorkspaceId: source.workspace_id, sourceChatId: source.chat_id,
  }) ?? null;
  assert.deepEqual(result, { workspaceId: target.workspace_id, chatId: target.chat_id, registered: true });
  assert.deepEqual(requests.map(request => request.path), ['/api/chats/manager_fixture/reference', '/api/chats/chat_existing/reference']);
  assert.equal(store.get('workspaces')[0], project);
  const remembered = store.get('workspaces').find(row => row.id === target.workspace_id);
  assert.equal(remembered?.label, 'Existing project');
  assert.equal(remembered?.workspaceRoot, '/repo/existing');
  assert.equal(remembered?.runtimeWorkspaceKey, null);
  assert.deepEqual(remembered?.appearance, { icon: 'rocket', color: 'teal' });
  assert.equal(store.get('lastActiveWorkspaceId'), null);
});

for (const rejected of [
  { workspace_id: 'ws_bbbbbbbbbbbb' },
  { chat_id: 'chat_other' },
  { status: 'archived' },
  { workspace_archived: true },
]) {
  test(`chat link resolution rejects a mismatched or archived reference ${JSON.stringify(rejected)}`, async t => {
    const { runtimeUrl } = await localHttpRuntime(t, () => ({ body: chatReference('ws_aaaaaaaaaaaa', 'chat_existing', rejected) }));
    const { orchestrator, store, project } = localProjectHarness(runtimeUrl);
    await assert.rejects(() => orchestrator.resolveChatDeepLink({ url: 'cairnly://workspace/ws_aaaaaaaaaaaa/chat/chat_existing' }), /chat|workspace|archiv/i);
    assert.deepEqual(store.get('workspaces'), [project]);
  });
}

test('an unlisted chat cannot use the local Runtime without an owned source conversation', async t => {
  const { runtimeUrl, requests } = await localHttpRuntime(t, () => { throw new Error('No local request is authorized'); });
  const { orchestrator, store, project } = localProjectHarness(runtimeUrl);
  await assert.rejects(() => orchestrator.resolveChatDeepLink({ url: 'cairnly://workspace/ws_cccccccccccc/chat/chat_existing' }), /source|project|unavailable/i);
  assert.deepEqual(store.get('workspaces'), [project]);
  assert.equal(requests.length, 0);
});

test('a removed project cannot be restored just by clicking an old chat link', async t => {
  const { runtimeUrl, requests } = await localHttpRuntime(t, () => { throw new Error('The local recycle record denies navigation'); });
  const { orchestrator, store, project } = localProjectHarness(runtimeUrl);
  store.set('workspaces', []);
  store.set('removedWorkspaces', [{ ...project, removedAt: '2026-10-06T00:00:00Z' }]);
  await assert.rejects(orchestrator.resolveChatDeepLink({ url: 'cairnly://workspace/ws_aaaaaaaaaaaa/chat/chat_existing' }), /restore.*recycle/i);
  assert.deepEqual(store.get('workspaces'), []);
  assert.equal(store.get('removedWorkspaces').length, 1);
  assert.equal(requests.length, 0);
});

test('a Coordinator reference cannot borrow a saved SSH project with the same ID', async t => {
  const { runtimeUrl, requests } = await localHttpRuntime(t, () => ({ body: chatReference('ws_cccccccccccc', 'chat_existing') }));
  const { orchestrator, store, project } = localProjectHarness(runtimeUrl);
  store.set('workspaces', [project, { ...project, id: 'ws_cccccccccccc', kind: 'ssh', spaceId: 'remote-space' }]);
  orchestrator.getWorkspaceSession = async () => ({ runtimeUrl, connected: true, generation: 1 });
  await assert.rejects(orchestrator.resolveChatDeepLink({
    url: 'cairnly://workspace/ws_cccccccccccc/chat/chat_existing', sourceWorkspaceId: 'ws_bbbbbbbbbbbb', sourceChatId: 'manager_fixture',
  }), /source.*Space|different Space/i);
  assert.equal(requests.length, 0);
});

for (const changedScope of ['account', 'Runtime']) {
  test(`chat link resolution cannot remember a project after its ${changedScope} changes`, async t => {
    const entered = deferred();
    const reply = deferred();
    const { runtimeUrl } = await localHttpRuntime(t, async () => {
      entered.resolve();
      await reply.promise;
      return { body: chatReference('ws_bbbbbbbbbbbb', 'manager_fixture', { is_manager: true }) };
    });
    const { orchestrator, store, project } = localProjectHarness(runtimeUrl);
    const operation = orchestrator.resolveChatDeepLink({
      url: 'cairnly://workspace/ws_cccccccccccc/chat/chat_existing',
      sourceWorkspaceId: 'ws_bbbbbbbbbbbb', sourceChatId: 'manager_fixture',
    });
    await entered.promise;
    if (changedScope === 'account') await orchestrator.patchState({ user: { id: 'user-b' } });
    else orchestrator.beginLocalRuntimeOperation();
    reply.resolve();
    await assert.rejects(operation, /stale|changed|superseded/i);
    assert.deepEqual(store.get('workspaces'), [project]);
  });
}

function createFakeWindow() {
  const win = new EventEmitter();
  win.isDestroyed = () => false;
  win.isFullScreen = () => false;
  win.isMinimized = () => false;
  win.restore = () => {};
  win.show = () => {};
  win.focus = () => {};
  win.webContents = new EventEmitter();
  win.webContents.isDestroyed = () => false;
  win.webContents.send = () => {};
  return win;
}

test('background local attachment publishes the project without changing Space or project focus', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  workspaceManager.setAuthenticatedUserId('alice');
  orchestrator.localRuntimeUrl = 'http://local.test';
  await orchestrator.patchState({ user: { id: 'alice' }, runtimeStatus: 'ready', runtimeUrl: 'http://local.test', activeWorkspaceId: 'remote-project', activeWorkspaceKind: 'ssh' });
  orchestrator.activeRemoteWorkspaceId = 'remote-project';
  workspaceManager.activateLocalWorkspace = async (_path, _url, _label, options) => {
    assert.equal(options.shouldPersist(), true);
    return { workspaceId: 'ws_111111111111' };
  };
  const current = orchestrator.captureWorkspaceAttachmentScope('local', 'alice');
  assert.deepEqual(await orchestrator.attachLocalWorkspace('/tmp/imported-repo', 'http://local.test', 'Imported', current), { workspaceId: 'ws_111111111111' });
  assert.equal(orchestrator.state.activeWorkspaceId, 'remote-project');
  assert.equal(orchestrator.activeRemoteWorkspaceId, 'remote-project');
  assert.equal(orchestrator.store.get('lastActiveWorkspaceId'), null);
  assert.equal(orchestrator.workspaceRuntimeUrls.get('ws_111111111111'), 'http://local.test');
});

test('attachment scope survives user metadata refresh but not sign-out and sign-in as the same user', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  workspaceManager.setAuthenticatedUserId('alice');
  await orchestrator.patchState({ user: { id: 'alice' } });
  const current = orchestrator.captureWorkspaceAttachmentScope('ssh', 'alice');
  assert.throws(() => orchestrator.captureWorkspaceAttachmentScope('ssh', 'bob'), /superseded/);
  await orchestrator.patchState({ user: { id: 'alice', username: 'Alice' } });
  assert.equal(current(), true);
  await orchestrator.patchState({ user: null });
  await orchestrator.patchState({ user: { id: 'alice' } });
  assert.equal(current(), false);
});

test('a same-port local restart invalidates an import attachment scope', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  workspaceManager.setAuthenticatedUserId('alice');
  orchestrator.localRuntimeUrl = 'http://local.test';
  await orchestrator.patchState({ user: { id: 'alice' }, runtimeStatus: 'ready', runtimeUrl: 'http://local.test' });
  const current = orchestrator.captureWorkspaceAttachmentScope('local', 'alice');
  orchestrator.beginLocalRuntimeOperation();
  assert.equal(current(), false);
  await assert.rejects(orchestrator.attachLocalWorkspace('/tmp/imported-repo', 'http://local.test', 'Imported', current), /superseded/);
});

test('local registration cannot persist a project after its import owner expires', async (t) => {
  // Exercise real registration/persistence without constructing a live Runtime manager.
  const manager = Object.create(RealWorkspaceManager.prototype);
  manager.store = createStore();
  const response = deferred();
  t.mock.method(globalThis, 'fetch', async () => { await response.promise; return Response.json({ workspace_id: 'ws_111111111111' }); });
  let current = true;
  const registration = manager.activateLocalWorkspace('/tmp/imported-repo', 'http://local.test', 'Imported', { shouldPersist: () => current });
  current = false;
  response.resolve();
  await assert.rejects(registration, /superseded/);
  assert.deepEqual(manager.store.get('workspaces'), []);
});

test('re-registering a folder retires its old Runtime binding from restored tool views', async (t) => {
  const { orchestrator } = createHarness();
  const manager = Object.create(RealWorkspaceManager.prototype);
  manager.store = orchestrator.store;
  orchestrator.ws = manager;
  const runtimeUrl = 'http://local.test';
  orchestrator.localRuntimeUrl = runtimeUrl;
  await orchestrator.patchState({ runtimeStatus: 'ready', runtimeUrl, user: { id: 'alice' } });
  let registeredId = 'ws_111111111111';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ workspace_id: registeredId }));

  await orchestrator.initializeForWorkspace('/tmp/retained-space-project');
  assert.equal(orchestrator.state.workspaceRuntimeUrls.ws_111111111111, runtimeUrl);

  // A different Runtime user scope may assign a new ID to the same folder.
  // Registration replaces the desktop record by workspaceKey, not just by ID.
  registeredId = 'ws_222222222222';
  await orchestrator.initializeForWorkspace('/tmp/retained-space-project');
  assert.equal(manager.getLocalWorkspaceById('ws_111111111111'), null);
  assert.equal(orchestrator.state.activeWorkspaceId, registeredId);
  assert.equal(orchestrator.state.workspaceRuntimeUrls[registeredId], runtimeUrl);
  assert.equal(orchestrator.state.workspaceRuntimeUrls.ws_111111111111, undefined,
    'a retained Files/Git pane must not receive a live endpoint for an obsolete workspace ID');
});

test('later host patches cannot republish bindings for removed projects', async () => {
  const { orchestrator } = createHarness();
  const runtimeUrl = 'http://local.test';
  orchestrator.localRuntimeUrl = runtimeUrl;
  orchestrator.store.set('workspaces', [{ id: 'ws_current', kind: 'local' }]);
  await orchestrator.patchState({
    runtimeStatus: 'ready', runtimeUrl, user: { id: 'alice' },
    workspaceRuntimeUrls: { ws_removed: runtimeUrl, ws_remote_removed: 'http://remote.test' },
  });
  assert.deepEqual(orchestrator.state.workspaceRuntimeUrls, { ws_current: runtimeUrl });
  await orchestrator.patchState({ notice: null });
  assert.deepEqual(orchestrator.state.workspaceRuntimeUrls, { ws_current: runtimeUrl });
});

test('main publishes local transport credentials to the isolated renderer before API use', async (t) => {
  const renderer = await createRuntimeAuthRenderer();
  t.after(() => renderer.close());
  let token = 'first-daemon-token';
  const server = createServer((req, res) => {
    const authenticated = req.headers.authorization === `Bearer ${token}`;
    res.writeHead(authenticated ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(authenticated ? [] : { detail: { code: 'unauthorized', message: 'Missing or invalid bearer token' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const runtimeUrl = `http://127.0.0.1:${server.address().port}`;
  const { orchestrator, workspaceManager } = createHarness();
  const win = createFakeWindow();
  t.after(() => orchestrator.clearMetadataRetry());
  win.webContents.send = renderer.receive;
  orchestrator.win = win;
  const originalAuthToken = fakeRuntimeCli.authToken;
  fakeRuntimeCli.authToken = () => token;
  t.after(() => { fakeRuntimeCli.authToken = originalAuthToken; });
  workspaceManager.ensureRuntimeImpl = async () => ({ runtimeUrl, user: { id: 'test-user' }, llms: [{}] });

  await orchestrator.ensureAppRuntime();
  assert.equal((await renderer.api.fetchWorkspaces(runtimeUrl)).length, 0,
    'renderer must be authorized through IPC, independently of main token state');

  token = 'replacement-daemon-token';
  await orchestrator.ensureAppRuntime(true);
  assert.equal((await renderer.api.fetchWorkspaces(runtimeUrl)).length, 0,
    'a same-port runtime restart must update the renderer credential');

  const reloaded = await createRuntimeAuthRenderer();
  t.after(() => reloaded.close());
  win.webContents.send = reloaded.receive;
  await orchestrator.handleMessage({ type: 'ready' });
  assert.equal((await reloaded.api.fetchWorkspaces(runtimeUrl)).length, 0,
    'renderer reload must receive credentials before its initial state');

  orchestrator.localRuntimeUrl = null;
  await orchestrator.patchState({ runtimeUrl: null });
  assert.equal(reloaded.api.runtimeAuthTokenForUrl(runtimeUrl), null,
    'retired runtime credentials must be cleared');
});

test('auxiliary-only renderer receives credentials only after runtime readiness', async (t) => {
  const { orchestrator } = createHarness();
  const win = createFakeWindow();
  const messages = [];
  const originalAuthToken = fakeRuntimeCli.authToken;
  fakeRuntimeCli.authToken = () => 'auxiliary-token';
  t.after(() => { fakeRuntimeCli.authToken = originalAuthToken; });
  orchestrator.localRuntimeUrl = 'http://127.0.0.1:7400';
  win.webContents.send = (channel, payload) => messages.push({ channel, payload });
  const remove = orchestrator.addAuxiliaryWindow(win);
  t.after(remove);
  win.webContents.emit('did-finish-load');
  assert.deepEqual(messages.slice(0, 2).map(({ payload }) => payload.type), ['runtimeConnection', 'initState']);
  assert.equal(messages[0].payload.transportToken, null, 'a retained URL does not authorize an unready runtime');
  messages.length = 0;
  await orchestrator.patchState({ runtimeStatus: 'ready', runtimeUrl: orchestrator.localRuntimeUrl });
  assert.deepEqual(messages.map(({ payload }) => payload.type), ['runtimeConnection', 'statePatch']);
  assert.equal(messages[0].payload.transportToken, 'auxiliary-token');
  messages.length = 0;
  await orchestrator.patchState({ notice: 'Updated' });
  assert.deepEqual(messages.map(({ payload }) => payload.type), ['runtimeConnection', 'statePatch']);
  assert.equal(messages[0].payload.transportToken, 'auxiliary-token');
});

test('authenticated-user changes invalidate auxiliary sessions before publishing host state', async () => {
  const { orchestrator } = createHarness();
  const events = [];
  const unsubscribe = orchestrator.onAuthenticatedUserChanged(() => {
    events.push(`cleanup:${orchestrator.getAuthenticatedUserId()}`);
  });
  orchestrator.postMessage = () => events.push('publish');
  await orchestrator.patchState({ user: { id: 'user-a' } });
  await orchestrator.patchState({ user: { id: 'user-a', name: 'Renamed' } });
  await orchestrator.patchState({ user: { id: 'user-b' } });
  await orchestrator.patchState({ user: null });
  assert.deepEqual(events, [
    'cleanup:user-a', 'publish', 'publish', 'cleanup:user-b', 'publish', 'cleanup:null', 'publish',
  ]);
  unsubscribe();
  await orchestrator.patchState({ user: { id: 'user-c' } });
  assert.equal(events.at(-1), 'publish');
  assert.equal(events.length, 8);
});

test('Space snapshots reach auxiliary windows after refreshed transport credentials', async () => {
  const { orchestrator } = createHarness();
  const main = createFakeWindow();
  const pet = createFakeWindow();
  const destroyed = createFakeWindow();
  const events = [];
  main.webContents.send = (channel, payload) => events.push({ window: 'main', channel, payload });
  pet.webContents.send = (channel, payload) => events.push({ window: 'pet', channel, payload });
  destroyed.webContents.send = () => assert.fail('Do not publish to a destroyed renderer');
  orchestrator.setWindow(main);
  const removePet = orchestrator.addAuxiliaryWindow(pet);
  orchestrator.addAuxiliaryWindow(destroyed);
  destroyed.isDestroyed = () => true;
  orchestrator.onLocalRuntimeChanged(() => orchestrator.broadcastSpaces({
    activeSpaceId: 'space_local', spaces: [{ id: 'space_local', generation: orchestrator.getLocalRuntimeConnection().generation }],
  }));
  events.length = 0;
  orchestrator.localRuntimeUrl = 'http://127.0.0.1:7400';
  await orchestrator.patchState({ runtimeStatus: 'ready', runtimeUrl: orchestrator.localRuntimeUrl });
  for (const window of ['main', 'pet']) {
    const messages = events.filter(event => event.window === window);
    const credentialIndex = messages.findIndex(event => event.payload.type === 'runtimeConnection');
    const spaceIndex = messages.findIndex(event => event.channel === 'spaces:changed');
    assert.ok(credentialIndex >= 0 && spaceIndex > credentialIndex, `${window} receives credentials before authorizing a new Space generation`);
    assert.equal(messages[spaceIndex].payload.spaces[0].generation, orchestrator.getLocalRuntimeConnection().generation);
  }
  removePet();
});

test('early runtime asset warmup is shared with normal daemon startup', async () => {
  const { orchestrator, workspaceManager, supervisorStarts, issueStore } = createHarness();
  const warmupEntered = deferred();
  const warmupResult = deferred();
  let ensureRuntimeCalls = 0;

  workspaceManager.warmRuntimeAssetsImpl = async () => {
    warmupEntered.resolve();
    await warmupResult.promise;
  };
  workspaceManager.ensureRuntimeImpl = async () => {
    ensureRuntimeCalls += 1;
    return { runtimeUrl: 'http://127.0.0.1:7040' };
  };

  const earlyWarmup = orchestrator.warmAppRuntimeAssets();
  const duplicateWarmup = orchestrator.warmAppRuntimeAssets();
  assert.strictEqual(duplicateWarmup, earlyWarmup);
  await warmupEntered.promise;

  const startup = orchestrator.ensureAppRuntime();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(workspaceManager.warmRuntimeAssetsCalls, 1);
  assert.equal(ensureRuntimeCalls, 0, 'daemon startup must wait for asset materialization');

  warmupResult.resolve();
  await earlyWarmup;
  assert.deepEqual(await startup, {
    authenticated: true,
    runtimeUrl: 'http://127.0.0.1:7040',
  });
  assert.equal(workspaceManager.warmRuntimeAssetsCalls, 1);
  assert.equal(ensureRuntimeCalls, 1);
  assert.deepEqual(supervisorStarts, ['http://127.0.0.1:7040']);
  assert.equal(issueStore.issues.length, 0);
});

test('failed automatic warmup is terminal until explicit user repair', async () => {
  const { orchestrator, workspaceManager, supervisorStarts, issueStore } = createHarness();
  let warmupAttempt = 0;
  let ensureRuntimeCalls = 0;

  workspaceManager.warmRuntimeAssetsImpl = async () => {
    warmupAttempt += 1;
    if (warmupAttempt === 1) throw new Error('embedded restore failed');
  };
  workspaceManager.ensureRuntimeImpl = async () => {
    ensureRuntimeCalls += 1;
    return { runtimeUrl: 'http://127.0.0.1:7041' };
  };

  await assert.rejects(orchestrator.ensureAppRuntime(), /embedded restore failed/);
  await assert.rejects(orchestrator.ensureAppRuntime(), /embedded restore failed/);
  assert.equal(workspaceManager.warmRuntimeAssetsCalls, 1, 'automatic startup must retain the failed warmup');
  assert.equal(ensureRuntimeCalls, 0);

  await orchestrator.repairRuntimeFromUser();
  assert.equal(workspaceManager.warmRuntimeAssetsCalls, 2, 'explicit repair may make one new warmup attempt');
  assert.equal(ensureRuntimeCalls, 1);
  assert.deepEqual(supervisorStarts, ['http://127.0.0.1:7041']);
  assert.equal(issueStore.issues.length, 2, 'each failed automatic startup is classified for the user');
});

test('runtime ready without Cairnly Cloud makes the local profile the user and enables SSH', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  const navigations = [];
  orchestrator.postNavigate = (to) => navigations.push(to);
  workspaceManager.ensureRuntimeImpl = async () => ({
    runtimeUrl: 'http://127.0.0.1:7050',
    profile: { id: 'ada', display_name: 'Ada', email: null, avatar_url: null },
    user: null,
    cloudConfigured: false,
    userFetchFailed: false,
  });

  assert.deepEqual(await orchestrator.ensureAppRuntime(), {
    authenticated: true,
    runtimeUrl: 'http://127.0.0.1:7050',
  });

  assert.equal(orchestrator.state.user.id, 'ada');
  assert.equal(orchestrator.state.user.name, 'Ada');
  assert.equal(orchestrator.state.cloudAccount, null);
  assert.equal(orchestrator.state.cloudAvailable, false);
  assert.equal(orchestrator.state.lifecycle.phase, 'ready');
  assert.equal(orchestrator.getAuthenticatedUserId(), 'ada');
  assert.equal(workspaceManager.getAuthenticatedUserId(), 'ada', 'the local id is the account id for local data and SSH');
  assert.equal(orchestrator.isSshAvailable(), true);
  assert.equal(orchestrator.desktopState.sshAvailable, true);
  assert.deepEqual(navigations, [], 'nothing navigates to a sign-in screen');
});

test('a connected cloud account is kept apart from the local user', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  workspaceManager.ensureRuntimeImpl = async () => ({
    runtimeUrl: 'http://127.0.0.1:7056',
    profile: { id: 'ada', display_name: 'Ada' },
    user: { id: 'supabase-uuid', email: 'ada@example.com' },
    cloudConfigured: true,
    userFetchFailed: false,
  });

  await orchestrator.ensureAppRuntime();

  assert.equal(orchestrator.state.user.id, 'ada');
  assert.equal(orchestrator.state.cloudAccount.id, 'supabase-uuid');
  assert.equal(orchestrator.state.cloudAvailable, true);
  assert.equal(orchestrator.isCloudConnected(), true);
  assert.equal(workspaceManager.getAuthenticatedUserId(), 'ada', 'ownership never follows the cloud account');
});

test('without a local profile response the OS user name is the local user', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  workspaceManager.ensureRuntimeImpl = async () => ({ runtimeUrl: 'http://127.0.0.1:7057', profile: null, user: null });

  const result = await orchestrator.ensureAppRuntime();

  assert.equal(result.authenticated, true);
  assert.ok(orchestrator.state.user?.id, 'a local user is always set once the runtime is ready');
  assert.equal(workspaceManager.getAuthenticatedUserId(), orchestrator.state.user.id);
});

test('a missing local profile response keeps the owner id the runtime reported last time', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  workspaceManager.setAuthenticatedUserId('5f0c2d9e7a1b4c3d');
  workspaceManager.ensureRuntimeImpl = async () => ({ runtimeUrl: 'http://127.0.0.1:7059', profile: null, user: null });

  await orchestrator.ensureAppRuntime();

  assert.equal(orchestrator.state.user.id, '5f0c2d9e7a1b4c3d');
  assert.notEqual(orchestrator.state.user.name, '5f0c2d9e7a1b4c3d', 'the opaque id is never shown as a name');
  assert.equal(workspaceManager.getAuthenticatedUserId(), '5f0c2d9e7a1b4c3d');
});

test('messages dispatch with no Cairnly Cloud account', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  workspaceManager.ensureRuntimeImpl = async () => ({
    runtimeUrl: 'http://127.0.0.1:7058',
    profile: { id: 'ada', display_name: 'Ada' },
    user: null,
    cloudConfigured: true,
    userFetchFailed: false,
  });
  await orchestrator.ensureAppRuntime();
  const navigations = [];
  orchestrator.postNavigate = (to) => navigations.push(to);
  let restarts = 0;
  orchestrator.restartRuntimeAndReload = async () => { restarts += 1; };
  const refreshes = [];
  orchestrator.refreshRuntimeMetadata = async (runtimeUrl, reason) => { refreshes.push(reason); return null; };

  await orchestrator.handleMessage({ type: 'ready' });
  await orchestrator.handleMessage({ type: 'restartRuntime' });
  await orchestrator.handleMessage({ type: 'newChat' });

  assert.equal(restarts, 1);
  assert.deepEqual(refreshes, ['renderer ready']);
  assert.equal(orchestrator.state.user.id, 'ada', 'no message clears the local user');
  assert.equal(orchestrator.state.notice, null, 'no login-required notice is published');
  assert.deepEqual(navigations, []);
});

test('connecting Cairnly Cloud records the cloud account without touching the local user or SSH', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  orchestrator.localRuntimeUrl = 'http://127.0.0.1:7059';
  orchestrator.state = {
    ...orchestrator.state,
    runtimeUrl: orchestrator.localRuntimeUrl,
    runtimeStatus: 'ready',
    user: { id: 'ada' },
    cloudAvailable: true,
  };
  workspaceManager.setAuthenticatedUserId('ada');
  let resets = 0;
  orchestrator.setRemoteConnectionResetter(async () => { resets += 1; });
  let tokenHandOuts = 0;
  orchestrator.setSessionTokenRefreshedListener(async () => { tokenHandOuts += 1; });

  await orchestrator.handleAuthenticatedUser({ id: 'supabase-uuid', email: 'ada@example.com' });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(orchestrator.state.cloudAccount.id, 'supabase-uuid');
  assert.equal(orchestrator.state.user.id, 'ada');
  assert.equal(workspaceManager.getAuthenticatedUserId(), 'ada');
  assert.equal(resets, 0, 'connecting the cloud never resets SSH connections');
  assert.equal(tokenHandOuts, 1, 'connected SSH remotes are handed the new cloud session');
  await orchestrator.patchState({ cloudAccount: null });
});

test('a confirmed cloud 401 disconnects only the cloud account', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const req = new Request(input, init);
    requests.push(`${req.method} ${new URL(req.url).pathname}`);
    if (new URL(req.url).pathname === '/api/auth/whoami') {
      return new Response(JSON.stringify({ code: 'unauthorized', message: 'Not authenticated' }), {
        status: 401, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const { orchestrator, workspaceManager } = createHarness();
  const navigations = [];
  orchestrator.postNavigate = (to) => navigations.push(to);
  orchestrator.clearWebClientAuthCookie = async () => {};
  let resets = 0;
  orchestrator.setRemoteConnectionResetter(async () => { resets += 1; });
  orchestrator.localRuntimeUrl = 'http://127.0.0.1:7060';
  orchestrator.activeWorkspace = { kind: 'local', workspaceId: 'ws_aaaaaaaaaaaa', workspacePath: '/repo' };
  orchestrator.state = {
    ...orchestrator.state,
    runtimeUrl: orchestrator.localRuntimeUrl,
    runtimeStatus: 'ready',
    activeWorkspaceId: 'ws_aaaaaaaaaaaa',
    user: { id: 'ada' },
    cloudAccount: { id: 'supabase-uuid' },
    cloudAvailable: true,
  };
  workspaceManager.setAuthenticatedUserId('ada');

  await orchestrator.handleMessage({ type: 'verifyAuth' });

  assert.ok(requests.includes('GET /api/auth/whoami'));
  assert.ok(requests.includes('POST /api/auth/logout'), 'the runtime cloud tokens are cleared');
  assert.equal(orchestrator.state.cloudAccount, null);
  assert.equal(orchestrator.state.user.id, 'ada', 'the local user stays signed in');
  assert.equal(orchestrator.state.activeWorkspaceId, 'ws_aaaaaaaaaaaa', 'the active workspace is kept');
  assert.notEqual(orchestrator.activeWorkspace, null);
  assert.equal(workspaceManager.getAuthenticatedUserId(), 'ada');
  assert.equal(resets, 0, 'SSH connections are kept');
  assert.deepEqual(navigations, [], 'nothing navigates to /login');
});

test('disconnecting Cairnly Cloud keeps the local user, workspace and SSH', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ ok: true }), {
    status: 200, headers: { 'content-type': 'application/json' },
  }));
  const { orchestrator, workspaceManager } = createHarness();
  const navigations = [];
  orchestrator.postNavigate = (to) => navigations.push(to);
  let cookieCleared = 0;
  orchestrator.clearWebClientAuthCookie = async () => { cookieCleared += 1; };
  let resets = 0;
  orchestrator.setRemoteConnectionResetter(async () => { resets += 1; });
  orchestrator.localRuntimeUrl = 'http://127.0.0.1:7061';
  orchestrator.state = {
    ...orchestrator.state,
    runtimeUrl: orchestrator.localRuntimeUrl,
    runtimeStatus: 'ready',
    activeWorkspaceId: 'ws_aaaaaaaaaaaa',
    user: { id: 'ada' },
    cloudAccount: { id: 'supabase-uuid' },
  };
  workspaceManager.setAuthenticatedUserId('ada');

  await orchestrator.handleMessage({ type: 'logout' });

  assert.equal(orchestrator.state.cloudAccount, null);
  assert.equal(cookieCleared, 1);
  assert.equal(orchestrator.state.user.id, 'ada');
  assert.equal(orchestrator.state.activeWorkspaceId, 'ws_aaaaaaaaaaaa');
  assert.equal(workspaceManager.getAuthenticatedUserId(), 'ada');
  assert.equal(resets, 0);
  assert.equal(orchestrator.isSshAvailable(), true, 'SSH stays available without Cairnly Cloud');
  assert.deepEqual(navigations, []);
});

test('composer auth verification disconnects Cairnly Cloud only after forced whoami confirms session loss', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push(url);
    return new Response(JSON.stringify({ code: 'unauthorized', message: 'Not authenticated' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const { orchestrator } = createHarness();
    orchestrator.localRuntimeUrl = 'http://127.0.0.1:7051';
    orchestrator.state = {
      ...orchestrator.state,
      runtimeUrl: orchestrator.localRuntimeUrl,
      runtimeStatus: 'ready',
      user: { id: 'ada' },
      cloudAccount: { id: 'user-1', username: 'test-user' },
    };
    let forceLogoutCalls = 0;
    orchestrator.forceLogoutFromUser = async () => {
      forceLogoutCalls += 1;
    };

    await orchestrator.handleMessage({ type: 'verifyAuth' });

    assert.deepEqual(requests, ['http://127.0.0.1:7051/api/auth/whoami?force=true']);
    assert.equal(forceLogoutCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('composer auth verification keeps the session when whoami succeeds', async () => {
  const originalFetch = globalThis.fetch;
  const sessionExpiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
  globalThis.fetch = async () => new Response(JSON.stringify({
    id: 'user-1',
    username: 'test-user',
    session_expires_at: sessionExpiresAt,
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

  try {
    const { orchestrator } = createHarness();
    orchestrator.localRuntimeUrl = 'http://127.0.0.1:7052';
    orchestrator.state = {
      ...orchestrator.state,
      runtimeUrl: orchestrator.localRuntimeUrl,
      runtimeStatus: 'ready',
      user: { id: 'ada' },
      cloudAccount: { id: 'user-1', username: 'test-user' },
    };
    let forceLogoutCalls = 0;
    orchestrator.forceLogoutFromUser = async () => {
      forceLogoutCalls += 1;
    };

    await orchestrator.handleMessage({ type: 'verifyAuth' });

    assert.equal(forceLogoutCalls, 0);
    assert.equal(orchestrator.state.cloudAccount.id, 'user-1');
    assert.equal(orchestrator.state.cloudAccount.session_expires_at, sessionExpiresAt);
    assert.equal(orchestrator.state.user.id, 'ada');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

async function verifyWithWhoami(previousExpiresAt, nextExpiresAt, listener) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    id: 'user-1',
    username: 'test-user',
    session_expires_at: nextExpiresAt,
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  try {
    const { orchestrator } = createHarness();
    const logs = [];
    orchestrator.log = (level, message) => logs.push({ level, message });
    orchestrator.localRuntimeUrl = 'http://127.0.0.1:7055';
    orchestrator.state = {
      ...orchestrator.state,
      runtimeUrl: orchestrator.localRuntimeUrl,
      runtimeStatus: 'ready',
      user: { id: 'ada' },
      cloudAccount: { id: 'user-1', username: 'test-user', session_expires_at: previousExpiresAt },
    };
    orchestrator.forceLogoutFromUser = async () => assert.fail('a valid session must not be signed out');
    orchestrator.setSessionTokenRefreshedListener(listener);

    await orchestrator.handleMessage({ type: 'verifyAuth' });
    await new Promise((resolve) => setImmediate(resolve));
    const user = orchestrator.state.cloudAccount;
    await orchestrator.patchState({ cloudAccount: null });
    return { user, logs };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('a rotated access token is handed to the refreshed-token listener', async () => {
  const before = Math.floor(Date.now() / 1000) + 60;
  const after = before + 3600;
  let calls = 0;

  await verifyWithWhoami(before, after, async () => {
    calls += 1;
  });

  assert.equal(calls, 1);
});

test('an unchanged session expiry does not notify the refreshed-token listener', async () => {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  let calls = 0;

  await verifyWithWhoami(expiresAt, expiresAt, async () => {
    calls += 1;
  });

  assert.equal(calls, 0);
});

test('a failing refreshed-token listener is logged and keeps the session', async () => {
  const before = Math.floor(Date.now() / 1000) + 60;

  const { user, logs } = await verifyWithWhoami(before, before + 3600, async () => {
    throw new Error('ssh host unreachable');
  });

  assert.equal(user.id, 'user-1');
  assert.equal(user.session_expires_at, before + 3600);
  assert.ok(logs.some((entry) => entry.level === 'warn'
    && /refreshed session token: ssh host unreachable/.test(entry.message)));
});

test('system resume forces authentication verification', async () => {
  const { orchestrator } = createHarness();
  let verificationCalls = 0;
  orchestrator.verifyAuthenticatedSession = async () => {
    verificationCalls += 1;
  };

  await orchestrator.handleSystemResume();

  assert.equal(verificationCalls, 1);
});

test('window focus after a long idle forces authentication verification', async () => {
  const { orchestrator } = createHarness();
  const win = createFakeWindow();
  let verificationCalls = 0;
  orchestrator.verifyAuthenticatedSession = async () => {
    verificationCalls += 1;
  };
  orchestrator.setWindow(win);

  win.emit('blur');
  orchestrator.lastWindowBlurredAt = Date.now() - 10 * 60_000;
  win.emit('focus');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(verificationCalls, 1);
});

test('near-expiry session metadata schedules authentication verification', async () => {
  const { orchestrator } = createHarness();
  let verificationCalls = 0;
  orchestrator.verifyAuthenticatedSession = async () => {
    verificationCalls += 1;
  };

  await orchestrator.patchState({
    cloudAccount: {
      id: 'user-1',
      session_expires_at: new Date(Date.now() + 1_000).toISOString(),
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(verificationCalls, 1);
  await orchestrator.patchState({ cloudAccount: null });
});

test('expired cached deadline does not spin proactive verification while auth is offline', async () => {
  const originalFetch = globalThis.fetch;
  const sessionExpiresAt = new Date(Date.now() - 1_000).toISOString();
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({
      id: 'user-1',
      session_expires_at: sessionExpiresAt,
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const { orchestrator } = createHarness();
    orchestrator.localRuntimeUrl = 'http://127.0.0.1:7054';
    await orchestrator.patchState({
      cloudAccount: { id: 'user-1', session_expires_at: sessionExpiresAt },
    });

    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(fetchCalls, 1);
    await orchestrator.patchState({ cloudAccount: null });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('composer auth verification keeps the session on transient runtime failures', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('Service unavailable', { status: 503 });

  try {
    const { orchestrator } = createHarness();
    orchestrator.localRuntimeUrl = 'http://127.0.0.1:7053';
    orchestrator.state = {
      ...orchestrator.state,
      runtimeUrl: orchestrator.localRuntimeUrl,
      runtimeStatus: 'ready',
      user: { id: 'ada' },
      cloudAccount: { id: 'user-1', username: 'test-user' },
    };
    let forceLogoutCalls = 0;
    orchestrator.forceLogoutFromUser = async () => {
      forceLogoutCalls += 1;
    };

    await orchestrator.handleMessage({ type: 'verifyAuth' });

    assert.equal(forceLogoutCalls, 0);
    assert.equal(orchestrator.state.cloudAccount.id, 'user-1');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('stale remote host state cannot replace a newer endpoint generation', async () => {
  const { orchestrator } = createHarness();

  await orchestrator.handleRemoteHostStateChanged({
    hostId: 'host-one',
    status: 'connected',
    runtimeUrl: 'http://127.0.0.1:7402',
    runtimeTransportToken: 'new-token',
    generation: 2,
    workspaceIds: ['ws_remote'],
    error: null,
  });
  await orchestrator.handleRemoteHostStateChanged({
    hostId: 'host-one',
    status: 'connected',
    runtimeUrl: 'http://127.0.0.1:7401',
    runtimeTransportToken: 'stale-token',
    generation: 1,
    workspaceIds: ['ws_remote'],
    error: null,
  });

  assert.equal(orchestrator.workspaceRuntimeUrls.get('ws_remote'), 'http://127.0.0.1:7402');
  assert.equal(orchestrator.workspaceRuntimeTransportTokens.get('ws_remote'), 'new-token');
  assert.equal(orchestrator.workspaceRuntimeGenerations.get('ws_remote'), 2);
});

test('remote transport recovery retains the stable workspace endpoint', async () => {
  const { orchestrator } = createHarness();
  const state = {
    hostId: 'host-one',
    runtimeUrl: 'http://127.0.0.1:7402',
    runtimeTransportToken: 'relay-token',
    generation: 2,
    workspaceIds: ['ws_remote'],
    error: null,
  };

  await orchestrator.handleRemoteHostStateChanged({ ...state, status: 'connected' });
  await orchestrator.handleRemoteHostStateChanged({ ...state, status: 'connecting' });

  assert.equal(orchestrator.workspaceRuntimeUrls.get('ws_remote'), state.runtimeUrl);
  assert.equal(orchestrator.workspaceRuntimeTransportTokens.get('ws_remote'), 'relay-token');
  assert.equal(orchestrator.state.disconnectedRemoteWorkspaceIds.includes('ws_remote'), false);

  await orchestrator.handleRemoteHostStateChanged({
    ...state,
    status: 'unreachable',
    error: 'host is still unavailable',
  });

  assert.equal(orchestrator.workspaceRuntimeUrls.get('ws_remote'), state.runtimeUrl);
  assert.equal(orchestrator.workspaceRuntimeTransportTokens.get('ws_remote'), 'relay-token');
  assert.equal(orchestrator.state.disconnectedRemoteWorkspaceIds.includes('ws_remote'), true);
});

test('project focus only uses a connected Space and never revives a disconnected endpoint', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  const workspace = {
    id: 'ws_remote',
    kind: 'ssh',
    label: 'Remote',
    workspaceRoot: '/workspace/remote',
    remoteRoot: '/workspace/remote',
    host: 'remote.test',
    port: 22,
    user: 'dev',
  };
  workspaceManager.remoteWorkspaces.set(workspace.id, workspace);
  orchestrator.store.set('workspaces', [workspace]);
  orchestrator.localRuntimeUrl = 'http://local.test';
  orchestrator.state = { ...orchestrator.state, user: { id: 'user-1', username: 'test-user' } };
  orchestrator.isSshAvailable = () => true;
  const cold = await orchestrator.activateWorkspace(workspace.id);
  assert.equal(cold.connected, false, 'Opening a cold project waits for Space connection instead of starting SSH');
  assert.equal(orchestrator.state.activeWorkspaceId, null);
  assert.equal(orchestrator.store.get('lastActiveWorkspaceId'), null);
  const endpoint = {
    hostId: 'host-one',
    runtimeUrl: 'http://127.0.0.1:7402',
    runtimeTransportToken: 'space-token',
    generation: 2,
    workspaceIds: [workspace.id],
    error: null,
  };
  await orchestrator.handleRemoteHostStateChanged({ ...endpoint, status: 'connected' });
  const lookup = await orchestrator.getWorkspaceSession(workspace.id);
  assert.equal(lookup.connected, true);
  assert.equal(orchestrator.state.activeWorkspaceId, null, 'Session lookup does not take project focus');
  const connected = await orchestrator.activateWorkspace(workspace.id);
  assert.equal(connected.runtimeUrl, 'http://127.0.0.1:7402');
  assert.equal(connected.runtimeTransportToken, 'space-token');
  assert.equal(connected.generation, 2);
  assert.equal(orchestrator.state.activeWorkspaceId, workspace.id);
  assert.equal(orchestrator.state.runtimeUrl, 'http://local.test', 'Project focus never replaces the app Runtime');

  await orchestrator.activateWorkspace(null);
  await orchestrator.handleRemoteHostStateChanged({ ...endpoint, status: 'unreachable', error: 'connection lost' });
  const retained = await orchestrator.getWorkspaceSession(workspace.id);
  assert.equal(retained.runtimeUrl, 'http://127.0.0.1:7402', 'The relay endpoint remains available for transport recovery');
  assert.equal(retained.connected, false, 'A retained recovery endpoint is not a live connection');
  assert.equal((await orchestrator.activateWorkspace(workspace.id)).connected, false);
  assert.equal(orchestrator.state.activeWorkspaceId, null, 'Focusing an unavailable project cannot clear its disconnected state');
  assert.deepEqual(orchestrator.state.disconnectedRemoteWorkspaceIds, [workspace.id]);

  await orchestrator.handleRemoteHostStateChanged({ ...endpoint, status: 'idle', runtimeUrl: null, runtimeTransportToken: null, generation: 3 });
  const disconnected = await orchestrator.activateWorkspace(workspace.id);
  assert.equal(disconnected.connected, false);
  assert.equal(disconnected.runtimeUrl, null);
  await orchestrator.handleRemoteHostStateChanged({ ...endpoint, status: 'connected' });
  assert.equal((await orchestrator.activateWorkspace(workspace.id)).connected, false, 'A stale host event cannot authorize project focus');
  assert.equal(orchestrator.workspaceRuntimeGenerations.get(workspace.id), 3);

  await orchestrator.handleRemoteHostStateChanged({ ...endpoint, status: 'connected', generation: 4 });
  assert.equal((await orchestrator.activateWorkspace(workspace.id)).connected, true, 'A verified recovery makes the project focusable again');
  await assert.rejects(orchestrator.activateWorkspace('removed-project'), /not available/);
  await orchestrator.patchState({ user: null });
  const signedOut = await orchestrator.activateWorkspace(workspace.id);
  assert.equal(signedOut.connected, false);
  assert.equal(signedOut.runtimeTransportToken, null);
});

test('project focus registers only its own folder and a failed registration cannot disconnect its Space', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  const workspace = { id: 'ws_project', kind: 'ssh', label: 'Project', workspaceRoot: '/project', remoteRoot: '/project', host: 'remote.test', port: 22, user: 'dev' };
  workspaceManager.remoteWorkspaces.set(workspace.id, workspace);
  orchestrator.store.set('workspaces', [workspace]);
  orchestrator.localRuntimeUrl = 'http://local.test';
  orchestrator.state = { ...orchestrator.state, user: { id: 'user-1' } };
  orchestrator.isSshAvailable = () => true;
  const endpoint = { hostId: 'host-one', status: 'connected', runtimeUrl: 'http://remote.test', runtimeTransportToken: 'token', generation: 2, workspaceIds: [workspace.id], error: null };
  await orchestrator.handleRemoteHostStateChanged(endpoint);
  const attempted = [];
  orchestrator.setRemoteWorkspaceActivator(async id => {
    attempted.push(id);
    throw new Error('Folder is missing');
  });
  await assert.rejects(orchestrator.activateWorkspace(workspace.id), /Folder is missing/);
  assert.deepEqual(attempted, ['ws_project']);
  assert.equal(orchestrator.state.activeWorkspaceId, null);
  assert.equal((await orchestrator.getWorkspaceSession(workspace.id)).connected, true, 'The machine endpoint remains healthy');
  assert.equal(attempted.length, 1, 'A read-only session lookup does not register folders');
});

test('a late remote folder registration cannot focus after a newer Space selection', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  const workspace = { id: 'ws_project', kind: 'ssh', label: 'Project', workspaceRoot: '/project', remoteRoot: '/project', host: 'remote.test', port: 22, user: 'dev' };
  const endpoint = { hostId: 'host-one', status: 'connected', runtimeUrl: 'http://remote.test', runtimeTransportToken: 'token', generation: 2, workspaceIds: [workspace.id], error: null };
  workspaceManager.remoteWorkspaces.set(workspace.id, workspace);
  orchestrator.store.set('workspaces', [workspace]);
  orchestrator.localRuntimeUrl = 'http://local.test';
  orchestrator.state = { ...orchestrator.state, user: { id: 'user-1' } };
  orchestrator.isSshAvailable = () => true;
  await orchestrator.handleRemoteHostStateChanged(endpoint);
  const registration = deferred();
  orchestrator.setRemoteWorkspaceActivator(() => registration.promise);
  const activation = orchestrator.activateWorkspace(workspace.id);
  await orchestrator.activateWorkspace(null);
  registration.resolve({ config: workspace, ...endpoint });
  const session = await activation;
  assert.equal(session.connected, true, 'The project may register without taking focus');
  assert.equal(orchestrator.state.activeWorkspaceId, null);
  assert.equal(orchestrator.store.get('lastActiveWorkspaceId'), null);
});

test('remote folder registration cannot authorize a replaced machine endpoint or account', async (t) => {
  for (const replacement of ['endpoint', 'account']) {
    await t.test(replacement, async () => {
      const { orchestrator, workspaceManager } = createHarness();
      const workspace = { id: 'ws_project', kind: 'ssh', label: 'Project', workspaceRoot: '/project', remoteRoot: '/project', host: 'remote.test', port: 22, user: 'dev' };
      const endpoint = { hostId: 'host-one', status: 'connected', runtimeUrl: 'http://remote.test', runtimeTransportToken: 'token', generation: 2, workspaceIds: [workspace.id], error: null };
      workspaceManager.remoteWorkspaces.set(workspace.id, workspace);
      orchestrator.store.set('workspaces', [workspace]);
      orchestrator.localRuntimeUrl = 'http://local.test';
      orchestrator.state = { ...orchestrator.state, user: { id: 'user-1' } };
      orchestrator.isSshAvailable = () => true;
      await orchestrator.handleRemoteHostStateChanged(endpoint);
      const registration = deferred();
      orchestrator.setRemoteWorkspaceActivator(() => registration.promise);
      const activation = orchestrator.activateWorkspace(workspace.id);
      if (replacement === 'endpoint') await orchestrator.handleRemoteHostStateChanged({ ...endpoint, generation: 3 });
      else orchestrator.authenticatedSessionGeneration += 1;
      registration.resolve({ config: workspace, ...endpoint });
      const session = await activation;
      assert.equal(session.connected, false);
      assert.equal(session.runtimeUrl, null);
      assert.equal(session.runtimeTransportToken, null);
      assert.equal(orchestrator.state.activeWorkspaceId, null);
    });
  }
});

test('late local project registration cannot overwrite a newer Space selection', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  const registration = deferred();
  orchestrator.localRuntimeUrl = 'http://local.test';
  await orchestrator.patchState({ user: { id: 'alice' } });
  workspaceManager.getLocalWorkspaceById = () => ({ id: 'local-project', workspaceRoot: '/local/project' });
  workspaceManager.activateLocalWorkspace = () => registration.promise;
  const activation = orchestrator.activateWorkspace('local-project');
  await orchestrator.activateWorkspace(null);
  registration.resolve({
    workspaceId: 'local-project', workspacePath: '/local/project', label: 'Local', kind: 'local',
  });
  await activation;
  assert.equal(orchestrator.state.activeWorkspaceId, null);
  assert.equal(orchestrator.store.get('lastActiveWorkspaceId'), null);
});

test('graduated features are always on: a stored SSH opt-out no longer resets or hides remote connections', async () => {
  // The harness store still holds { ssh_workspaces: false } from before
  // Spaces graduated; it is ignored.
  const { orchestrator } = createHarness();
  let resets = 0;
  orchestrator.setRemoteConnectionResetter(async () => {
    resets += 1;
  });
  assert.deepEqual(orchestrator.getExperimentalFeatures(), { acp_harnesses: false, manager_thread: false });
  await orchestrator.setExperimentalFeature('acp_harnesses', true);
  assert.deepEqual(orchestrator.getExperimentalFeatures(), { acp_harnesses: true, manager_thread: false });
  assert.equal(resets, 0);
});

test('stale local startup success after restart does not patch runtime state', async () => {
  const { orchestrator, workspaceManager, supervisorStarts, issueStore } = createHarness();
  const startupEntered = deferred();
  const startupResult = deferred();

  workspaceManager.ensureRuntimeImpl = async (_preferences, onSetupEvent) => {
    startupEntered.resolve();
    onSetupEvent?.({ stage: 'runtime', phase: 'starting', message: 'Starting runtime' });
    return await startupResult.promise;
  };
  workspaceManager.restartImpl = async () => 'http://127.0.0.1:7102';

  const startup = orchestrator.ensureAppRuntime();
  await startupEntered.promise;

  const restartUrl = await orchestrator.recoverRuntime('manual restart');
  assert.equal(restartUrl, 'http://127.0.0.1:7102');
  assert.equal(orchestrator.localRuntimeUrl, 'http://127.0.0.1:7102');

  startupResult.resolve({ runtimeUrl: 'http://127.0.0.1:7101' });
  const staleResult = await startup;

  assert.deepEqual(staleResult, { authenticated: false, runtimeUrl: 'http://127.0.0.1:7102' });
  assert.equal(orchestrator.localRuntimeUrl, 'http://127.0.0.1:7102');
  assert.notEqual(orchestrator.state.runtimeUrl, 'http://127.0.0.1:7101');
  assert.deepEqual(supervisorStarts, ['http://127.0.0.1:7102']);
  assert.equal(issueStore.issues.length, 0);
});

test('automatic local recovery delegates ensure to the CLI without requesting restart', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  const priorEnsure = fakeRuntimeCli.ensureReady;
  let ensures = 0;
  fakeRuntimeCli.ensureReady = async () => { ensures += 1; return 'http://127.0.0.1:7300'; };
  workspaceManager.restartImpl = async () => { throw new Error('Automatic recovery must not restart'); };
  try {
    assert.equal(await orchestrator.recoverRuntime('daemon unavailable', false), 'http://127.0.0.1:7300');
    assert.equal(ensures, 1);
    assert.equal(orchestrator.localRuntimeUrl, 'http://127.0.0.1:7300');
  } finally { fakeRuntimeCli.ensureReady = priorEnsure; }
});

test('local runtime recovery hides local endpoints until ready without disconnecting SSH', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  const localUrl = 'http://127.0.0.1:7301';
  const remoteUrl = 'http://127.0.0.1:7401';
  const local = { id: 'ws_local', kind: 'local', label: 'Local', workspaceRoot: '/workspace/local' };
  const remote = { id: 'ws_remote', kind: 'ssh', label: 'Remote', workspaceRoot: '/workspace/remote' };
  const user = { id: 'user-1', username: 'test-user' };
  const restart = deferred();
  orchestrator.store.set('workspaces', [local, remote]);
  workspaceManager.getLocalWorkspaceById = (id) => id === local.id ? local : null;
  workspaceManager.remoteWorkspaces.set(remote.id, remote);
  workspaceManager.restartImpl = () => restart.promise;
  orchestrator.localRuntimeUrl = localUrl;
  orchestrator.workspaceRuntimeUrls.set(remote.id, remoteUrl);
  orchestrator.workspaceRuntimeTransportTokens.set(remote.id, 'remote-token');
  orchestrator.state = {
    ...orchestrator.state,
    runtimeStatus: 'ready', runtimeUrl: localUrl, user,
    workspaceRuntimeUrls: { [local.id]: localUrl, [remote.id]: remoteUrl },
  };
  orchestrator.refreshRuntimeMetadata = async (url) => {
    await orchestrator.patchState({ runtimeStatus: 'ready', runtimeUrl: url, user });
    return user;
  };

  const recovery = orchestrator.recoverRuntime('Restarting local runtime');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(orchestrator.state.runtimeStatus, 'starting');
  assert.equal(orchestrator.state.runtimeUrl, null);
  assert.equal(orchestrator.state.workspaceRuntimeUrls[local.id], null);
  assert.equal(orchestrator.state.workspaceRuntimeUrls[remote.id], remoteUrl);
  assert.equal((await orchestrator.getWorkspaceSession(local.id)).connected, false);
  assert.equal((await orchestrator.getWorkspaceSession(remote.id)).connected, true);

  restart.resolve(localUrl);
  await recovery;
  assert.equal(orchestrator.state.workspaceRuntimeUrls[local.id], localUrl);
  assert.equal((await orchestrator.getWorkspaceSession(local.id)).connected, true);
  assert.equal((await orchestrator.getWorkspaceSession(remote.id)).connected, true);
});

test('a same-address local restart revokes the Space capability and publishes a new cache generation', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  const runtimeUrl = 'http://127.0.0.1:7301';
  const user = { id: 'user-1' };
  const restart = deferred();
  workspaceManager.restartImpl = () => restart.promise;
  orchestrator.localRuntimeUrl = runtimeUrl;
  await orchestrator.patchState({ runtimeStatus: 'ready', runtimeUrl, user });
  const manager = new SpaceManager(orchestrator.store, { listHosts: () => [] }, orchestrator);
  const local = () => manager.getSnapshot().spaces.find(space => space.kind === 'local');
  const before = local();
  const publications = [];
  const win = createFakeWindow();
  win.webContents.send = (_channel, message) => publications.push(message);
  orchestrator.win = win;
  manager.on('changed', snapshot => publications.push({ type: 'spacesChanged', snapshot }));
  orchestrator.refreshRuntimeMetadata = async url => {
    await orchestrator.patchState({ runtimeStatus: 'ready', runtimeUrl: url, user });
    return user;
  };

  const recovery = orchestrator.recoverRuntime('Same-address restart');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(local().connected, false, 'A retained recovery URL is not a live Space capability');
  assert.equal(local().runtimeUrl, null);
  assert.equal(local().status, 'connecting');
  assert.ok(local().generation > before.generation, 'Old query success cannot authorize the next daemon');
  const generation = local().generation;
  assert.equal(publications[0].type, 'runtimeConnection');
  assert.equal(publications[0].runtimeUrl, null);
  assert.equal(publications[1].type, 'spacesChanged');
  assert.equal(publications[1].snapshot.spaces[0].connected, false);
  assert.equal(publications[2].type, 'statePatch');

  restart.resolve(runtimeUrl);
  await recovery;
  assert.equal(local().connected, true);
  assert.equal(local().runtimeUrl, runtimeUrl);
  assert.equal(local().generation, generation);
  const ready = publications.findIndex(message => message.type === 'spacesChanged' && message.snapshot.spaces[0].connected);
  assert.ok(ready > 0);
  assert.equal(publications[ready - 1].type, 'runtimeConnection', 'Install credentials before exposing the new generation');
  assert.equal(publications[ready - 1].runtimeUrl, runtimeUrl);
  assert.equal(publications[ready + 1].type, 'statePatch');
  const count = publications.filter(message => message.type === 'spacesChanged').length;
  await orchestrator.patchState({ notice: 'Unrelated UI update' });
  assert.equal(publications.filter(message => message.type === 'spacesChanged').length, count, 'Ordinary state patches do not reset Space queries');
  assert.equal(local().generation, generation);
  assert.ok(orchestrator.store.get('spaces').every(space => !('generation' in space) && !('runtimeUrl' in space)), 'Live capabilities stay out of durable Space records');
});

test('a ready status without a published local URL cannot reconnect local workspaces', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  const localUrl = 'http://127.0.0.1:7301';
  const local = { id: 'ws_local', kind: 'local', label: 'Local', workspaceRoot: '/workspace/local' };
  orchestrator.store.set('workspaces', [local]);
  workspaceManager.getLocalWorkspaceById = (id) => id === local.id ? local : null;
  orchestrator.localRuntimeUrl = localUrl;
  orchestrator.state = {
    ...orchestrator.state,
    runtimeStatus: 'ready', runtimeUrl: localUrl,
    user: { id: 'user-1', username: 'test-user' },
    workspaceRuntimeUrls: { [local.id]: localUrl },
  };

  await orchestrator.patchState({ runtimeStatus: 'ready', runtimeUrl: null });
  assert.equal(orchestrator.state.workspaceRuntimeUrls[local.id], null);
  assert.equal((await orchestrator.getWorkspaceSession(local.id)).connected, false);
});

test('starting a local runtime restart revokes its renderer connection before publishing state', async () => {
  const { orchestrator } = createHarness();
  const localUrl = 'http://127.0.0.1:7301';
  const messages = [];
  const win = createFakeWindow();
  win.webContents.send = (_channel, message) => messages.push(message);
  orchestrator.win = win;
  orchestrator.localRuntimeUrl = localUrl;
  orchestrator.state = {
    ...orchestrator.state,
    runtimeStatus: 'ready', runtimeUrl: localUrl,
    user: { id: 'user-1', username: 'test-user' },
  };

  await orchestrator.patchState({ runtimeStatus: 'starting' });

  assert.equal(messages[0].type, 'runtimeConnection');
  assert.equal(messages[0].runtimeUrl, null);
  assert.equal(messages[1].type, 'statePatch');
  assert.equal(messages[1].patch.runtimeUrl, null);
});

test('quit waits for one CLI stop and makes no direct shutdown request', async () => {
  const { orchestrator } = createHarness();
  const priorStop = fakeRuntimeCli.stop;
  const priorFetch = globalThis.fetch;
  const entered = deferred();
  const release = deferred();
  let calls = 0;
  let completed = false;
  fakeRuntimeCli.stop = async () => { calls += 1; entered.resolve(); await release.promise; };
  globalThis.fetch = async () => { throw new Error('Shutdown must go through the CLI'); };
  orchestrator.localRuntimeUrl = 'http://127.0.0.1:7300';
  try {
    const quit = orchestrator.prepareForQuit().then(() => { completed = true; });
    await entered.promise;
    assert.equal(completed, false);
    release.resolve();
    await quit;
    assert.equal(calls, 1);
  } finally {
    release.resolve();
    fakeRuntimeCli.stop = priorStop;
    globalThis.fetch = priorFetch;
  }
});

test('quit during asset preparation prevents a delayed startup command', async () => {
  const { orchestrator, workspaceManager, supervisorStarts } = createHarness();
  const entered = deferred();
  const release = deferred();
  let quitSettled = false;
  workspaceManager.warmRuntimeAssetsImpl = async () => { entered.resolve(); await release.promise; };
  workspaceManager.ensureRuntimeImpl = async () => { throw new Error('Startup must be cancelled after quit'); };
  const startup = orchestrator.ensureAppRuntime();
  await entered.promise;
  const quit = orchestrator.prepareForQuit().then(() => { quitSettled = true; });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(quitSettled, true, 'quit need not wait for preparation that can no longer spawn');
    assert.equal(runtimeCliStopCalls, 1);
  } finally {
    release.resolve();
    await Promise.all([startup, quit]);
  }
  assert.deepEqual(supervisorStarts, []);
  assert.equal(orchestrator.localRuntimeUrl, null);
});

test('update quit has a deadline when CLI stop is queued behind a stuck launch', async (t) => {
  const { orchestrator } = createHarness();
  const priorStop = fakeRuntimeCli.stop;
  const release = deferred();
  const warnings = [];
  let completed = false;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  fakeRuntimeCli.stop = () => release.promise;
  orchestrator.log = (level, message) => warnings.push({ level, message });
  const quit = orchestrator.prepareForQuit().then(() => { completed = true; });
  try {
    t.mock.timers.tick(30_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, true, 'an update must not wait for the full launch deadline');
    assert.ok(warnings.some(item => item.level === 'warn' && /timed out/i.test(item.message)));
  } finally {
    release.resolve();
    await quit;
    fakeRuntimeCli.stop = priorStop;
    t.mock.timers.reset();
  }
});

test('stale local startup failure after restart does not surface runtime error', async () => {
  const { orchestrator, workspaceManager, supervisorStarts, issueStore } = createHarness();
  const startupEntered = deferred();
  const startupResult = deferred();

  workspaceManager.ensureRuntimeImpl = async (_preferences, onSetupEvent) => {
    startupEntered.resolve();
    onSetupEvent?.({ stage: 'runtime', phase: 'starting', message: 'Starting runtime' });
    return await startupResult.promise;
  };
  workspaceManager.restartImpl = async () => 'http://127.0.0.1:7202';

  const startup = orchestrator.ensureAppRuntime();
  await startupEntered.promise;

  const restartUrl = await orchestrator.recoverRuntime('manual restart');
  assert.equal(restartUrl, 'http://127.0.0.1:7202');

  startupResult.reject(new Error('old startup failed'));
  const staleResult = await startup;

  assert.deepEqual(staleResult, { authenticated: false, runtimeUrl: 'http://127.0.0.1:7202' });
  assert.equal(orchestrator.localRuntimeUrl, 'http://127.0.0.1:7202');
  assert.equal(orchestrator.state.runtimeError, null);
  assert.notEqual(orchestrator.state.runtimeStatus, 'error');
  assert.deepEqual(supervisorStarts, ['http://127.0.0.1:7202']);
  assert.equal(issueStore.issues.length, 0);
});

test('onboarding fresh runtime setup coalesces concurrent attempts', async () => {
  const { orchestrator, workspaceManager, supervisorStarts, issueStore } = createHarness();
  const freshInstallEntered = deferred();
  const freshInstallResult = deferred();
  let freshInstallCalls = 0;

  workspaceManager.ensureRuntimeImpl = async (_preferences, onSetupEvent) => {
    freshInstallCalls += 1;
    freshInstallEntered.resolve();
    onSetupEvent?.({ stage: 'runtime', phase: 'bootstrapping', message: 'Bootstrapping runtime' });
    return await freshInstallResult.promise;
  };

  const first = orchestrator.ensureFreshOnboardingRuntime();
  await freshInstallEntered.promise;
  const second = orchestrator.ensureFreshOnboardingRuntime();

  assert.equal(freshInstallCalls, 1);

  freshInstallResult.resolve({ runtimeUrl: 'http://127.0.0.1:7301' });

  assert.deepEqual(await first, { authenticated: true, runtimeUrl: 'http://127.0.0.1:7301' });
  assert.deepEqual(await second, { authenticated: true, runtimeUrl: 'http://127.0.0.1:7301' });
  assert.equal(freshInstallCalls, 1);
  assert.deepEqual(supervisorStarts, ['http://127.0.0.1:7301']);
  assert.equal(issueStore.issues.length, 0);
});

// ── Metadata self-heal when the gateway returns ─────────────────────────────
//
// On 2026-09-07 two users on a CorpLink full-tunnel VPN lost the runtime
// daemon's outbound HTTPS for hours. The desktop app fetches LLM/agent/MCP
// metadata at startup and retries five times over ~62 s; once that budget is
// spent nothing ever restarts it, and the counter resets only on a successful
// fetch or a new app instance. So an app that was open through the outage
// stayed in the "no LLMs, cannot chat" state indefinitely even after the
// network healed — the runtime's own monitor noticed the recovery within
// seconds and the app had no hook on it. Restarting Cairnly was the only way back,
// and that is exactly what both users had to do.

function recoveryHarness({ llms = [], runtimeUrl = 'http://127.0.0.1:7400' } = {}) {
  const harness = createHarness();
  const { orchestrator } = harness;
  const refreshes = [];
  let resolveRefresh = null;

  orchestrator.state = { ...orchestrator.state, runtimeUrl, llms };
  orchestrator.desktopState = { ...orchestrator.desktopState, gatewayReachable: false };
  orchestrator.refreshRuntimeMetadata = async (url, reason) => {
    refreshes.push({ url, reason });
    if (resolveRefresh) await resolveRefresh.promise;
    return null;
  };

  const gatewayUp = () => orchestrator.applyRuntimeSupervisorState({
    status: 'monitoring',
    restartAttempt: 0,
    nextRetryAt: null,
    gatewayReachable: true,
    connectivity: null,
  });
  const gatewayDown = () => orchestrator.applyRuntimeSupervisorState({
    status: 'monitoring',
    restartAttempt: 0,
    nextRetryAt: null,
    gatewayReachable: false,
    connectivity: null,
  });

  return {
    ...harness,
    refreshes,
    gatewayUp,
    gatewayDown,
    holdRefresh: () => {
      resolveRefresh = deferred();
      return resolveRefresh;
    },
  };
}

test('metadata is refetched when the gateway becomes reachable again', async () => {
  const { refreshes, gatewayUp } = recoveryHarness();

  gatewayUp();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(refreshes.length, 1);
  assert.equal(refreshes[0].reason, 'gateway recovery');
  assert.equal(refreshes[0].url, 'http://127.0.0.1:7400');
});

test('a spent retry budget is cleared by the recovery, not left exhausted', async () => {
  // The budget is the actual defect: five attempts and then a permanent stop.
  const { orchestrator, refreshes, gatewayUp } = recoveryHarness();
  orchestrator.metadataRetryAttempts = 5;

  gatewayUp();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(orchestrator.metadataRetryAttempts, 0);
  assert.equal(refreshes.length, 1);
});

test('an app that already has its metadata does not refetch on recovery', async () => {
  // Nothing to recover, and the gateway flaps under exactly these conditions —
  // refetching on every flip would hammer a link that is barely up.
  const { refreshes, gatewayUp } = recoveryHarness({ llms: [{ id: 'llm-1' }] });

  gatewayUp();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(refreshes.length, 0);
});

test('staying reachable does not refetch; only the transition does', async () => {
  const { refreshes, gatewayUp } = recoveryHarness();

  gatewayUp();
  await new Promise((resolve) => setImmediate(resolve));
  gatewayUp();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(refreshes.length, 1);
});

test('a flapping gateway produces one refresh, not one per flip', async () => {
  // During the incident the gateway went false -> true five times in six
  // minutes, because the probe loop retries every 3 s and one lucky probe
  // flips the state.
  const { refreshes, gatewayUp, gatewayDown, holdRefresh } = recoveryHarness();
  const held = holdRefresh();

  gatewayUp();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 4; i += 1) {
    gatewayDown();
    gatewayUp();
    await new Promise((resolve) => setImmediate(resolve));
  }

  assert.equal(refreshes.length, 1);

  held.resolve();
  await new Promise((resolve) => setImmediate(resolve));
});

test('a recovery refresh that fails hands back to the normal backoff', async () => {
  // With the budget just reset, a gateway that is still flapping gets a fresh
  // five attempts rather than silently staying dead.
  const { orchestrator, gatewayUp } = recoveryHarness();
  const scheduled = [];
  orchestrator.scheduleMetadataRetry = (url, reason) => {
    scheduled.push({ url, reason });
  };
  orchestrator.refreshRuntimeMetadata = async () => {
    throw new Error('Could not reach the gateway');
  };

  gatewayUp();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(scheduled, [
    { url: 'http://127.0.0.1:7400', reason: 'gateway recovery' },
  ]);
});

test('recovery does nothing without a runtime url to fetch from', async () => {
  const { orchestrator, refreshes, gatewayUp } = recoveryHarness();
  orchestrator.state = { ...orchestrator.state, runtimeUrl: null };
  orchestrator.localRuntimeUrl = null;

  gatewayUp();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(refreshes.length, 0);
});

test('a pending retry timer is left to fire on its own schedule', async () => {
  // Two refreshes racing would be a self-inflicted duplicate fetch.
  const { orchestrator, refreshes, gatewayUp } = recoveryHarness();
  orchestrator.metadataRetryTimer = setTimeout(() => {}, 60_000);

  gatewayUp();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(refreshes.length, 0);
  clearTimeout(orchestrator.metadataRetryTimer);
});

test('user retry clears a failed warmup without requesting a fresh installation', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  let attempt = 0;
  workspaceManager.warmRuntimeAssetsImpl = async () => { if (++attempt === 1) throw new Error('warmup timed out'); };
  workspaceManager.ensureRuntimeImpl = async (_preferences, _events, options) => {
    assert.equal(options.force, false);
    return { runtimeUrl: 'http://127.0.0.1:7042' };
  };
  await assert.rejects(orchestrator.ensureAppRuntime(), /warmup timed out/);
  assert.equal((await orchestrator.retryRuntimeStartupFromUser()).runtimeUrl, 'http://127.0.0.1:7042');
  assert.equal(attempt, 2);
});

test('runtime startup activity reaches Desktop and clears when ready', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  workspaceManager.ensureRuntimeImpl = async (_preferences, onSetupEvent) => {
    for (const phase of ['migrating', 'opening_storage', 'recovering_scratchpad', 'recovering_prompts']) {
      onSetupEvent({ stage: 'runtime', phase: 'waiting_for_health', message: 'Starting',
        detail: { startup: { phase, delayed: true } } });
      assert.equal(orchestrator.desktopState.runtimeSetupProgress.startupPhase, phase);
      assert.equal(orchestrator.desktopState.runtimeSetupProgress.delayed, true);
    }
    onSetupEvent({ stage: 'runtime', phase: 'ready', message: 'Runtime ready' });
    return { runtimeUrl: 'http://127.0.0.1:7000' };
  };
  await orchestrator.ensureAppRuntime();
  assert.equal(orchestrator.desktopState.runtimeSetupProgress.phase, 'ready');
  assert.equal(orchestrator.desktopState.runtimeSetupProgress.startupPhase, undefined);
  orchestrator.clearMetadataRetry();
});

test('full quit waits for an in-flight daemon start and stops again afterward', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  const startupEntered = deferred();
  const startupResult = deferred();
  let quitSettled = false;

  workspaceManager.ensureRuntimeImpl = async () => {
    startupEntered.resolve();
    return await startupResult.promise;
  };

  const startup = orchestrator.ensureAppRuntime();
  await startupEntered.promise;
  const quit = orchestrator.prepareForQuit().then(() => {
    quitSettled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(quitSettled, false, 'quit must wait until a detached spawn can no longer appear');
  assert.equal(runtimeCliStopCalls, 1, 'quit should stop an already-running daemon immediately');

  startupResult.resolve({ runtimeUrl: 'http://127.0.0.1:7302' });
  await Promise.all([startup, quit]);

  assert.equal(runtimeCliStopCalls, 2, 'quit should stop again after the in-flight spawn settles');
  assert.equal(orchestrator.localRuntimeUrl, null);
  assert.equal(orchestrator.runtimeShutdownRequested, true);
});

test('manual stop supersedes an in-flight user start and leaves the daemon stopped', async () => {
  const { orchestrator, workspaceManager, supervisorStarts } = createHarness();
  const startupEntered = deferred();
  const startupResult = deferred();
  let stopSettled = false;
  let ensureRuntimeCalls = 0;

  workspaceManager.ensureRuntimeImpl = async () => {
    ensureRuntimeCalls += 1;
    startupEntered.resolve();
    return await startupResult.promise;
  };

  const start = orchestrator.startRuntimeFromUser();
  await startupEntered.promise;
  const stop = orchestrator.stopRuntimeFromUser().then(() => {
    stopSettled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(orchestrator.runtimeManuallyStopped, true);
  assert.equal(stopSettled, false, 'stop must wait until the detached spawn is safe to terminate');

  startupResult.resolve({ runtimeUrl: 'http://127.0.0.1:7303' });
  await Promise.all([start, stop]);

  assert.equal(ensureRuntimeCalls, 1);
  assert.equal(runtimeCliStopCalls, 2);
  assert.deepEqual(supervisorStarts, []);
  assert.equal(orchestrator.localRuntimeUrl, null);
  assert.equal(orchestrator.state.runtimeUrl, null);
  assert.equal(orchestrator.state.runtimeError, null);
});

test('repeated user starts coalesce while startup is in flight', async () => {
  const { orchestrator, workspaceManager, supervisorStarts } = createHarness();
  const startupEntered = deferred();
  const startupResult = deferred();
  let ensureRuntimeCalls = 0;

  workspaceManager.ensureRuntimeImpl = async () => {
    ensureRuntimeCalls += 1;
    startupEntered.resolve();
    return await startupResult.promise;
  };

  const first = orchestrator.startRuntimeFromUser();
  await startupEntered.promise;
  const second = orchestrator.startRuntimeFromUser();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(ensureRuntimeCalls, 1);
  startupResult.resolve({ runtimeUrl: 'http://127.0.0.1:7304' });
  await Promise.all([first, second]);

  assert.equal(ensureRuntimeCalls, 1);
  assert.deepEqual(supervisorStarts, ['http://127.0.0.1:7304']);
});

test('resume checks the real process and restarts a stale ready runtime', async () => {
  const { orchestrator, workspaceManager, supervisorStarts } = createHarness();
  let ensureRuntimeCalls = 0;

  orchestrator.localRuntimeUrl = 'http://127.0.0.1:7305';
  orchestrator.state = {
    ...orchestrator.state,
    runtimeStatus: 'ready',
    runtimeUrl: 'http://127.0.0.1:7305',
    runtimeError: null,
  };
  runtimeCliStatusImpl = async () => ({
    ...defaultRuntimeCliStatus(),
    running: false,
    healthy: false,
    pid: null,
    port: null,
  });
  workspaceManager.ensureRuntimeImpl = async () => {
    ensureRuntimeCalls += 1;
    return { runtimeUrl: 'http://127.0.0.1:7306' };
  };

  await orchestrator.recoverRuntimeAfterResume();

  assert.equal(ensureRuntimeCalls, 1);
  assert.equal(orchestrator.localRuntimeUrl, 'http://127.0.0.1:7306');
  assert.deepEqual(supervisorStarts, ['http://127.0.0.1:7306']);
});

test('resume preserves a healthy ready runtime and respects a manual stop', async () => {
  const { orchestrator, workspaceManager } = createHarness();
  let ensureRuntimeCalls = 0;

  orchestrator.localRuntimeUrl = 'http://127.0.0.1:7307';
  orchestrator.state = {
    ...orchestrator.state,
    runtimeStatus: 'ready',
    runtimeUrl: 'http://127.0.0.1:7307',
    runtimeError: null,
  };
  workspaceManager.ensureRuntimeImpl = async () => {
    ensureRuntimeCalls += 1;
    return { runtimeUrl: 'http://127.0.0.1:7308' };
  };

  await orchestrator.recoverRuntimeAfterResume();
  assert.equal(ensureRuntimeCalls, 0);

  orchestrator.runtimeManuallyStopped = true;
  runtimeCliStatusImpl = async () => ({
    ...defaultRuntimeCliStatus(),
    running: false,
    healthy: false,
  });
  await orchestrator.recoverRuntimeAfterResume();
  assert.equal(ensureRuntimeCalls, 0);
});

test('manual project removal commits the Runtime archive marker before keeping its full recycle record', async t => {
  const { runtimeUrl, requests } = await localHttpRuntime(t, request => ({
    body: request.path.endsWith('/dispose') ? { status: 'disposed' } : { archived: true },
  }));
  const { orchestrator, store, project } = localProjectHarness(runtimeUrl);
  assert.equal(orchestrator.isExperimentalFeatureEnabled('manager_thread'), false);

  assert.deepEqual(await orchestrator.deleteLocalWorkspace(project.id), { status: 'removed' });

  assert.deepEqual(requests, [
    { path: '/api/workspaces/ws_aaaaaaaaaaaa/archive-state', method: 'POST', body: { archived: true, stop_workers: true, force: false } },
  ]);
  assert.deepEqual(store.get('workspaces'), []);
  const { removedAt, ...record } = store.get('removedWorkspaces')[0];
  assert.deepEqual(record, project);
  assert.ok(removedAt);
});

test('a confirmed removal archives before stopping work, so a queued prompt cannot restart in it', async t => {
  const { runtimeUrl, requests } = await localHttpRuntime(t, () => ({ body: { archived: true } }));
  const { orchestrator, store, project } = localProjectHarness(runtimeUrl);

  assert.deepEqual(await orchestrator.deleteLocalWorkspace(project.id, { force: true }), { status: 'removed' });

  // Runtime closes admission, then stops the confirmed work; no separate
  // dispose runs first and lets the stopped turn's queue continue.
  assert.deepEqual(requests, [
    { path: '/api/workspaces/ws_aaaaaaaaaaaa/archive-state', method: 'POST', body: { archived: true, stop_workers: true, force: true } },
  ]);
  assert.deepEqual(store.get('workspaces'), []);
  assert.equal(store.get('removedWorkspaces')[0].id, project.id);
  assert.deepEqual(store.get('removedWorkspaces')[0].appearance, project.appearance);
});

for (const refusal of [
  { status: 409, detail: 'Timed out waiting for this project\'s workers to stop' },
  { status: 403, detail: 'Internal workspaces cannot be managed' },
]) {
  test(`removal keeps the project listed when Runtime refuses it with ${refusal.status}`, async t => {
    const { runtimeUrl } = await localHttpRuntime(t, () => ({ status: refusal.status, body: { detail: refusal.detail } }));
    const { orchestrator, store, project } = localProjectHarness(runtimeUrl);

    await assert.rejects(orchestrator.deleteLocalWorkspace(project.id, { force: true }));

    assert.deepEqual(store.get('workspaces'), [project]);
    assert.deepEqual(store.get('removedWorkspaces'), []);
  });
}

test('an unconfirmed removal of a busy project asks for confirmation and keeps it listed', async t => {
  const { runtimeUrl } = await localHttpRuntime(t, () => ({ status: 409, body: {
    code: 'workspace_active_agents', message: '2 active agent(s) are working', request_id: 'req-busy',
    details: { code: 'workspace_active_agents', message: '2 active agent(s) are working', active_agent_count: 2 },
  } }));
  const { orchestrator, store, project } = localProjectHarness(runtimeUrl);

  assert.deepEqual(await orchestrator.deleteLocalWorkspace(project.id),
    { status: 'requires_confirmation', reason: 'active_agents', activeAgentCount: 2 });
  assert.deepEqual(store.get('workspaces'), [project]);
  assert.deepEqual(store.get('removedWorkspaces'), []);
});

test('a removal finished first by a navigation replay of the same archive still succeeds', async t => {
  let harness;
  const { runtimeUrl } = await localHttpRuntime(t, () => {
    // The 5s navigation poll saw the committed archive before this response.
    deleteLocalWorkspaceRecord(harness.store, harness.project.id, '2026-10-07T10:00:00Z');
    return { body: { archived: true } };
  });
  harness = localProjectHarness(runtimeUrl);

  assert.deepEqual(await harness.orchestrator.deleteLocalWorkspace(harness.project.id, { force: true }), { status: 'removed' });
  assert.deepEqual(harness.store.get('workspaces'), []);
  assert.equal(harness.store.get('removedWorkspaces')[0].id, harness.project.id);
});

for (const unavailable of ['no endpoint', 'offline', 'signed out', 'missing']) {
  test(`sidebar removal stays reversible when Runtime is ${unavailable}`, async t => {
    const { runtimeUrl } = await localHttpRuntime(t, () => {
      if (unavailable === 'offline') throw new TypeError('fetch failed');
      return { status: unavailable === 'signed out' ? 401 : 404, body: { detail: 'Unavailable project' } };
    });
    const { orchestrator, store, project } = localProjectHarness(runtimeUrl);
    if (unavailable === 'no endpoint') orchestrator.localRuntimeUrl = null;
    assert.deepEqual(await orchestrator.deleteLocalWorkspace(project.id), { status: 'removed' });
    assert.deepEqual(store.get('workspaces'), []);
    assert.equal(store.get('removedWorkspaces')[0].id, project.id);
    assert.deepEqual(store.get('removedWorkspaces')[0].appearance, project.appearance);
  });
}

test('Coordinator navigation archival does not send the archive marker back to Runtime', async t => {
  const { runtimeUrl, requests } = await localHttpRuntime(t, () => { throw new Error('Reconciliation already committed the marker'); });
  const { orchestrator, store, project } = localProjectHarness(runtimeUrl);

  assert.deepEqual(await orchestrator.deleteLocalWorkspace(project.id, { quiesce: false }), { status: 'removed' });

  assert.deepEqual(requests, []);
  assert.equal(store.get('removedWorkspaces')[0].id, project.id);
});

test('windows joining an in-flight navigation read share one fresh follow-up read', async t => {
  const entered = deferred();
  const finish = deferred();
  let project;
  let reads = 0;
  const { runtimeUrl, requests } = await localHttpRuntime(t, async request => {
    assert.equal(request.path, '/api/manager/navigation');
    reads += 1;
    if (reads === 1) {
      entered.resolve();
      await finish.promise;
      return { body: [] };
    }
    // The Coordinator archived the project after the first read was issued.
    return { body: [{ id: project.id, workspace_root: project.workspaceRoot, name: project.label,
      deleted: true, updated_at: '2026-10-05T12:00:00Z' }] };
  });
  const harness = localProjectHarness(runtimeUrl);
  project = harness.project;
  const first = harness.orchestrator.reconcileManagerWorkspaces();
  await entered.promise;
  const second = harness.orchestrator.reconcileManagerWorkspaces();
  const third = harness.orchestrator.reconcileManagerWorkspaces();
  finish.resolve();

  assert.deepEqual(await Promise.all([first, second, third]), [false, true, true]);
  assert.equal(requests.length, 2, 'Every joiner shares one read issued after the stale flight');
  assert.deepEqual(harness.store.get('workspaces'), []);
  assert.equal(harness.store.get('removedWorkspaces')[0].id, project.id);
});

function archivedRuntimeError() {
  return Object.assign(new Error('Workspace is archived; restore it from the recycle bin first'), {
    name: 'RuntimeError', status: 409, code: 'workspace_archived', request_id: 'req-archived',
  });
}

test('opening a listed project archived in Runtime moves it to the recycle bin instead of restoring it', async t => {
  const { runtimeUrl, requests } = await localHttpRuntime(t, () => { throw new Error('No Runtime request expected'); });
  const { orchestrator, workspaceManager, store, project } = localProjectHarness(runtimeUrl);
  const activations = [];
  workspaceManager.getLocalWorkspaceByRoot = root => store.get('workspaces').find(row => row.workspaceRoot === root) ?? null;
  workspaceManager.activateLocalWorkspace = async (...args) => {
    activations.push(args);
    throw archivedRuntimeError();
  };

  await assert.rejects(orchestrator.activateWorkspace(project.id), /archived/);

  assert.deepEqual(activations.map(args => [args[0], args[1], args[3]?.restoreArchived ?? false]),
    [[project.workspaceRoot, runtimeUrl, false]], 'A background open never asks to restore');
  assert.deepEqual(requests, []);
  assert.deepEqual(store.get('workspaces'), []);
  assert.equal(store.get('removedWorkspaces')[0].id, project.id);
});

test('only an explicit folder open asks Runtime to restore an archived project', async t => {
  const { runtimeUrl } = await localHttpRuntime(t, () => { throw new Error('No Runtime request expected'); });
  const { orchestrator, workspaceManager, project } = localProjectHarness(runtimeUrl);
  const options = [];
  workspaceManager.activateLocalWorkspace = async (_root, _url, _label, activation) => {
    options.push(activation?.restoreArchived ?? false);
    return { workspaceId: project.id, workspacePath: project.workspaceRoot, kind: 'local', label: project.label };
  };
  orchestrator.switchWorkspace = async () => {};

  await orchestrator.initializeForWorkspace(project.workspaceRoot, false, null, { restoreArchived: true });
  await orchestrator.initializeForWorkspace(project.workspaceRoot);

  assert.deepEqual(options, [true, false]);
});

test('project removal cannot commit its local record after the authenticated user changes', async t => {
  const entered = deferred();
  const reply = deferred();
  const { runtimeUrl } = await localHttpRuntime(t, async request => {
    if (request.path.endsWith('/dispose')) {
      entered.resolve();
      await reply.promise;
      return { body: { status: 'disposed' } };
    }
    // No lifecycle registration: removal falls back to closing live resources.
    return { status: 404, body: { detail: 'Workspace not found' } };
  });
  const { orchestrator, store, project } = localProjectHarness(runtimeUrl);
  const operation = orchestrator.deleteLocalWorkspace(project.id);
  await entered.promise;
  await orchestrator.patchState({ user: { id: 'user-b' } });
  reply.resolve();

  await assert.rejects(operation, /changed|stale/i);
  assert.deepEqual(store.get('workspaces'), [project]);
  assert.deepEqual(store.get('removedWorkspaces'), []);
});

test('project removal cannot commit its local record after a same-port Runtime restart', async t => {
  const entered = deferred();
  const reply = deferred();
  const { runtimeUrl } = await localHttpRuntime(t, async request => {
    if (request.path.endsWith('/dispose')) {
      entered.resolve();
      await reply.promise;
      return { body: { status: 'disposed' } };
    }
    // No lifecycle registration: removal falls back to closing live resources.
    return { status: 404, body: { detail: 'Workspace not found' } };
  });
  const { orchestrator, store, project } = localProjectHarness(runtimeUrl);
  const operation = orchestrator.deleteLocalWorkspace(project.id);
  await entered.promise;
  orchestrator.beginLocalRuntimeOperation();
  reply.resolve();

  await assert.rejects(operation, /changed|stale/i);
  assert.deepEqual(store.get('workspaces'), [project]);
  assert.deepEqual(store.get('removedWorkspaces'), []);
});

test('disabled Coordinator still replays committed project archive and restore without losing the Desktop record', async t => {
  let change;
  const { runtimeUrl, requests } = await localHttpRuntime(t, request => {
    assert.equal(request.path, '/api/manager/navigation');
    assert.equal(request.method, 'GET');
    return { body: [change] };
  });
  const { orchestrator, workspaceManager, store, project } = localProjectHarness(runtimeUrl);
  workspaceManager.restoreRemovedLocalWorkspace = (id, _url, options) => restoreRemovedLocalWorkspace(store, id, {
    folderExists: () => true,
    shouldPersist: options.shouldPersist,
    register: async () => {
      assert.equal(options.shouldPersist(), true);
      forgetRemovedLocalWorkspaceRecords(store, { id });
      return { workspaceId: id };
    },
  });
  assert.equal(orchestrator.isExperimentalFeatureEnabled('manager_thread'), false);
  change = { id: project.id, workspace_root: project.workspaceRoot, name: 'Runtime fallback label',
    deleted: true, updated_at: '2026-10-04T13:00:00Z' };

  assert.equal(await orchestrator.reconcileManagerWorkspaces(), true);
  assert.deepEqual(store.get('workspaces'), []);
  assert.deepEqual(store.get('removedWorkspaces'), [{ ...project, removedAt: change.updated_at }]);
  assert.equal(await orchestrator.reconcileManagerWorkspaces(), false, 'Archive replay is idempotent');

  change = { ...change, deleted: false, updated_at: '2026-10-04T14:00:00Z' };
  assert.equal(await orchestrator.reconcileManagerWorkspaces(), true);
  assert.deepEqual(store.get('workspaces'), [project]);
  assert.deepEqual(store.get('removedWorkspaces'), []);
  assert.equal(requests.length, 3, 'Visibility replay only reads navigation; it cannot invoke a model');
});

for (const scopeChange of ['authenticated user', 'Runtime generation']) {
  test(`project removal preserves its local record if the ${scopeChange} changes while the archive marker is pending`, async t => {
    const entered = deferred();
    const reply = deferred();
    const { runtimeUrl } = await localHttpRuntime(t, async request => {
      if (request.path.endsWith('/dispose')) return { body: { status: 'disposed' } };
      assert.ok(request.path.endsWith('/archive-state'));
      entered.resolve();
      await reply.promise;
      return { body: { archived: true } };
    });
    const { orchestrator, store, project } = localProjectHarness(runtimeUrl);
    const operation = orchestrator.deleteLocalWorkspace(project.id);
    await entered.promise;
    if (scopeChange === 'authenticated user') await orchestrator.patchState({ user: { id: 'user-b' } });
    else orchestrator.beginLocalRuntimeOperation();
    reply.resolve();

    await assert.rejects(operation, /stale|changed/i);
    assert.deepEqual(store.get('workspaces'), [project]);
    assert.deepEqual(store.get('removedWorkspaces'), []);
  });
}

test('committed navigation read from a previous authenticated user cannot mutate the Desktop sidebar', async t => {
  const entered = deferred();
  const reply = deferred();
  let project;
  const { runtimeUrl } = await localHttpRuntime(t, async request => {
    assert.equal(request.path, '/api/manager/navigation');
    entered.resolve();
    await reply.promise;
    return { body: [{ id: project.id, workspace_root: project.workspaceRoot, name: project.label,
      deleted: true, updated_at: '2026-10-05T12:00:00Z' }] };
  });
  const harness = localProjectHarness(runtimeUrl);
  ({ project } = harness);
  const operation = harness.orchestrator.reconcileManagerWorkspaces();
  await entered.promise;
  await harness.orchestrator.patchState({ user: { id: 'user-b' } });
  reply.resolve();

  assert.equal(await operation, false);
  assert.deepEqual(harness.store.get('workspaces'), [project]);
  assert.deepEqual(harness.store.get('removedWorkspaces'), []);
});

test('first navigation attachment rejects an already newer Runtime archive', async t => {
  let project;
  const { runtimeUrl, requests } = await localHttpRuntime(t, request => {
    if (request.path === '/api/manager/navigation') return { body: [{ id: project.id, workspace_root: project.workspaceRoot,
      name: project.label, deleted: false, updated_at: '2026-10-05T12:00:00Z' }] };
    assert.equal(request.path, `/api/workspaces/${project.id}/archive-state`);
    return { body: { workspace_id: project.id, archived: true, updated_at: '2026-10-05T12:00:01Z' } };
  });
  const harness = localProjectHarness(runtimeUrl);
  ({ project } = harness);
  harness.store.set('workspaces', []);
  let attachments = 0;
  harness.workspaceManager.activateLocalWorkspace = async () => { attachments += 1; return { workspaceId: project.id }; };

  assert.equal(await harness.orchestrator.reconcileManagerWorkspaces(), false);

  assert.equal(attachments, 0);
  assert.deepEqual(harness.store.get('workspaces'), []);
  assert.deepEqual(requests.map(request => request.path), ['/api/manager/navigation', `/api/workspaces/${project.id}/archive-state`]);
});

test('first navigation registration cannot clear an archive committed after its revision read', async t => {
  let project;
  let archived = true;
  const { runtimeUrl, requests } = await localHttpRuntime(t, request => {
    if (request.path === '/api/manager/navigation') return { body: [{ id: project.id, workspace_root: project.workspaceRoot,
      name: project.label, deleted: false, updated_at: '2026-10-05T12:00:00Z' }] };
    if (request.path.endsWith('/archive-state')) return { body: { workspace_id: project.id, archived: false, updated_at: null } };
    assert.equal(request.path, '/api/workspaces');
    if (Object.hasOwn(request.body, 'expected_archive_updated_at')) return {
      status: 409, body: { detail: 'Project archive state changed' },
    };
    archived = false;
    return { body: { workspace_id: project.id } };
  });
  const harness = localProjectHarness(runtimeUrl);
  ({ project } = harness);
  harness.store.set('workspaces', []);
  harness.workspaceManager.activateLocalWorkspace = async (_root, url, _name, options) => {
    const { runtimeJson } = require('cairnly-runtime-bindings/api');
    const row = await runtimeJson(url, '/api/workspaces', { method: 'POST', body: {
      workspace_root: project.workspaceRoot,
      ...(options.expectedArchiveUpdatedAt !== undefined ? { expected_archive_updated_at: options.expectedArchiveUpdatedAt } : {}),
    } });
    harness.store.set('workspaces', [project]);
    return { workspaceId: row.workspace_id };
  };

  assert.equal(await harness.orchestrator.reconcileManagerWorkspaces(), false);

  assert.equal(archived, true);
  assert.deepEqual(harness.store.get('workspaces'), []);
  assert.equal(requests.at(-1).body.expected_archive_updated_at, null);
});

test('a newer local recycle record while reading navigation archive state prevents registration', async t => {
  let project;
  let harness;
  const { runtimeUrl } = await localHttpRuntime(t, request => {
    if (request.path === '/api/manager/navigation') return { body: [{ id: project.id, workspace_root: project.workspaceRoot,
      name: project.label, deleted: false, updated_at: '2026-10-05T12:00:00Z' }] };
    assert.ok(request.path.endsWith('/archive-state'));
    harness.store.set('removedWorkspaces', [{ ...project, removedAt: '2026-10-05T12:00:01Z' }]);
    return { body: { workspace_id: project.id, archived: false, updated_at: null } };
  });
  harness = localProjectHarness(runtimeUrl);
  ({ project } = harness);
  harness.store.set('workspaces', []);
  let attachments = 0;
  harness.workspaceManager.activateLocalWorkspace = async () => { attachments += 1; return { workspaceId: project.id }; };

  assert.equal(await harness.orchestrator.reconcileManagerWorkspaces(), false);

  assert.equal(attachments, 0);
  assert.equal(harness.store.get('removedWorkspaces')[0].removedAt, '2026-10-05T12:00:01Z');
});

for (const archived of [false, true]) {
  test(`main-process navigation forwards owned appearance and provenance on first ${archived ? 'archival' : 'attachment'}`, async t => {
    let project;
    let metadata;
    const { runtimeUrl } = await localHttpRuntime(t, request => request.path === '/api/manager/navigation'
      ? { body: [{ id: project.id, workspace_root: project.workspaceRoot, name: project.label,
        deleted: archived, updated_at: '2026-10-05T12:00:00Z', ...metadata }] }
      : { body: { workspace_id: project.id, archived: false, updated_at: null } });
    const harness = localProjectHarness(runtimeUrl);
    ({ project } = harness);
    harness.store.set('workspaces', []);
    metadata = { appearance: { icon: 'git-branch', color: 'violet' }, worktree: {
      sourceWorkspaceId: 'ws_bbbbbbbbbbbb', sourceWorkspaceRoot: '/base', gitCommonDir: '/base/.git',
      path: project.workspaceRoot, branch: 'feat/topic', baseRef: 'abc123',
    } };
    harness.workspaceManager.activateLocalWorkspace = async (_root, _url, _name, options) => {
      assert.deepEqual(options.initialMetadata.appearance, metadata.appearance);
      assert.deepEqual(options.initialMetadata.worktree, metadata.worktree);
      harness.store.set('workspaces', [{ ...project, ...metadata }]);
      return { workspaceId: project.id };
    };
    harness.workspaceManager.archiveUnlistedLocalWorkspace = input => archiveUnlistedLocalWorkspaceRecord(harness.store, input);

    assert.equal(await harness.orchestrator.reconcileManagerWorkspaces(), true);

    const records = harness.store.get(archived ? 'removedWorkspaces' : 'workspaces');
    assert.deepEqual(records[0].appearance, metadata.appearance);
    assert.deepEqual(records[0].worktree, metadata.worktree);
  });
}
