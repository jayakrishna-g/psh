// The Orchestrator's side of following a folded project (#335): the move
// reaches every renderer, the open project is rebound under its new id, and a
// project the user is opening meanwhile is not superseded.
const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') {
    return {
      app: { getVersion: () => '0.0.0-test', getPath: () => '/tmp', getAppPath: () => process.cwd(), isPackaged: false },
      BrowserWindow: class BrowserWindow {},
      shell: { openExternal: async () => {} },
      session: { fromPartition: () => ({ cookies: { remove: async () => {}, set: async () => {} } }) },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
require('tsx/cjs');
const { Orchestrator } = require('../src/main/workspaces/orchestrator.ts');
const { IPC } = require('../src/shared/channels.ts');
Module._load = originalLoad;

const OLD = 'ws_aaaaaaaaaaaa';
const NEW = 'ws_bbbbbbbbbbbb';
const OTHER = 'ws_cccccccccccc';
const RUNTIME = 'http://local.test';

function fakeWindow() {
  const sent = [];
  return {
    sent,
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (channel, payload) => sent.push([channel, payload]) },
  };
}

/** An Orchestrator with only what following a move touches. */
function harness({ activeWorkspaceId = OLD, moves = { [OLD]: NEW } } = {}) {
  const orchestrator = Object.create(Orchestrator.prototype);
  const mainWindow = fakeWindow();
  const petWindow = fakeWindow();
  const activated = [];
  const moveListeners = new Set();
  Object.assign(orchestrator, {
    log: () => {},
    win: mainWindow,
    auxiliaryWindows: new Set([petWindow]),
    updateInstallShutdownInProgress: false,
    movedWorkspaceFollows: new Map(),
    workspaceRuntimeUrls: new Map([[OLD, RUNTIME]]),
    localRuntimeUrl: RUNTIME,
    localWorkspaceReconcile: null,
    localWorkspaceReconcileOwner: null,
    localWorkspaceReconcileAgain: false,
    localRuntimeGeneration: 1,
    isRuntimeTrulyReady: () => true,
    workspaceActivationSequence: 0,
    workspaceActivationsInFlight: 0,
    state: { activeWorkspaceId, user: { id: 'alice' } },
    patchState: async (patch) => { orchestrator.state = { ...orchestrator.state, ...patch }; },
    getWorkspaceRuntimeUrlSnapshot: () => Object.fromEntries(orchestrator.workspaceRuntimeUrls),
    activateWorkspaceNow: async (workspaceId) => {
      activated.push(workspaceId);
      return null;
    },
    ws: {
      // Like WorkspaceManager: the rename announces the move as it writes.
      followMovedLocalWorkspace: async (workspaceId) => {
        const to = moves[workspaceId] ?? null;
        if (to) for (const listener of moveListeners) listener([{ from: workspaceId, to }]);
        return to;
      },
      reconcileLocalWorkspaceIds: async () => {
        const healed = Object.entries(moves).map(([from, to]) => ({ from, to }));
        for (const listener of moveListeners) listener(healed);
        return healed;
      },
      listLocalWorkspaces: () => [{ workspace_id: NEW }],
      onWorkspaceMoves: (listener) => { moveListeners.add(listener); return () => moveListeners.delete(listener); },
    },
  });
  orchestrator.wireWorkspaceMovePublication();
  return { orchestrator, mainWindow, petWindow, activated };
}

const movedEvents = (window) => window.sent.filter(([channel]) => channel === IPC.workspacesMoved).map(([, moves]) => moves);

test('a followed move reaches every app window and rebinds the open project under its new id', async () => {
  const { orchestrator, mainWindow, petWindow, activated } = harness();

  assert.equal(await orchestrator.followMovedWorkspace(OLD), NEW);

  assert.deepEqual(movedEvents(mainWindow), [[{ from: OLD, to: NEW }]]);
  assert.deepEqual(movedEvents(petWindow), [[{ from: OLD, to: NEW }]]);
  assert.deepEqual(activated, [NEW]);
  assert.equal(orchestrator.workspaceRuntimeUrls.get(NEW), RUNTIME);
  assert.equal(orchestrator.workspaceRuntimeUrls.has(OLD), false);
});

test('nothing moved means nothing published and nothing reactivated', async () => {
  const { orchestrator, mainWindow, activated } = harness({ moves: {} });

  assert.equal(await orchestrator.followMovedWorkspace(OLD), null);

  assert.deepEqual(movedEvents(mainWindow), []);
  assert.deepEqual(activated, []);
});

test('a move found while the user is opening a project does not supersede that activation', async () => {
  const { orchestrator, activated } = harness();
  let finishOpening;
  orchestrator.activateWorkspaceNow = async (workspaceId) => {
    activated.push(workspaceId);
    if (workspaceId === OTHER) await new Promise((resolve) => { finishOpening = resolve; });
    return null;
  };

  const opening = orchestrator.activateWorkspace(OTHER);
  await orchestrator.followMovedWorkspace(OLD);
  finishOpening();
  await opening;

  assert.deepEqual(activated, [OTHER], 'the user\'s choice is the only activation');
  assert.equal(orchestrator.workspaceActivationsInFlight, 0);
});

test('the local re-check applies and publishes what it healed', async () => {
  const { orchestrator, mainWindow, activated } = harness({ activeWorkspaceId: OTHER });

  orchestrator.scheduleLocalWorkspaceReconcile(RUNTIME);
  await orchestrator.localWorkspaceReconcile;

  assert.deepEqual(movedEvents(mainWindow), [[{ from: OLD, to: NEW }]]);
  assert.deepEqual(activated, [], 'another project is open; it stays');
});

test('opening a folder counts as a user activation: recovery waits, and earlier activations yield', async () => {
  const { orchestrator, activated } = harness();
  let finishOpening;
  orchestrator.initializeForWorkspaceNow = async () => {
    await new Promise((resolve) => { finishOpening = resolve; });
    return { workspaceId: OTHER };
  };
  const before = orchestrator.workspaceActivationSequence;

  const opening = orchestrator.initializeForWorkspace('/repo/other');
  assert.equal(orchestrator.workspaceActivationSequence, before + 1, 'an activation already in flight will not switch');
  await orchestrator.followMovedWorkspace(OLD);
  finishOpening();
  await opening;

  assert.deepEqual(activated, [], 'recovery did not switch away from the folder being opened');
  assert.equal(orchestrator.workspaceActivationsInFlight, 0);
});

test('a re-check whose runtime was replaced stops writing, and the new runtime gets its own run', async () => {
  const { orchestrator } = harness({ activeWorkspaceId: OTHER });
  const runs = [];
  orchestrator.ws.reconcileLocalWorkspaceIds = (runtimeUrl, _onError, isCurrent) => new Promise((resolve) => {
    runs.push({ runtimeUrl, isCurrent, finish: () => resolve([]) });
  });

  orchestrator.scheduleLocalWorkspaceReconcile(RUNTIME);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].isCurrent(), true);

  // The runtime restarts on another port while the first run is waiting.
  orchestrator.localRuntimeGeneration += 1;
  orchestrator.localRuntimeUrl = 'http://local-2.test';
  orchestrator.scheduleLocalWorkspaceReconcile('http://local-2.test');
  assert.equal(runs.length, 1, 'one run at a time');
  assert.equal(runs[0].isCurrent(), false, 'the old run no longer writes');

  runs[0].finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs.length, 2, 'the new runtime is re-checked once the old run ends');
  assert.equal(runs[1].runtimeUrl, 'http://local-2.test');
  assert.equal(runs[1].isCurrent(), true);
  runs[1].finish();
  await orchestrator.localWorkspaceReconcile;
});

