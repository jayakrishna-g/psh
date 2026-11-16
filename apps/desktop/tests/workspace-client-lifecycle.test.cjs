const assert = require('node:assert/strict');
const { after, beforeEach, test } = require('node:test');
const { setup } = require('./fixtures/client-workspace-harness.cjs');

const h = setup();
after(() => h.cleanup());
beforeEach(() => {
  h.requests.length = 0;
  h.ptyKills.length = 0;
  h.statePatches.length = 0;
});

const restoredAt = '2026-10-04T13:00:00Z';
const archivedAgainAt = '2026-10-04T14:00:00Z';

function navigationRuntime(record, { archived, revision, archiveDuringRegistration = false, navigationRevision = restoredAt }) {
  const runtime = { archived, revision };
  h.useHttp(request => {
    if (request.method === 'GET' && request.path === '/api/manager/navigation') {
      return Response.json([{ id: record.id, workspace_root: record.workspaceRoot,
        name: record.label, deleted: false, updated_at: navigationRevision }]);
    }
    if (request.method === 'GET' && request.path === `/api/workspaces/${record.id}/archive-state`) {
      return Response.json({ workspace_id: record.id, archived: runtime.archived, updated_at: runtime.revision });
    }
    assert.equal(request.method, 'POST');
    assert.equal(request.path, '/api/workspaces');
    if (archiveDuringRegistration) Object.assign(runtime, { archived: true, revision: archivedAgainAt });
    if (request.body.expected_archive_updated_at !== runtime.revision) {
      return Response.json({ detail: { code: 'workspace_archive_conflict', message: 'Revision changed' } }, { status: 409 });
    }
    if (runtime.archived && !request.body.restore_archived) {
      return Response.json({ detail: { code: 'workspace_archived', message: 'Explicit restore required' } }, { status: 409 });
    }
    if (request.body.restore_archived) runtime.archived = false;
    return Response.json({ workspace_id: record.id });
  });
  return runtime;
}

for (const archiveDuringRegistration of [false, true]) {
  test(`passive restoration preserves a newer archive ${archiveDuringRegistration ? 'during registration' : 'before replay'}`, async t => {
    const { record, values, orchestrator } = h.desktopFixture({ archived: true });
    const recycled = structuredClone(values.removedWorkspaces);
    const runtime = navigationRuntime(record, {
      archived: !archiveDuringRegistration,
      revision: archiveDuringRegistration ? restoredAt : archivedAgainAt,
      archiveDuringRegistration,
    });
    t.mock.method(console, 'warn', () => {});

    assert.equal(await orchestrator.reconcileManagerWorkspaces(), false);

    assert.equal(runtime.archived, true);
    assert.equal(runtime.revision, archivedAgainAt);
    assert.deepEqual(values.workspaces, []);
    assert.deepEqual(values.removedWorkspaces, recycled);
    assert.deepEqual(h.ptyKills, []);
    assert.deepEqual(h.statePatches, []);
  });
}

test('passive restoration registers the navigation revision without archive authority or changing focus', async () => {
  const { record, values, orchestrator } = h.desktopFixture({ archived: true });
  values.removedWorkspaces[0].appearance = { icon: 'rocket', color: 'teal' };
  values.lastActiveWorkspaceId = 'ws_bbbbbbbbbbbb';
  values.currentFolder = '/other';
  navigationRuntime(record, { archived: false, revision: restoredAt });

  assert.equal(await orchestrator.reconcileManagerWorkspaces(), true);

  const registration = h.requests.find(request => request.method === 'POST');
  assert.equal(registration.body.expected_archive_updated_at, restoredAt);
  assert.equal(registration.body.restore_archived, undefined);
  assert.deepEqual(values.removedWorkspaces, []);
  assert.equal(values.workspaces[0].label, record.label);
  assert.equal(values.workspaces[0].createdAt, record.createdAt);
  assert.deepEqual(values.workspaces[0].appearance, { icon: 'rocket', color: 'teal' });
  assert.equal(values.lastActiveWorkspaceId, 'ws_bbbbbbbbbbbb');
  assert.equal(values.currentFolder, '/other');
});

for (const revision of [null, restoredAt]) {
  test(`passive restoration accepts a later navigation edit with ${revision ?? 'no'} prior archive marker`, async () => {
    const { record, values, orchestrator } = h.desktopFixture({ archived: true });
    navigationRuntime(record, { archived: false, revision, navigationRevision: archivedAgainAt });

    assert.equal(await orchestrator.reconcileManagerWorkspaces(), true);

    const registration = h.requests.find(request => request.method === 'POST');
    assert.equal(registration.body.expected_archive_updated_at, revision);
    assert.equal(registration.body.restore_archived, undefined);
    assert.deepEqual(values.removedWorkspaces, []);
    assert.equal(values.workspaces[0].id, record.id);
  });
}

for (const replacement of ['account', 'runtime endpoint', 'runtime generation', 'record', 'caller scope']) {
  test(`an activation archive error cannot remove a project after ${replacement} replacement`, async () => {
    const { record, values, orchestrator } = h.desktopFixture();
    const { promise: entered, resolve: requestStarted } = Promise.withResolvers();
    const { promise: response, resolve: respond } = Promise.withResolvers();
    h.useHttp(request => {
      assert.equal(request.method, 'POST');
      assert.equal(request.path, '/api/workspaces');
      requestStarted();
      return response;
    });
    let callerCurrent = true;
    const activation = orchestrator.activateLocalFolder(record.workspaceRoot, orchestrator.localRuntimeUrl,
      undefined, replacement === 'caller scope' ? { shouldPersist: () => callerCurrent } : {});
    const rejected = assert.rejects(activation, error => error.code === 'workspace_archived');
    await entered;
    if (replacement === 'account') {
      orchestrator.state.user = { id: 'user-b' };
      orchestrator.authenticatedUserGeneration++;
      values.authenticatedUserId = 'user-b';
    } else if (replacement === 'runtime endpoint') {
      orchestrator.localRuntimeUrl = 'http://replacement.test';
    } else if (replacement === 'runtime generation') {
      orchestrator.localRuntimeGeneration++;
    } else if (replacement === 'caller scope') {
      callerCurrent = false;
    }
    values.workspaces = [replacement === 'record'
      ? { ...record, label: 'Current project', updatedAt: archivedAgainAt }
      : { ...record }];
    const current = structuredClone(values.workspaces);
    respond(Response.json({ detail: { code: 'workspace_archived', message: 'Old activation was archived' } }, { status: 409 }));
    await rejected;

    assert.deepEqual(values.workspaces, current);
    assert.deepEqual(values.removedWorkspaces, []);
    assert.deepEqual(h.ptyKills, []);
    assert.deepEqual(h.statePatches, []);
    assert.equal(orchestrator.workspaceRuntimeUrls.get(record.id), 'http://runtime.test');
  });
}

for (const linked of [false, true]) {
  test(`a current activation still recycles an externally archived ${linked ? 'linked' : 'ordinary'} project`, async () => {
    const { record, values, orchestrator } = h.desktopFixture();
    if (linked) record.registrationArchiveUpdatedAt = null;
    h.useHttp(() => Response.json({ detail: { code: 'workspace_archived', message: 'Archived elsewhere' } }, { status: 409 }));

    await assert.rejects(orchestrator.activateLocalFolder(record.workspaceRoot, orchestrator.localRuntimeUrl),
      error => error.code === 'workspace_archived');

    assert.deepEqual(values.workspaces, []);
    assert.equal(values.removedWorkspaces[0].id, record.id);
    assert.deepEqual(h.ptyKills, [record.id]);
    assert.equal(orchestrator.workspaceRuntimeUrls.has(record.id), false);
  });
}
