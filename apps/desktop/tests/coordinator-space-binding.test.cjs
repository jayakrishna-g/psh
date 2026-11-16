const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { QueryClient, QueryClientProvider } = require('@tanstack/react-query');
require('tsx/cjs');

const runtimeUrl = 'http://local.test';
const accountId = 'coordinator-account';
const local = {
  id: 'space_local', name: 'This Mac', icon: 'monitor', color: '#66c2e9', surface: null,
  kind: 'local', isActive: false, status: 'connected', connected: true, runtimeUrl,
  runtimeTransportToken: null, generation: 7, hostId: null, workspaceIds: ['worker-project'],
  lastActiveWorkspaceId: 'worker-project', error: null, failure: null, connection: null,
};
const remote = { ...local, id: 'remote', kind: 'ssh', isActive: true, runtimeUrl: 'http://remote.test', workspaceIds: ['remote-project'], hostId: 'remote-host' };
let host;
const originalLoad = Module._load;
let useStoreLlms, useSpaceQueryTarget, InternalWorkspaceRuntimeContext, spaceQueryIdentity, queryKeys;
try {
  // Only Desktop IPC context is controlled. Run the real hooks, React Query
  // cache and capability validation; the internal workspace is not a project.
  Module._load = function (name, parent, isMain) {
    if (name === '@/providers/host-state-provider') return {
      useUser: () => host.user, getHostStateSnapshot: () => host,
    };
    if (name === '@/providers/space-provider') return {
      useActiveSpace: () => ({ activeSpace: remote, spaces: [local, remote], isReady: true }),
    };
    return originalLoad.call(this, name, parent, isMain);
  };
  ({ useStoreLlms } = require('../src/renderer/src/features/chat/hooks/use-llm-registry.ts'));
  ({ useSpaceQueryTarget } = require('../src/renderer/src/features/spaces/use-space-query-target.ts'));
  ({ InternalWorkspaceRuntimeContext } = require('../src/renderer/src/lib/internal-workspace-runtime-context.ts'));
  ({ spaceQueryIdentity } = require('../src/renderer/src/lib/space-query-cache.ts'));
  ({ queryKeys } = require('../src/renderer/src/lib/query-keys.ts'));
} finally { Module._load = originalLoad; }

function fixture(t) {
  host = { user: { id: accountId }, runtimeStatus: 'ready', runtimeError: null, runtimeUrl };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  t.after(() => client.clear());
  client.setQueryData(queryKeys.accountSpaces(accountId), { activeSpaceId: remote.id, spaces: [local, remote] });
  const identity = spaceQueryIdentity({ scope: { accountId, spaceId: local.id, resource: ['store-llms', false] },
    generation: 7, queryKey: queryKeys.storeLlms(runtimeUrl, accountId, false) });
  client.setQueryData(identity.queryKey, [{ llm_id: 'verified-model', display_name: 'Verified model', supports_reasoning: true, reasoning_levels: ['low', 'high'] }]);
  const binding = { accountId, spaceId: local.id, generation: 7, workspaceId: 'internal-manager', runtimeUrl, isCurrent: () => true };
  function render(value, workspaceId = 'internal-manager', url = runtimeUrl) {
    let observed;
    function Probe() {
      observed = { models: useStoreLlms(url, false, workspaceId), target: useSpaceQueryTarget(url, workspaceId) };
      return null;
    }
    renderToStaticMarkup(React.createElement(QueryClientProvider, { client },
      React.createElement(InternalWorkspaceRuntimeContext.Provider, { value }, React.createElement(Probe))));
    return observed;
  }
  return { client, binding, render };
}

test('verified internal membership can use its local catalog while another Space is active', t => {
  const { binding, render } = fixture(t);
  for (const [value, workspaceId] of [[binding, 'internal-manager'], [null, 'worker-project']]) {
    const { models, target } = render(value, workspaceId);
    assert.equal(models.canUseLlms, true);
    assert.equal(models.canRefreshLlms, true);
    assert.deepEqual(models.verifiedLlms.map(model => model.llm_id), ['verified-model']);
    assert.deepEqual(models.verifiedLlms[0].reasoning_levels, ['low', 'high']);
    assert.equal(target.isCurrent(), true);
  }
});

test('internal model access requires the exact issued account, Space, endpoint, generation and workspace', t => {
  const { binding, render } = fixture(t);
  const invalid = [null, { accountId: 'other' }, { spaceId: 'remote' }, { generation: 6 },
    { runtimeUrl: remote.runtimeUrl }, { workspaceId: 'different-internal' }, { isCurrent: () => false }];
  for (const patch of invalid) {
    const { models, target } = render(patch && { ...binding, ...patch });
    assert.equal(models.canUseLlms, false);
    assert.equal(models.canRefreshLlms, false);
    assert.deepEqual(models.verifiedLlms, []);
    assert.equal(target.isCurrent(), false);
  }
  assert.equal(render(binding, 'internal-manager', remote.runtimeUrl).target.isCurrent(), false);
  assert.equal(render(binding, 'unregistered-project').models.canUseLlms, false, 'A binding never admits other unmapped workspaces');
});

test('an internal query callback rejects a removed Space or replaced Runtime/account before React rerenders', t => {
  const { client, binding, render } = fixture(t);
  const { target } = render(binding);
  const signal = new AbortController().signal;
  for (const spaces of [[], [{ ...local, generation: 8 }], [{ ...local, runtimeUrl: 'http://replacement.test' }], [{ ...local, connected: false }]]) {
    client.setQueryData(queryKeys.accountSpaces(accountId), { activeSpaceId: local.id, spaces });
    assert.equal(target.isCurrent(), false);
    assert.throws(() => target.assertCurrent(signal), /superseded/);
  }
  client.setQueryData(queryKeys.accountSpaces(accountId), { activeSpaceId: local.id, spaces: [local] });
  host = { ...host, user: { id: 'replacement-account' } };
  assert.equal(target.isCurrent(), false);
  assert.throws(() => target.assertCurrent(signal), /superseded/);
});
