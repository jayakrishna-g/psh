const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { transformSync } = require('esbuild');
const { QueryClient } = require('@tanstack/react-query');
const { createMemoryHistory } = require('@tanstack/history');

const hook = transformSync(readFileSync(join(__dirname,
  '../src/renderer/src/features/workspace/hooks/use-workspace-restore.ts'), 'utf8'),
  { loader: 'ts', format: 'cjs' }).code;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Run the production hook's effects against real memory history and query
// caches. Only React's mount lifecycle and the asynchronous IPC boundary are
// controlled, so a newer user navigation can be scheduled before IPC returns.
function setup(t, options = {}) {
  const history = createMemoryHistory({ initialEntries: [options.path ?? '/workspace'] });
  const client = new QueryClient();
  t.after(() => client.clear());
  client.setQueryData(['workspaces'], ['before']);
  const calls = [];
  const api = {
    restoreLastActiveWorkspace: async () => { calls.push('restore'); return options.restore ? options.restore() : { status: 'restored', workspaceId: 'source' }; },
    getCurrentFolder: async () => { calls.push('folder'); return options.folder ? options.folder() : null; },
    initWorkspace: async folder => { calls.push(`init:${folder}`); return options.init ? options.init(folder) : { workspaceId: 'source' }; },
  };
  let phase = options.phase ?? 'ready';
  let user = 'qa-user';
  let runtimeUrl = 'http://runtime.test';
  const refs = [];
  const memos = [];
  const states = [];
  const effects = [];
  const layoutEffects = [];
  let refIndex = 0;
  let memoIndex = 0;
  let stateIndex = 0;
  let effectIndex = 0;
  let layoutEffectIndex = 0;
  let pending = [];
  let pendingLayout = [];
  let mounted = true;
  let scheduled = false;
  let spacesReady = true;
  const selection = { sequence: 0 };
  const captureSelection = () => {
    const sequence = selection.sequence;
    const account = user;
    return () => mounted && sequence === selection.sequence && user === account;
  };
  const selectSpace = async () => { throw new Error('No SSH Space is seeded in this fixture'); };
  const navigate = target => {
    const path = target.to.replace('$workspaceId', target.params?.workspaceId ?? '');
    calls.push(`navigate:${path}`);
    history.push(path);
  };
  const router = { history, get state() { return { location: history.location }; } };
  const dependencies = {
    react: {
      useRef: value => refs[refIndex++] ?? (refs[refIndex - 1] = { current: value }),
      useMemo: (factory, deps) => {
        const index = memoIndex++;
        if (!memos[index] || !memos[index].deps.every((value, offset) => Object.is(value, deps[offset]))) {
          memos[index] = { deps, value: factory() };
        }
        return memos[index].value;
      },
      useState: initial => {
        const index = stateIndex++;
        states[index] ??= { value: typeof initial === 'function' ? initial() : initial };
        const set = value => {
          const next = typeof value === 'function' ? value(states[index].value) : value;
          if (Object.is(next, states[index].value)) return;
          states[index].value = next;
          if (!scheduled) {
            scheduled = true;
            queueMicrotask(() => { scheduled = false; if (mounted) render(); });
          }
        };
        return [states[index].value, set];
      },
      useEffect: (effect, deps) => {
        const index = effectIndex++;
        if (effects[index]?.deps.every((value, offset) => Object.is(value, deps[offset]))) return;
        pending.push(() => {
          effects[index]?.cleanup?.();
          effects[index] = { deps, cleanup: effect() };
        });
      },
      useLayoutEffect: (effect, deps) => {
        const index = layoutEffectIndex++;
        if (layoutEffects[index]?.deps.every((value, offset) => Object.is(value, deps[offset]))) return;
        pendingLayout.push(() => {
          layoutEffects[index]?.cleanup?.();
          layoutEffects[index] = { deps, cleanup: effect() };
        });
      },
    },
    '@tanstack/react-router': { useNavigate: () => navigate, useRouter: () => router },
    '@tanstack/react-query': { useQueryClient: () => client },
    '@/lib/rpc': { getElectronAPI: () => api },
    '@/lib/query-keys': { queryKeys: {
      workspaces: () => ['workspaces'], remoteHosts: () => ['remoteHosts'], remoteWorkspaces: () => ['remoteWorkspaces'],
      accountSpaces: user => ['spaces', user],
    } },
    '@/providers/host-state-provider': {
      useAppLifecycle: () => ({ phase, runtimeUrl }), useRuntimeUrl: () => runtimeUrl, useUser: () => ({ id: user }),
    },
    '@/providers/space-provider': { useActiveSpace: () => ({ isReady: spacesReady }) },
    '@/features/spaces/SpaceNavigationProvider': { useSpaceNavigation: () => ({ captureSelection, selectSpace }) },
  };
  const module = { exports: {} };
  vm.runInNewContext(hook, { module, exports: module.exports, console, require: name => {
    assert.ok(dependencies[name], `Unexpected production hook import ${name}`);
    return dependencies[name];
  } });
  const flushPassiveEffects = () => {
    const committed = pending;
    pending = [];
    for (const effect of committed) effect();
  };
  const render = (changes, { deferPassiveEffects = false } = {}) => {
    if (changes?.user && changes.user !== user) spacesReady = false;
    phase = changes?.phase ?? phase;
    user = changes?.user ?? user;
    runtimeUrl = changes?.runtimeUrl ?? runtimeUrl;
    refIndex = 0;
    memoIndex = 0;
    stateIndex = 0;
    effectIndex = 0;
    layoutEffectIndex = 0;
    pending = [];
    pendingLayout = [];
    module.exports.useWorkspaceRestore();
    for (const effect of pendingLayout) effect();
    if (!deferPassiveEffects) flushPassiveEffects();
  };
  const unmount = () => { mounted = false; for (const effect of [...layoutEffects, ...effects]) effect?.cleanup?.(); };
  const replayEffects = () => { unmount(); mounted = true; layoutEffects.length = 0; effects.length = 0; render(); };
  t.after(unmount);
  render();
  // Commit the initial readiness state before the test schedules its user
  // action. Delayed IPC results remain controlled by each deferred promise.
  if (scheduled) { scheduled = false; render(); }
  return { history, calls, client, render, unmount, replayEffects, flushPassiveEffects };
}

const settle = async () => { await new Promise(resolve => setImmediate(resolve)); };

test('initial local restore still opens its project and refreshes Desktop records', async t => {
  const { history, calls, client } = setup(t);
  await settle();
  assert.equal(history.location.pathname, '/workspace/source/chat/new');
  assert.deepEqual(calls, ['restore', 'navigate:/workspace/source/chat/new']);
  assert.equal(client.getQueryState(['workspaces']).isInvalidated, true);
});

test('initial remote restore stays deferred and does not activate a local folder', async t => {
  const { history, calls } = setup(t, { restore: async () => ({ status: 'deferred', workspaceId: 'remote' }) });
  await settle();
  assert.equal(history.location.pathname, '/workspace/remote/chat/new');
  assert.deepEqual(calls, ['restore', 'navigate:/workspace/remote/chat/new']);
});

test('initial legacy folder fallback still activates and opens the stored folder', async t => {
  const { history, calls } = setup(t, { restore: async () => ({ status: 'not_found' }), folder: async () => '/source' });
  await settle();
  assert.equal(history.location.pathname, '/workspace/source/chat/new');
  assert.deepEqual(calls, ['restore', 'folder', 'init:/source', 'navigate:/workspace/source/chat/new']);
});

for (const result of [{ status: 'restored', workspaceId: 'source' }, { status: 'deferred', workspaceId: 'remote' },
  { status: 'failed' }, { status: 'not_found' }]) {
  test(`late ${result.status} restore cannot replace a newer Coordinator navigation`, async t => {
    const response = deferred();
    const { history, calls } = setup(t, { restore: () => response.promise });
    history.push('/manager');
    response.resolve(result);
    await settle();
    assert.equal(history.location.pathname, '/manager');
    assert.deepEqual(calls, ['restore']);
  });
}

test('a startup IPC failure cannot replace a newer Settings navigation', async t => {
  const response = deferred();
  const { history, calls } = setup(t, { restore: () => response.promise });
  history.push('/settings');
  response.reject(new Error('Runtime changed'));
  await settle();
  assert.equal(history.location.pathname, '/settings');
  assert.deepEqual(calls, ['restore']);
});

test('a newer route selected before Runtime readiness prevents startup restore', async t => {
  const { history, calls, render } = setup(t, { phase: 'starting' });
  history.push('/manager');
  render({ phase: 'ready' });
  await settle();
  assert.equal(history.location.pathname, '/manager');
  assert.deepEqual(calls, []);
});

test('returning to the startup path after user navigation still supersedes restoration', async t => {
  const response = deferred();
  const { history, calls } = setup(t, { restore: () => response.promise });
  history.push('/manager');
  history.push('/workspace');
  response.resolve({ status: 'restored', workspaceId: 'source' });
  await settle();
  assert.equal(history.location.pathname, '/workspace');
  assert.deepEqual(calls, ['restore']);
});

test('an explicit initial Settings route owns navigation without restoring a project', async t => {
  const { history, calls } = setup(t, { path: '/settings' });
  await settle();
  assert.equal(history.location.pathname, '/settings');
  assert.deepEqual(calls, []);
});

test('legacy folder discovery cannot activate after a newer user route', async t => {
  const folder = deferred();
  const { history, calls } = setup(t, { restore: async () => ({ status: 'not_found' }), folder: () => folder.promise });
  await settle();
  history.push('/manager');
  folder.resolve('/source');
  await settle();
  assert.equal(history.location.pathname, '/manager');
  assert.deepEqual(calls, ['restore', 'folder']);
});

test('legacy folder activation cannot navigate after a newer user route', async t => {
  const initialized = deferred();
  const { history, calls } = setup(t, { restore: async () => ({ status: 'not_found' }), folder: async () => '/source', init: () => initialized.promise });
  await settle();
  history.push('/settings');
  initialized.resolve({ workspaceId: 'source' });
  await settle();
  assert.equal(history.location.pathname, '/settings');
  assert.deepEqual(calls, ['restore', 'folder', 'init:/source']);
});

for (const scope of [{ user: 'different-user' }, { runtimeUrl: 'http://new-runtime.test' }]) {
  test(`startup restore cannot publish after ${Object.keys(scope)[0]} changes`, async t => {
    const response = deferred();
    const { history, calls, render } = setup(t, { restore: () => response.promise });
    render(scope);
    response.resolve({ status: 'restored', workspaceId: 'source' });
    await settle();
    assert.equal(history.location.pathname, '/workspace');
    assert.deepEqual(calls, ['restore']);
  });
}

test('unmounted startup restore cannot navigate from its delayed IPC result', async t => {
  const response = deferred();
  const { history, calls, unmount } = setup(t, { restore: () => response.promise });
  unmount();
  response.resolve({ status: 'restored', workspaceId: 'source' });
  await settle();
  assert.equal(history.location.pathname, '/workspace');
  assert.deepEqual(calls, ['restore']);
});

for (const scope of [{ user: 'different-user' }, { runtimeUrl: 'http://new-runtime.test' }, { phase: 'starting' }]) {
  test(`startup restore cannot publish after ${Object.keys(scope)[0]} commits before passive effects`, async t => {
    const response = deferred();
    const { history, calls, render, flushPassiveEffects } = setup(t, { restore: () => response.promise });
    await settle();
    render(scope, { deferPassiveEffects: true });
    response.resolve({ status: 'restored', workspaceId: 'source' });
    await settle();
    assert.equal(history.location.pathname, '/workspace');
    assert.deepEqual(calls, ['restore']);
    flushPassiveEffects();
  });
}

test('Strict Mode effect replay preserves one initial restore and its navigation', async t => {
  const response = deferred();
  const { history, calls, replayEffects } = setup(t, { restore: () => response.promise });
  replayEffects();
  response.resolve({ status: 'restored', workspaceId: 'source' });
  await settle();
  assert.equal(history.location.pathname, '/workspace/source/chat/new');
  assert.deepEqual(calls, ['restore', 'navigate:/workspace/source/chat/new']);
});

test('a Runtime lifecycle change supersedes an old restore even after readiness returns', async t => {
  const response = deferred();
  const { history, calls, render } = setup(t, { restore: () => response.promise });
  render({ phase: 'starting' });
  render({ phase: 'ready' });
  response.resolve({ status: 'restored', workspaceId: 'source' });
  await settle();
  assert.equal(history.location.pathname, '/workspace');
  assert.deepEqual(calls, ['restore']);
});
