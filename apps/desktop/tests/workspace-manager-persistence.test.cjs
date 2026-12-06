const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const Module = require('node:module');
const test = require('node:test');

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'electron') return { app: {
    getVersion: () => '0.0.0-test', getPath: () => tmpdir(), getAppPath: () => process.cwd(), isPackaged: false,
  } };
  return originalLoad.call(this, request, parent, isMain);
};
require('tsx/cjs');
const { WorkspaceManager } = require('../src/main/workspaces/workspace-manager.ts');
const { archiveUnlistedLocalWorkspaceRecord } = require('../src/main/config/store.ts');
const { ProjectSettingsSync } = require('../src/main/services/project-settings.ts');
const { LegacyGitMetadataMigration } = require('../src/main/services/git/legacy-metadata.ts');
Module._load = originalLoad;

function managerForStore(project) {
  const values = { workspaces: [], removedWorkspaces: [{ ...project, removedAt: '2026-10-04T12:00:00Z' }] };
  // Exercise registration and records without starting Runtime/log watchers.
  const manager = Object.create(WorkspaceManager.prototype);
  manager.store = { get: key => values[key], set: (key, value) => { values[key] = value; } };
  return { manager, values };
}

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-workspace-persistence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { id: 'ws_aaaaaaaaaaaa', kind: 'local', label: 'Preserved project',
    workspaceRoot: root, workspaceKey: `local://${encodeURIComponent(root)}`,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-10-04T11:00:00Z',
    appearance: { icon: 'rocket', color: 'teal' } };
}

function archiveStateResponse(record, updatedAt = '2026-10-04T12:00:00Z') {
  return new Response(JSON.stringify({ workspace_id: record.id, archived: updatedAt !== null, updated_at: updatedAt }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

for (const registrationKey of [null, 'cli:original-project']) {
  test(`opening a linked Runtime project retains its existing ${registrationKey ?? 'null'} registration key and chat namespace`, async t => {
    const record = await project(t);
    const { manager, values } = managerForStore(record);
    values.removedWorkspaces = [];
    manager.rememberRuntimeWorkspace({
      workspace_id: record.id, workspace_root: record.workspaceRoot, workspace_key: registrationKey,
      workspace_name: record.label, workspace_archived: false, archive_updated_at: null,
      created_at: record.createdAt, updated_at: record.updatedAt,
      appearance: record.appearance,
    }, () => true);
    const before = structuredClone(values.workspaces[0]);
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.method, 'POST');
      const body = await request.json();
      assert.equal(body.workspace_key ?? null, registrationKey);
      assert.ok(Object.hasOwn(body, 'expected_archive_updated_at'));
      assert.equal(body.expected_archive_updated_at, null);
      return new Response(JSON.stringify({ workspace_id: record.id }), { headers: { 'Content-Type': 'application/json' } });
    });
    await manager.activateLocalWorkspace(record.workspaceRoot, 'http://runtime.test');
    assert.equal(values.workspaces[0].id, record.id);
    assert.equal(values.workspaces[0].runtimeWorkspaceKey, registrationKey);
    assert.equal(values.workspaces[0].label, before.label);
    assert.deepEqual(values.workspaces[0].appearance, record.appearance);
    assert.equal(Object.hasOwn(values.workspaces[0], 'registrationArchiveUpdatedAt'), false);
  });
}

test('a linked project cannot silently replace its chat namespace after Runtime registration', async t => {
  const record = await project(t);
  const { manager, values } = managerForStore(record);
  values.removedWorkspaces = [];
  manager.rememberRuntimeWorkspace({
    workspace_id: record.id, workspace_root: record.workspaceRoot, workspace_key: null,
    workspace_name: record.label, workspace_archived: false, archive_updated_at: null,
    created_at: record.createdAt, updated_at: record.updatedAt,
  }, () => true);
  const before = structuredClone(values.workspaces);
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    // The original registration still exists, so this is a real conflict.
    if (request.method === 'GET') return Response.json({ workspace_id: record.id, workspace_root: record.workspaceRoot });
    return Response.json({ workspace_id: 'ws_bbbbbbbbbbbb' });
  });
  await assert.rejects(manager.activateLocalWorkspace(record.workspaceRoot, 'http://runtime.test'), /identity changed/i);
  for (const row of before) delete row.registrationArchiveUpdatedAt;
  assert.deepEqual(values.workspaces, before);
});

test('a linked project re-keys with its Desktop identity after the Runtime lost its registration', async t => {
  const record = await project(t);
  const { manager, values } = managerForStore(record);
  values.removedWorkspaces = [];
  manager.rememberRuntimeWorkspace({
    workspace_id: record.id, workspace_root: record.workspaceRoot, workspace_key: null,
    workspace_name: record.label, workspace_archived: false, archive_updated_at: null,
    created_at: record.createdAt, updated_at: record.updatedAt, appearance: record.appearance,
  }, () => true);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    requests.push(`${request.method} ${new URL(request.url).pathname}`);
    // A data reset or another data folder: the old registration is gone.
    if (request.method === 'GET') return Response.json({ detail: 'Workspace not found' }, { status: 404 });
    return Response.json({ workspace_id: 'ws_bbbbbbbbbbbb' });
  });

  const binding = await manager.activateLocalWorkspace(record.workspaceRoot, 'http://runtime.test');

  assert.equal(binding.workspaceId, 'ws_bbbbbbbbbbbb');
  assert.deepEqual(requests, ['POST /api/workspaces', `GET /api/workspaces/${record.id}`]);
  assert.equal(values.workspaces.length, 1, 'The stale record is replaced, not duplicated');
  const [rekeyed] = values.workspaces;
  assert.equal(rekeyed.id, 'ws_bbbbbbbbbbbb');
  assert.equal(rekeyed.label, record.label);
  assert.equal(rekeyed.createdAt, record.createdAt);
  assert.deepEqual(rekeyed.appearance, record.appearance);
  assert.equal(rekeyed.runtimeWorkspaceKey, null, 'It keeps registering under its original key');
});

test('local registration cannot persist a Runtime response belonging to a superseded scope', async t => {
  const record = await project(t);
  const { manager, values } = managerForStore(record);
  let current = true;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (new Request(input, init).method === 'GET') return archiveStateResponse(record);
    current = false;
    return new Response(JSON.stringify({ workspace_id: record.id }), { headers: { 'Content-Type': 'application/json' } });
  });

  await assert.rejects(manager.activateLocalWorkspace(record.workspaceRoot, 'http://runtime.test', undefined, {
    shouldPersist: () => current,
  }), /superseded|stale/i);

  assert.deepEqual(values.workspaces, []);
  assert.equal(values.removedWorkspaces[0].id, record.id);
  assert.deepEqual(values.removedWorkspaces[0].appearance, { icon: 'rocket', color: 'teal' });
});

test('project restoration forwards its scope guard through registration and retains the recycle record', async t => {
  const record = await project(t);
  const { manager, values } = managerForStore(record);
  let current = true;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (new Request(input, init).method === 'GET') return archiveStateResponse(record);
    current = false;
    return new Response(JSON.stringify({ workspace_id: record.id }), { headers: { 'Content-Type': 'application/json' } });
  });

  await assert.rejects(manager.restoreRemovedLocalWorkspace(record.id, 'http://runtime.test', {
    shouldPersist: () => current,
  }), /superseded|stale/i);

  assert.deepEqual(values.workspaces, []);
  assert.equal(values.removedWorkspaces[0].id, record.id);
});

test('restoration refuses a different Runtime workspace identity before replacing the saved record', async t => {
  const record = await project(t);
  const { manager, values } = managerForStore(record);
  t.mock.method(globalThis, 'fetch', async (input, init) => new Request(input, init).method === 'GET'
    ? archiveStateResponse(record)
    : new Response(JSON.stringify({ workspace_id: 'ws_bbbbbbbbbbbb' }), { headers: { 'Content-Type': 'application/json' } }));

  await assert.rejects(manager.restoreRemovedLocalWorkspace(record.id, 'http://runtime.test'), /identity.*changed|different workspace/i);

  assert.deepEqual(values.workspaces, []);
  assert.equal(values.removedWorkspaces[0].id, record.id);
});

test('an interrupted restoration cannot clear a newer project archive revision', async t => {
  const record = await project(t);
  const { manager, values } = managerForStore(record);
  const newerArchive = { ...record, label: 'Newer project identity', removedAt: '2026-10-05T12:00:00Z' };
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (new Request(input, init).method === 'GET') return archiveStateResponse(record);
    values.workspaces = [];
    values.removedWorkspaces = [newerArchive];
    return new Response(JSON.stringify({ workspace_id: record.id }), { headers: { 'Content-Type': 'application/json' } });
  });

  await assert.rejects(manager.restoreRemovedLocalWorkspace(record.id, 'http://runtime.test'), /superseded|stale/i);

  assert.deepEqual(values.workspaces, []);
  assert.deepEqual(values.removedWorkspaces, [newerArchive]);
});

for (const marker of ['2026-10-04T12:00:00Z', null]) {
  test(`project restore conditionally registers the current Runtime archive revision ${marker ?? 'explicit null'}`, async t => {
    const record = await project(t);
    const { manager, values } = managerForStore(record);
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const request = new Request(input, init);
      requests.push({ method: request.method, path: new URL(request.url).pathname });
      if (request.method === 'GET') return archiveStateResponse(record, marker);
      const body = await request.json();
      assert.ok(Object.hasOwn(body, 'expected_archive_updated_at'));
      assert.equal(body.expected_archive_updated_at, marker);
      return new Response(JSON.stringify({ workspace_id: record.id }), { headers: { 'Content-Type': 'application/json' } });
    });

    await manager.restoreRemovedLocalWorkspace(record.id, 'http://runtime.test');

    assert.deepEqual(requests, [
      { method: 'GET', path: `/api/workspaces/${record.id}/archive-state` },
      { method: 'POST', path: '/api/workspaces' },
    ]);
    assert.deepEqual(values.removedWorkspaces, []);
    assert.equal(values.workspaces[0].label, record.label);
    assert.equal(values.workspaces[0].createdAt, record.createdAt);
    assert.deepEqual(values.workspaces[0].appearance, record.appearance);
  });
}

test('a changed Runtime archive revision rejects restore without replacing its Desktop recycle record', async t => {
  const record = await project(t);
  const { manager, values } = managerForStore(record);
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    if (request.method === 'GET') return archiveStateResponse(record);
    assert.equal((await request.json()).expected_archive_updated_at, '2026-10-04T12:00:00Z');
    return new Response(JSON.stringify({ detail: 'Workspace archive state changed. Please refresh before restoring.' }), {
      status: 409, headers: { 'Content-Type': 'application/json' },
    });
  });

  await assert.rejects(manager.restoreRemovedLocalWorkspace(record.id, 'http://runtime.test'), /archive state changed/i);

  assert.deepEqual(values.workspaces, []);
  assert.deepEqual(values.removedWorkspaces, [{ ...record, removedAt: '2026-10-04T12:00:00Z' }]);
});

test('a newer Desktop archive while reading the marker prevents conditional registration altogether', async t => {
  const record = await project(t);
  const { manager, values } = managerForStore(record);
  const newerArchive = { ...record, removedAt: '2026-10-05T12:00:00Z' };
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(new Request(input, init).method, 'GET');
    values.workspaces = [];
    values.removedWorkspaces = [newerArchive];
    return archiveStateResponse(record);
  });

  await assert.rejects(manager.restoreRemovedLocalWorkspace(record.id, 'http://runtime.test'), /superseded|stale/i);

  assert.deepEqual(values.workspaces, []);
  assert.deepEqual(values.removedWorkspaces, [newerArchive]);
  assert.equal(globalThis.fetch.mock.callCount(), 1);
});

test('recycle-bin restore re-registers a missing Runtime record without losing Desktop identity fields', async t => {
  const record = await project(t);
  const { manager, values } = managerForStore(record);
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    if (request.method === 'GET') return Response.json({ detail: 'Workspace not found' }, { status: 404 });
    assert.equal((await request.json()).restore_archived, true);
    return Response.json({ workspace_id: 'ws_bbbbbbbbbbbb' });
  });
  const restored = await manager.restoreRemovedLocalWorkspace(record.id, 'http://runtime.test');
  assert.equal(restored.workspaceId, 'ws_bbbbbbbbbbbb');
  assert.deepEqual(values.removedWorkspaces, []);
  assert.equal(values.workspaces[0].label, record.label);
  assert.equal(values.workspaces[0].createdAt, record.createdAt);
  assert.deepEqual(values.workspaces[0].appearance, record.appearance);
});

test('a failed restore of a project first remembered from a chat link rolls back to one recycle record', async t => {
  const record = await project(t);
  // Remembered from a link, removed before it was ever opened: the recycle
  // record still carries the link's one-shot archive revision.
  const { manager, values } = managerForStore({ ...record, registrationArchiveUpdatedAt: null });
  const recycled = structuredClone(values.removedWorkspaces);
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    if (request.method === 'GET') return archiveStateResponse(record);
    const body = await request.json();
    assert.equal(body.expected_archive_updated_at, '2026-10-04T12:00:00Z', 'Restore uses the current revision');
    return Response.json({ detail: 'Project archive state changed' }, { status: 409 });
  });

  await assert.rejects(manager.restoreRemovedLocalWorkspace(record.id, 'http://runtime.test'));

  assert.deepEqual(values.workspaces, [], 'The rolled-back row must not stay in the sidebar');
  assert.deepEqual(values.removedWorkspaces, recycled);
});

test('opening a link to an already listed project does not persist a future archive precondition', async t => {
  const record = await project(t);
  const { manager, values } = managerForStore(record);
  values.workspaces = [record];
  values.removedWorkspaces = [];
  manager.rememberRuntimeWorkspace({ workspace_id: record.id, workspace_root: record.workspaceRoot,
    workspace_key: record.workspaceKey, workspace_name: record.label, workspace_archived: false,
    archive_updated_at: null, created_at: record.createdAt, updated_at: record.updatedAt }, () => true);
  assert.equal(Object.hasOwn(values.workspaces[0], 'registrationArchiveUpdatedAt'), false);
});

test('a link registration precondition is consumed even after a failed first activation', async t => {
  const record = await project(t);
  const { manager, values } = managerForStore(record);
  values.removedWorkspaces = [];
  manager.rememberRuntimeWorkspace({ workspace_id: record.id, workspace_root: record.workspaceRoot,
    workspace_key: record.workspaceKey, workspace_name: record.label, workspace_archived: false,
    archive_updated_at: null, created_at: record.createdAt, updated_at: record.updatedAt }, () => true);
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const body = await new Request(input, init).json();
    if (++attempts === 1) {
      assert.equal(body.expected_archive_updated_at, null);
      return Response.json({ detail: 'Project archive state changed' }, { status: 409 });
    }
    assert.equal(Object.hasOwn(body, 'expected_archive_updated_at'), false);
    assert.notEqual(body.restore_archived, true);
    return Response.json({ workspace_id: record.id });
  });
  await assert.rejects(manager.activateLocalWorkspace(record.workspaceRoot, 'http://runtime.test'));
  await manager.activateLocalWorkspace(record.workspaceRoot, 'http://runtime.test');
  assert.equal(values.workspaces[0].id, record.id);
});

for (const initiallyArchived of [false, true]) {
  test(`Runtime-created worktree metadata survives first ${initiallyArchived ? 'archive and restore' : 'attachment'} and settings backfill`, async t => {
    const record = await project(t);
    const { manager, values } = managerForStore(record);
    values.removedWorkspaces = [];
    const worktree = { sourceWorkspaceId: 'ws_bbbbbbbbbbbb', sourceWorkspaceRoot: '/source',
      gitCommonDir: '/source/.git', path: record.workspaceRoot, branch: 'feat/topic', baseRef: 'abc123' };
    const metadata = { appearance: record.appearance, worktree };
    const settingsWrites = [];
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const request = new Request(input, init);
      if (request.method === 'GET') return archiveStateResponse(record);
      if (new URL(request.url).pathname.endsWith('/settings')) {
        settingsWrites.push(await request.json());
        return Response.json({});
      }
      return Response.json({ workspace_id: record.id });
    });
    if (initiallyArchived) {
      archiveUnlistedLocalWorkspaceRecord(manager.store, {
        id: record.id, workspaceRoot: record.workspaceRoot, label: record.label,
        archivedAt: '2026-10-04T12:00:00Z', ...metadata,
      });
      await manager.restoreRemovedLocalWorkspace(record.id, 'http://runtime.test');
    } else {
      await manager.activateLocalWorkspace(record.workspaceRoot, 'http://runtime.test', record.label, { initialMetadata: metadata });
    }
    const listed = manager.listLocalWorkspaces()[0];
    const sync = new ProjectSettingsSync(async () => ({ connected: true, runtimeUrl: 'http://runtime.test' }));
    await sync.write(record.id, listed);

    assert.deepEqual(values.workspaces[0].worktree, worktree);
    assert.deepEqual(values.workspaces[0].appearance, record.appearance);
    assert.deepEqual(settingsWrites, [{ label: record.label, appearance: record.appearance }]);
  });
}

test('Runtime metadata cannot replace an existing Desktop project identity or its chosen default appearance', async t => {
  const record = await project(t);
  const original = { ...record };
  delete original.appearance;
  const { manager, values } = managerForStore(record);
  values.workspaces = [original];
  values.removedWorkspaces = [];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ workspace_id: record.id }));

  await manager.activateLocalWorkspace(record.workspaceRoot, 'http://runtime.test', undefined, {
    initialMetadata: { appearance: { icon: 'git-branch', color: 'violet' }, worktree: {
      sourceWorkspaceId: 'ws_bbbbbbbbbbbb', sourceWorkspaceRoot: '/base', gitCommonDir: '/base/.git',
      path: record.workspaceRoot, branch: 'feat/topic', baseRef: 'abc123',
    } },
  });

  assert.equal(values.workspaces[0].label, original.label);
  assert.equal(values.workspaces[0].createdAt, original.createdAt);
  assert.equal(values.workspaces[0].appearance, undefined);
  assert.equal(values.workspaces[0].worktree, undefined);
});

for (const initiallyArchived of [false, true]) {
  test(`Runtime worktree recovery metadata survives Git inspection and ${initiallyArchived ? 'unseen archive recovery' : 'Settings archive/restore'}`, async t => {
    const record = await project(t);
    const { manager, values } = managerForStore(record);
    values.removedWorkspaces = [];
    manager.legacyGitMetadata = new LegacyGitMetadataMigration(manager.store);
    const worktree = { sourceWorkspaceId: 'ws_bbbbbbbbbbbb', sourceWorkspaceRoot: '/source',
      gitCommonDir: '/source/.git', path: record.workspaceRoot, branch: 'feat/topic', baseRef: 'abc123' };
    const requests = [];
    let imports = 0;
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const request = new Request(input, init);
      requests.push({ method: request.method, path: new URL(request.url).pathname });
      if (request.method === 'GET') return archiveStateResponse(record);
      return Response.json({ workspace_id: record.id });
    });
    if (initiallyArchived) {
      archiveUnlistedLocalWorkspaceRecord(manager.store, { id: record.id, workspaceRoot: record.workspaceRoot,
        label: record.label, archivedAt: '2026-10-04T12:00:00Z', appearance: record.appearance, worktree });
      await manager.restoreRemovedLocalWorkspace(record.id, 'http://runtime.test');
    } else {
      await manager.activateLocalWorkspace(record.workspaceRoot, 'http://runtime.test', record.label, {
        initialMetadata: { appearance: record.appearance, worktree },
      });
    }
    const createdAt = values.workspaces[0].createdAt;
    const gitClient = { workspaceId: record.id, runtimeUrl: 'http://runtime.test', adoptWorktreeMetadata: async () => {
      imports += 1;
      return { status: 'already_owned' };
    } };
    await manager.migrateLegacyGitMetadata(gitClient);
    manager.deleteLocalWorkspace(record.id, '2026-10-05T12:00:00Z');
    assert.deepEqual(values.removedWorkspaces[0].worktree, worktree, 'Opening the project must preserve its whole recovery record');
    await manager.restoreRemovedLocalWorkspace(record.id, 'http://runtime.test');
    await manager.migrateLegacyGitMetadata(gitClient);

    assert.deepEqual(values.workspaces[0].worktree, worktree);
    assert.deepEqual(values.workspaces[0].appearance, record.appearance);
    assert.equal(values.workspaces[0].createdAt, createdAt);
    assert.deepEqual(values.removedWorkspaces, []);
    assert.equal(imports, 0, 'Runtime-owned metadata is a recovery cache, never a legacy import or a source of current Git state');
    assert.equal(requests.some(request => request.path.startsWith('/api/manager')), false, 'Settings restoration does not depend on the Coordinator feature');
  });
}
