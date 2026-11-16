const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

// QueryObserver uses its browser polling path, with IPC as the only I/O boundary.
const electronAPI = {};
Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI } });
const { QueryClient, QueryClientProvider, QueryObserver } = require('@tanstack/react-query');
require('tsx/cjs');

const runtimeUrl = 'http://runtime.test';
const originalLoad = Module._load;
let useGitResource;
try {
  Module._load = function (name, parent, isMain) {
    if (name === '@/providers/host-state-provider') return {
      useRuntimeUrlForWorkspace: () => runtimeUrl,
    };
    return originalLoad.call(this, name, parent, isMain);
  };
  ({ useGitResource } = require('../src/renderer/src/features/git/hooks/use-git-resource.ts'));
} finally { Module._load = originalLoad; }
const { InternalWorkspaceRuntimeContext } = require('../src/renderer/src/lib/internal-workspace-runtime-context.ts');
const binding = {
  workspaceId: 'internal-manager', runtimeUrl, accountId: 'account',
  spaceId: 'space_local', generation: 1, isCurrent: () => true,
};

function observeGit(t, { workspaceId, resource = 'status', internal = null }) {
  const calls = [];
  for (const method of ['gitStatus', 'gitBranches', 'gitlabStatus', 'gitWorktreeList']) {
    electronAPI[method] = async (id) => {
      calls.push({ method, workspaceId: id });
      return { is_repo: true, branch: 'worker-branch', files: [] };
    };
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  function Probe() {
    // ChatShell's first render has no chat metadata yet and enables Git.
    useGitResource(workspaceId, resource, true, 60_000);
    return null;
  }
  renderToStaticMarkup(React.createElement(QueryClientProvider, { client },
    React.createElement(InternalWorkspaceRuntimeContext.Provider, { value: internal }, React.createElement(Probe))));
  const query = client.getQueryCache().find({ queryKey: ['git', workspaceId, resource, runtimeUrl] });
  assert.ok(query);
  // Mount the real options produced by the hook without a native window.
  const observer = new QueryObserver(client, query.options);
  let ready;
  const firstRead = new Promise(resolve => { ready = resolve; });
  const unsubscribe = observer.subscribe(result => { if (result.isSuccess) ready(); });
  t.after(() => { unsubscribe(); client.clear(); });
  return { calls, observer, firstRead };
}

for (const resource of ['status', 'branches', 'gitlabStatus', 'worktrees']) {
  test(`Coordinator's internal workspace never starts or polls Git ${resource} before chat hydration`, t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const { calls, observer } = observeGit(t, { workspaceId: 'internal-manager', resource, internal: binding });
    t.mock.timers.tick(120_000);
    assert.deepEqual(calls, []);
    assert.equal(observer.getCurrentResult().fetchStatus, 'idle');
  });
}

for (const internal of [null, binding]) {
  test(`normal worker Git reads and polling survive ${internal ? 'inside' : 'outside'} Coordinator context`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const { calls, observer, firstRead } = observeGit(t, { workspaceId: 'worker-project', internal });
    await firstRead;
    assert.equal(observer.getCurrentResult().data.branch, 'worker-branch');
    assert.deepEqual(calls, [{ method: 'gitStatus', workspaceId: 'worker-project' }]);
    t.mock.timers.tick(60_000);
    assert.deepEqual(calls, [
      { method: 'gitStatus', workspaceId: 'worker-project' },
      { method: 'gitStatus', workspaceId: 'worker-project' },
    ]);
  });
}
