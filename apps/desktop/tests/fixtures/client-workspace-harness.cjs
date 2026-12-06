'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

// Adapted from the CR-005/006/013 actual-method review reproductions. Only
// process, UI, storage and HTTP boundaries are synthetic; client methods and
// runtime-bindings imports always execute this checkout's source.
function setup() {
  const repo = path.resolve(__dirname, '../../../..');
  const stack = repo;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mr770-synthetic-'));
  const syntheticRoot = path.join(scratch, 'project');
  fs.mkdirSync(syntheticRoot);
  const repoRequire = Module.createRequire(path.join(stack, 'package.json'));
  const packageFile = path.join(stack, 'packages/runtime-bindings/package.json');
  const bindingsPackage = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
  const ptyKills = [];
  const requests = [];
  const statePatches = [];
  const forbidden = label => () => { throw new Error('Unexpected external side effect: ' + label); };

  // Network is forbidden unless a script supplies its explicit HTTP fixture.
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('No synthetic Runtime HTTP handler installed.'); };
  const electron = {
    app: { getVersion: () => '0.0.0-review', getPath: () => scratch,
      getAppPath: () => stack, isPackaged: false },
    BrowserWindow: class {},
    shell: { openExternal: forbidden('openExternal') },
    session: { fromPartition: forbidden('Electron session') },
  };
  const log = { info() {}, warn() {}, error() {}, debug() {}, verbose() {}, log() {} };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electron;
    if (request === 'vscode') return {};
    if (request === 'electron-store') return class { constructor() { throw new Error('Disk store construction is forbidden.'); } };
    if (request === 'electron-log/main.js' || request === 'electron-log') return log;
    if (/\/(?:pty\/pty-manager|net\/desktop-fetch)\.(?:js|ts)$/.test(request)) {
      if (request.includes('pty-manager')) return { ptyManager: { killWorkspace: id => ptyKills.push(id) } };
      return { desktopHttp: new Proxy({}, { get: (_object, property) => forbidden('desktopHttp.' + String(property)) }) };
    }
    if (request === 'cairnly-runtime-bindings' || request.startsWith('cairnly-runtime-bindings/')) {
      const key = request === 'cairnly-runtime-bindings' ? '.' : './' + request.slice('cairnly-runtime-bindings/'.length);
      const entry = bindingsPackage.exports[key];
      const exported = typeof entry === 'string' ? entry : entry?.default;
      assert.ok(exported?.startsWith('./dist/') && exported.endsWith('.js'), 'Unexpected bindings export: ' + key);
      const source = path.join(stack, 'packages', 'runtime-bindings', exported.replace('./dist/', 'src/').replace(/\.js$/, '.ts'));
      assert.ok(fs.existsSync(source), 'Missing source for ' + request + ': ' + source);
      return originalLoad.call(this, source, parent, isMain);
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  repoRequire('tsx/cjs');

  function sourceImport(relative) {
    const absolute = path.join(repo, relative);
    return repoRequire(absolute);
  }

  function useHttp(handler) {
    const { configureRuntimeFetch } = sourceImport('packages/runtime-bindings/src/core/http.ts');
    const fixtureFetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(url.origin, 'http://runtime.test', 'Only the synthetic Runtime is permitted.');
      const raw = await request.text();
      const recorded = { method: request.method, path: url.pathname, body: raw ? JSON.parse(raw) : null };
      requests.push(recorded);
      return handler(recorded);
    };
    globalThis.fetch = fixtureFetch;
    configureRuntimeFetch(fixtureFetch);
  }

  function desktopFixture({ archived = false } = {}) {
    const { WorkspaceManager } = sourceImport('apps/desktop/src/main/workspaces/workspace-manager.ts');
    const { Orchestrator } = sourceImport('apps/desktop/src/main/workspaces/orchestrator.ts');
    const record = { id: 'ws_aaaaaaaaaaaa', kind: 'local', workspaceRoot: syntheticRoot,
      workspaceKey: 'local://' + encodeURIComponent(syntheticRoot), label: 'Synthetic review project',
      createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-04T11:00:00Z' };
    const values = { workspaces: archived ? [] : [record],
      removedWorkspaces: archived ? [{ ...record, removedAt: '2026-10-04T12:00:00Z' }] : [],
      chatIds: {}, authenticatedUserId: 'user-a', lastActiveWorkspaceId: null, currentFolder: null };
    const store = { get: key => values[key], set: (key, value) => { values[key] = value; } };
    // Avoid process/bootstrap, disk storage, auth, and watcher constructors.
    // Persistence/navigation methods themselves remain the real source methods.
    const manager = Object.create(WorkspaceManager.prototype);
    manager.store = store;
    const orchestrator = Object.create(Orchestrator.prototype);
    Object.assign(orchestrator, { ws: manager, store, localRuntimeUrl: 'http://runtime.test',
      localRuntimeGeneration: 1, authenticatedUserGeneration: 1, authenticatedSessionGeneration: 1,
      workspaceRuntimeUrls: new Map([[record.id, 'http://runtime.test']]),
      managerNavigationFlight: null, managerNavigationFailures: new Set(),
      state: { user: { id: 'user-a' }, activeWorkspaceId: null, runtimeStatus: 'ready', runtimeUrl: 'http://runtime.test' } });
    // Suppress renderer/window notifications only; capture their state patches.
    orchestrator.patchState = async patch => {
      statePatches.push(patch);
      orchestrator.state = { ...orchestrator.state, ...patch };
    };
    return { record, values, store, manager, orchestrator };
  }

  function cleanup() {
    sourceImport('packages/runtime-bindings/src/core/http.ts').configureRuntimeFetch(undefined);
    globalThis.fetch = previousFetch;
    Module._load = originalLoad;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return { assert, repo, syntheticRoot, sourceImport, useHttp, desktopFixture, cleanup, requests, ptyKills, statePatches };
}

module.exports = { setup };
