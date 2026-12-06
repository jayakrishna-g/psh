// The local id re-check heals a project the runtime folded into another id,
// through the real by-folder registration, without being opened first (#335).
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, rmSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');

// workspace-manager imports electron at module load; registration never uses it.
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') {
    return {
      app: {
        getVersion: () => '0.0.0-test',
        getPath: () => tmpdir(),
        getAppPath: () => process.cwd(),
        isPackaged: false,
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

require('tsx/cjs');

const { WorkspaceManager } = require('../src/main/workspaces/workspace-manager.ts');
const { buildLocalWorkspaceKey, buildRemoteWorkspaceKey } = require('../src/main/config/store.ts');
Module._load = originalLoad;

const OLD = 'ws_aaaaaaaaaaaa';
const NEW = 'ws_bbbbbbbbbbbb';
const LIVE = 'ws_cccccccccccc';
const GONE = 'ws_dddddddddddd';
const RUNTIME = 'http://local.test';

function record(id, workspaceRoot, extra = {}) {
  return {
    id,
    kind: 'local',
    label: workspaceRoot.split('/').at(-1),
    workspaceRoot,
    workspaceKey: buildLocalWorkspaceKey(workspaceRoot),
    spaceId: 'space_local',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...extra,
  };
}

function createManager(initial) {
  const values = new Map(Object.entries({ removedWorkspaces: [], lastActiveWorkspaceId: null, spaces: [], ...initial }));
  // Exercise real registration without constructing a Runtime supervisor.
  const manager = Object.create(WorkspaceManager.prototype);
  manager.store = { get: (key) => values.get(key), set: (key, value) => values.set(key, value) };
  return { manager, values };
}

/** A runtime listing `registered`, whose registration resolves each folder to `folders[root]`. */
function fakeRuntime(t, { registered, folders }) {
  const posted = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname !== '/api/workspaces') return Response.json({ detail: 'not found' }, { status: 404 });
    if (request.method === 'GET') {
      return Response.json(registered.map((workspaceId) => ({ workspace_id: workspaceId, workspace_root: '/elsewhere' })));
    }
    const body = await request.json();
    posted.push(body.workspace_root);
    return Response.json({ workspace_id: folders[body.workspace_root], workspace_root: body.workspace_root });
  });
  return posted;
}

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-reconcile-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('a folded-away project takes its folder\'s id, keeping its name, look and selections', async (t) => {
  const root = tempRoot(t);
  const folded = join(root, 'ai_tools');
  const live = join(root, 'docs');
  mkdirSync(folded);
  mkdirSync(live);
  const { manager, values } = createManager({
    workspaces: [
      record(OLD, folded, { label: 'AI tools', appearance: { icon: 'rocket', color: 'blue' } }),
      record(LIVE, live),
      record(GONE, join(root, 'deleted-folder')),
    ],
    lastActiveWorkspaceId: OLD,
    spaces: [{ id: 'space_local', kind: 'local', lastActiveWorkspaceId: OLD }],
  });
  const posted = fakeRuntime(t, { registered: [NEW, LIVE], folders: { [folded]: NEW } });

  const moves = await manager.reconcileLocalWorkspaceIds(RUNTIME);

  assert.deepEqual(moves, [{ from: OLD, to: NEW }]);
  // Only the unlisted project with a folder on disk is registered again.
  assert.deepEqual(posted, [folded]);
  const workspaces = values.get('workspaces');
  assert.deepEqual(workspaces.map((workspace) => workspace.id).sort(), [GONE, LIVE, NEW].sort());
  const healed = workspaces.find((workspace) => workspace.id === NEW);
  assert.equal(healed.label, 'AI tools');
  assert.deepEqual(healed.appearance, { icon: 'rocket', color: 'blue' });
  assert.equal(values.get('lastActiveWorkspaceId'), NEW);
  assert.equal(values.get('spaces')[0].lastActiveWorkspaceId, NEW);
  // Housekeeping does not reorder a list sorted by when projects were used.
  assert.equal(healed.updatedAt, '2026-10-01T00:00:00.000Z');
});

test('a project removed while the re-check runs is not brought back', async (t) => {
  const root = tempRoot(t);
  const folded = join(root, 'ai_tools');
  mkdirSync(folded);
  const { manager, values } = createManager({ workspaces: [record(OLD, folded)] });
  const removed = { ...record(OLD, folded), removedAt: '2026-10-02T00:00:00.000Z' };
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.method === 'GET') return Response.json([]);
    // The user removes the project while its registration is on the wire.
    values.set('workspaces', []);
    values.set('removedWorkspaces', [removed]);
    return Response.json({ workspace_id: NEW, workspace_root: folded });
  });
  const failed = [];

  assert.deepEqual(await manager.reconcileLocalWorkspaceIds(RUNTIME, (workspace) => failed.push(workspace.id)), []);

  assert.deepEqual(failed, [OLD]);
  assert.deepEqual(values.get('workspaces'), []);
  assert.deepEqual(values.get('removedWorkspaces'), [removed], 'still in the recycle bin');
});

test('a stale record under another key folds into the listed one, keeping what the user chose', async (t) => {
  const root = tempRoot(t);
  const folded = join(root, 'ai_tools');
  mkdirSync(folded);
  const { manager, values } = createManager({
    workspaces: [
      record(OLD, folded, {
        workspaceKey: 'local-legacy://ai_tools',
        label: 'AI tools',
        appearance: { icon: 'rocket', color: 'blue' },
        createdAt: '2026-09-01T00:00:00.000Z',
      }),
      record(NEW, folded),
    ],
    lastActiveWorkspaceId: OLD,
  });
  fakeRuntime(t, { registered: [NEW], folders: { [folded]: NEW } });

  assert.deepEqual(await manager.reconcileLocalWorkspaceIds(RUNTIME), [{ from: OLD, to: NEW }]);

  const workspaces = values.get('workspaces');
  assert.deepEqual(workspaces.map((workspace) => workspace.id), [NEW], 'one project, not two');
  assert.equal(workspaces[0].label, 'AI tools');
  assert.deepEqual(workspaces[0].appearance, { icon: 'rocket', color: 'blue' });
  assert.equal(workspaces[0].createdAt, '2026-09-01T00:00:00.000Z');
  assert.equal(values.get('lastActiveWorkspaceId'), NEW);
});

test('with every project listed, the re-check registers nothing', async (t) => {
  const root = tempRoot(t);
  mkdirSync(join(root, 'docs'));
  const { manager, values } = createManager({ workspaces: [record(LIVE, join(root, 'docs'))] });
  const before = values.get('workspaces');
  const posted = fakeRuntime(t, { registered: [LIVE], folders: {} });

  assert.deepEqual(await manager.reconcileLocalWorkspaceIds(RUNTIME), []);
  assert.deepEqual(posted, []);
  assert.equal(values.get('workspaces'), before);
});

test('an SSH project re-registered under a new id keeps its look and its Space', async (t) => {
  const connection = { host: 'devbox.test', user: 'dev', port: 22, remoteRoot: '/srv/repo', configAlias: 'devbox' };
  const remote = {
    id: OLD,
    kind: 'ssh',
    label: 'repo',
    workspaceRoot: '/srv/repo',
    workspaceKey: buildRemoteWorkspaceKey(connection),
    ...connection,
    spaceId: 'space_devbox',
    appearance: { icon: 'rocket', color: 'blue' },
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  };
  const { manager, values } = createManager({ workspaces: [remote] });
  manager.workspacePersistence = { runExclusive: async (fn) => fn() };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ workspace_id: NEW, workspace_root: '/srv/repo' }));

  const binding = await manager.activateRemoteWorkspace(remote, 'http://remote.test', {
    environment: { platform: 'linux', shell: '/bin/bash' },
  });

  assert.equal(binding.workspaceId, NEW);
  const [healed] = values.get('workspaces');
  assert.equal(healed.id, NEW);
  assert.deepEqual(healed.appearance, { icon: 'rocket', color: 'blue' });
  assert.equal(healed.spaceId, 'space_devbox');
});

test('a project opened while the re-check runs still has its move applied', async (t) => {
  const root = tempRoot(t);
  const folded = join(root, 'ai_tools');
  mkdirSync(folded);
  const { manager, values } = createManager({
    workspaces: [record(OLD, folded)],
    lastActiveWorkspaceId: OLD,
    spaces: [{ id: 'space_local', kind: 'local', lastActiveWorkspaceId: OLD }],
  });
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.method === 'GET') return Response.json([{ workspace_id: NEW, workspace_root: folded }]);
    // The user opens the project meanwhile; that registration renames the record first.
    values.set('workspaces', [record(NEW, folded)]);
    return Response.json({ workspace_id: NEW, workspace_root: folded });
  });

  assert.deepEqual(await manager.reconcileLocalWorkspaceIds(RUNTIME), [{ from: OLD, to: NEW }]);

  assert.deepEqual(values.get('workspaces').map((workspace) => workspace.id), [NEW]);
  assert.equal(values.get('spaces')[0].lastActiveWorkspaceId, NEW, 'per-Space selection follows');
  assert.deepEqual(manager.listWorkspaceMoves(), [{ from: OLD, to: NEW }], 'kept for renderers');
});

test('registering a folder listed under two ids keeps what the user chose on the one it lands on', async (t) => {
  const root = tempRoot(t);
  const folded = join(root, 'ai_tools');
  mkdirSync(folded);
  const { manager, values } = createManager({
    workspaces: [
      // The stale record carries the current key; the survivor an older one.
      record(OLD, folded),
      record(NEW, folded, {
        workspaceKey: 'local-legacy://ai_tools',
        label: 'Tools',
        appearance: { icon: 'star', color: 'red' },
      }),
    ],
  });
  fakeRuntime(t, { registered: [NEW], folders: { [folded]: NEW } });

  assert.deepEqual(await manager.reconcileLocalWorkspaceIds(RUNTIME), [{ from: OLD, to: NEW }]);

  const workspaces = values.get('workspaces');
  assert.deepEqual(workspaces.map((workspace) => workspace.id), [NEW]);
  assert.equal(workspaces[0].label, 'Tools');
  assert.deepEqual(workspaces[0].appearance, { icon: 'star', color: 'red' });
});

test('opening a folded project by its folder records the move and tells listeners', async (t) => {
  const root = tempRoot(t);
  const folded = join(root, 'ai_tools');
  mkdirSync(folded);
  const { manager, values } = createManager({
    workspaces: [record(OLD, folded)],
    lastActiveWorkspaceId: OLD,
    spaces: [{ id: 'space_local', kind: 'local', lastActiveWorkspaceId: OLD }],
  });
  const heard = [];
  manager.onWorkspaceMoves((moves) => heard.push(moves));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ workspace_id: NEW, workspace_root: folded }));

  const binding = await manager.activateLocalWorkspace(folded, RUNTIME);

  assert.equal(binding.workspaceId, NEW);
  assert.deepEqual(heard, [[{ from: OLD, to: NEW }]]);
  assert.deepEqual(manager.listWorkspaceMoves(), [{ from: OLD, to: NEW }]);
  assert.equal(values.get('lastActiveWorkspaceId'), NEW);
  assert.equal(values.get('spaces')[0].lastActiveWorkspaceId, NEW);
});

test('nothing reading the store between writes sees a selection naming a missing project', async (t) => {
  const root = tempRoot(t);
  const folded = join(root, 'ai_tools');
  mkdirSync(folded);
  const { manager, values } = createManager({
    workspaces: [record(OLD, folded)],
    spaces: [{ id: 'space_local', kind: 'local', lastActiveWorkspaceId: OLD }],
  });
  // Like a Space publication queued by the record write.
  const seen = [];
  const set = manager.store.set;
  manager.store.set = (key, value) => {
    set(key, value);
    if (key !== 'workspaces') return;
    queueMicrotask(() => {
      const selected = values.get('spaces')[0].lastActiveWorkspaceId;
      seen.push(values.get('workspaces').some((workspace) => workspace.id === selected));
    });
  };
  fakeRuntime(t, { registered: [NEW], folders: { [folded]: NEW } });

  assert.deepEqual(await manager.reconcileLocalWorkspaceIds(RUNTIME), [{ from: OLD, to: NEW }]);

  assert.ok(seen.length > 0);
  assert.ok(seen.every(Boolean), `a publication saw a stale selection: ${JSON.stringify(seen)}`);
});

test('an SSH project registered onto an id another record holds keeps that record\'s name and look', async (t) => {
  const connection = { host: 'devbox.test', user: 'dev', port: 22, remoteRoot: '/srv/repo', configAlias: 'devbox' };
  const base = {
    kind: 'ssh',
    workspaceRoot: '/srv/repo',
    ...connection,
    spaceId: 'space_devbox',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  };
  const stale = { ...base, id: OLD, label: 'repo', workspaceKey: buildRemoteWorkspaceKey(connection) };
  const survivor = {
    ...base,
    id: NEW,
    label: 'Tools',
    workspaceKey: 'ssh://legacy/%2Fsrv%2Frepo',
    appearance: { icon: 'star', color: 'red' },
  };
  const { manager, values } = createManager({ workspaces: [stale, survivor] });
  manager.workspacePersistence = { runExclusive: async (fn) => fn() };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ workspace_id: NEW, workspace_root: '/srv/repo' }));

  await manager.activateRemoteWorkspace(stale, 'http://remote.test', { environment: { platform: 'linux', shell: '/bin/bash' } });

  const workspaces = values.get('workspaces');
  assert.deepEqual(workspaces.map((workspace) => workspace.id), [NEW]);
  assert.equal(workspaces[0].label, 'Tools');
  assert.deepEqual(workspaces[0].appearance, { icon: 'star', color: 'red' });
  assert.deepEqual(manager.listWorkspaceMoves(), [{ from: OLD, to: NEW }]);
});

test('a re-check for a runtime that was replaced registers and writes nothing', async (t) => {
  const root = tempRoot(t);
  const folded = join(root, 'ai_tools');
  mkdirSync(folded);
  const { manager, values } = createManager({ workspaces: [record(OLD, folded)] });
  const before = values.get('workspaces');
  const posted = fakeRuntime(t, { registered: [NEW], folders: { [folded]: NEW } });
  const failed = [];

  const moves = await manager.reconcileLocalWorkspaceIds(RUNTIME, (workspace) => failed.push(workspace.id), () => false);

  assert.deepEqual(moves, []);
  assert.deepEqual(posted, []);
  assert.equal(values.get('workspaces'), before);
  assert.deepEqual(failed, [OLD]);
});

