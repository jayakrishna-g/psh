import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { WORKSPACE_FILES_UNAVAILABLE } from '../src/shared/filesystem-errors.ts';

const electronAPI: Record<string, unknown> = {};
Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI } });
const { QueryClient, QueryObserver } = await import('@tanstack/react-query');
const { workspaceFileIndexQueryOptions, workspaceDirectoryQueryOptions } = await import(
  '../src/renderer/src/features/files/lib/workspace-files-queries.ts'
);

const loaders = [
  { name: 'index', method: 'fsIndexWorkspace', options: workspaceFileIndexQueryOptions },
  {
    name: 'directory', method: 'fsListChildren',
    options: (workspace: string, url: string | null, visible = true) =>
      workspaceDirectoryQueryOptions(workspace, url, '', visible),
  },
];

for (const loader of loaders) {
  test(`${loader.name} waits for Runtime readiness and stays idle in a hidden conversation`, (t) => {
    let requests = 0;
    electronAPI[loader.method] = async () => { requests++; return {}; };
    const cache = new QueryClient();
    const observer = new QueryObserver(cache, loader.options('workspace', null) as any);
    const unsubscribe = observer.subscribe(() => {});
    t.after(() => { unsubscribe(); cache.clear(); });
    assert.equal(requests, 0, 'no IPC while the workspace has no Runtime endpoint');
    observer.setOptions(loader.options('workspace', 'http://runtime.test', false) as any);
    assert.equal(requests, 0, 'hidden conversations must not start filesystem reads');
    observer.setOptions(loader.options('workspace', 'http://runtime.test', true) as any);
    assert.equal(requests, 1);
  });

  test(`${loader.name} retries against a replacement endpoint after the old request failed`, async (t) => {
    let requests = 0;
    electronAPI[loader.method] = async () => {
      requests++;
      if (requests === 1) throw new Error('Request failed due to a network error');
      return { paths: ['recovered.ts'], entries: [] };
    };
    const cache = new QueryClient();
    const options = (url: string) => ({ ...loader.options('workspace', url), retry: false as const });
    const observer = new QueryObserver(cache, options('http://old.test') as any);
    let failed!: () => void;
    const failure = new Promise<void>((resolve) => { failed = resolve; });
    const unsubscribe = observer.subscribe((result) => { if (result.isError) failed(); });
    t.after(() => { unsubscribe(); cache.clear(); });
    await failure;
    observer.setOptions(options('http://replacement.test') as any);
    assert.equal(requests, 2, 'endpoint changes must trigger a fresh read without remounting');
  });

  test(`${loader.name} keeps cached rows and recovers at the same endpoint without polling healthy reads`, async (t) => {
    // Node 22 MockTimers can resurrect an interval cancelled and replaced
    // inside its callback (QueryObserver updates timers when a fetch starts).
    // Keep real cancellation semantics, accelerating only the recovery cadence.
    const setInterval = globalThis.setInterval;
    t.mock.method(globalThis, 'setInterval', (callback, milliseconds, ...args) =>
      setInterval(callback, milliseconds === 10_000 ? 10 : milliseconds, ...args));
    let requests = 0;
    let online = true;
    const data = { paths: ['cached.ts'], entries: [{ path: 'cached.ts', kind: 'file' }] };
    electronAPI[loader.method] = async () => {
      requests++;
      // Electron serializes custom Error objects to plain Error messages.
      if (!online) throw new Error(`Error invoking remote method 'fs:read': Error: ${WORKSPACE_FILES_UNAVAILABLE}`);
      return data;
    };
    const cache = new QueryClient();
    const options = (visible = true) => ({
      ...loader.options('workspace', 'http://runtime.test', visible), retry: false as const,
    });
    const observer = new QueryObserver(cache, options() as any);
    const unsubscribe = observer.subscribe(() => {});
    t.after(() => { unsubscribe(); cache.clear(); });
    await setImmediate();
    assert.deepEqual(observer.getCurrentResult().data, data);
    online = false;
    await observer.refetch();
    assert.equal(observer.getCurrentResult().isError, true);
    assert.deepEqual(observer.getCurrentResult().data, data, 'a failed refresh must retain the tree');
    const failedRequests = requests;
    observer.setOptions(options(false) as any);
    await delay(40);
    assert.equal(requests, failedRequests, 'hidden panes must not keep retrying');
    observer.setOptions(options() as any);
    await setImmediate();
    const beforeRecovery = requests;
    online = true;
    for (let attempt = 0; attempt < 100 && !observer.getCurrentResult().isSuccess; attempt++) {
      await delay(10);
    }
    assert.equal(requests, beforeRecovery + 1, 'retry after a temporary failure even if the URL did not change');
    assert.equal(observer.getCurrentResult().isSuccess, true);
    await delay(40);
    assert.equal(requests, beforeRecovery + 1, 'stop recovery polling once the read succeeds');
  });
}
