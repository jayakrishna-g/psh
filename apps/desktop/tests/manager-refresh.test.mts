import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { runtimeJson } from 'cairnly-runtime-bindings/api';
import { createStore } from 'zustand/vanilla';
import * as managerApi from '../src/renderer/src/features/manager/api.ts';

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const store = createStore(() => ({ statusByChatId: {
    'ws_manager\u001fmanager_current': 'streaming',
    'ws_worker\u001fchat_worker': 'streaming',
    'ws_foreign\u001fmanager_other': 'streaming',
  } as Record<string, string> }));
  client.setQueryData(['manager-session', 'http://runtime.test', 'user-a', 'model'], {
    workspace_id: 'ws_manager', chat_id: 'manager_current', workspace_root: '/virtual',
  });
  const keys = [ ['manager-navigation', 'http://runtime.test', 'user-a'], ['workspaces'],
    ['workspaceChats', 'ws_worker'], ['recycleBin', 'projects'], ['recycleBin', 'chats', 'http://runtime.test'] ];
  for (const key of keys) client.setQueryData(key, ['before']);
  return { client, store, keys };
}

async function settle() { await new Promise(resolve => setImmediate(resolve)); }

for (const status of ['done', 'error']) {
  test(`a ${status} Coordinator turn refreshes project, worker chat and recycle-bin lists`, async t => {
    const { client, store, keys } = setup();
    t.after(managerApi.subscribeManagerTurnRefresh(client, 'http://runtime.test', 'user-a', store));

    store.setState(state => ({ statusByChatId: { ...state.statusByChatId, 'ws_manager\u001fmanager_current': status } }));
    await settle();

    for (const key of keys) assert.equal(client.getQueryState(key)?.isInvalidated, true, JSON.stringify(key));
    for (const key of keys) client.setQueryData(key, ['fresh']);
    store.setState(state => ({ statusByChatId: { ...state.statusByChatId } }));
    await settle();
    for (const key of keys) assert.equal(client.getQueryState(key)?.isInvalidated, false, 'Repeated terminal snapshots do not refresh again');
  });
}

test('ordinary worker and other-user terminal snapshots cannot refresh Coordinator navigation', async t => {
  const { client, store, keys } = setup();
  t.after(managerApi.subscribeManagerTurnRefresh(client, 'http://runtime.test', 'user-a', store));

  store.setState(state => ({ statusByChatId: { ...state.statusByChatId,
    'ws_worker\u001fchat_worker': 'done', 'ws_foreign\u001fmanager_other': 'error',
  } }));
  await settle();

  for (const key of keys) assert.equal(client.getQueryState(key)?.isInvalidated, false);
});

test('disposing the Coordinator refresh subscription prevents later list refreshes', async () => {
  const { client, store, keys } = setup();
  const unsubscribe = managerApi.subscribeManagerTurnRefresh(client, 'http://runtime.test', 'user-a', store);
  unsubscribe();
  store.setState(state => ({ statusByChatId: { ...state.statusByChatId, 'ws_manager\u001fmanager_current': 'done' } }));
  await settle();
  for (const key of keys) assert.equal(client.getQueryState(key)?.isInvalidated, false);
});

test('a terminal Coordinator refresh cleans up only open chats currently confirmed archived', async t => {
  const { client, store } = setup();
  const targets = [{ workspaceId: 'ws_worker', chatId: 'archived' }, { workspaceId: 'ws_worker', chatId: 'restored' }];
  const requests: string[] = [];
  const cleaned: typeof targets = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    assert.equal(req.method, 'GET', 'UI cleanup never archives a second time');
    requests.push(new URL(req.url).pathname);
    const chatId = req.url.split('/').at(-1)!;
    return new Response(JSON.stringify({ chat_id: chatId, status: chatId === 'archived' ? 'archived' : 'active' }), {
      headers: { 'Content-Type': 'application/json' },
    });
  });
  t.after(managerApi.subscribeManagerTurnRefresh(client, 'http://runtime.test', 'user-a', store,
    isCurrent => managerApi.refreshOpenChatArchiveState('http://runtime.test', targets,
      target => { cleaned.push(target); }, () => isCurrent()),
  ));

  store.setState(state => ({ statusByChatId: { ...state.statusByChatId, 'ws_manager\u001fmanager_current': 'done' } }));
  await settle();
  await settle();

  assert.deepEqual(cleaned, [targets[0]]);
  assert.deepEqual(requests.sort(), ['/api/workspaces/ws_worker/chats/archived', '/api/workspaces/ws_worker/chats/restored']);
});

test('an archived open-chat response cannot clean up UI after its auth or Runtime scope changes', async t => {
  const target = { workspaceId: 'ws_worker', chatId: 'archived' };
  let current = true;
  let cleaned = false;
  t.mock.method(globalThis, 'fetch', async () => {
    current = false;
    return new Response(JSON.stringify({ chat_id: target.chatId, status: 'archived' }), {
      headers: { 'Content-Type': 'application/json' },
    });
  });

  await managerApi.refreshOpenChatArchiveState('http://runtime.test', [target], () => { cleaned = true; }, () => current);

  assert.equal(cleaned, false);
});

test('confirmed feature enablement supersedes a delayed cold settings read and opens the Coordinator session', async t => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  t.after(() => client.clear());
  let releaseRead!: () => void;
  const readPending = new Promise<void>(resolve => { releaseRead = resolve; });
  t.after(() => releaseRead());
  const calls: string[] = [];
  const runtimeUrl = 'http://cold-runtime.test';
  const settingsKey = ['manager-settings', runtimeUrl, 'user-a'];
  const unrelatedKey = ['manager-settings', runtimeUrl, 'user-b'];
  client.setQueryData(unrelatedKey, { enabled: false });
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    calls.push(`${request.method} ${path}`);
    if (request.method === 'GET') {
      await readPending;
      return Response.json({ enabled: false, llm_id: 'selected-model' });
    }
    if (path === '/api/manager/settings') return Response.json({ enabled: true, llm_id: 'selected-model' });
    assert.equal(path, '/api/manager/session');
    return Response.json({ workspace_id: 'ws_manager', chat_id: 'manager_current', workspace_root: '/virtual' });
  });
  const sessionOptions = {
    queryKey: ['manager-session', runtimeUrl, 'user-a', 'selected-model'],
    queryFn: () => managerApi.openManager(runtimeUrl, 'selected-model', 'edit'),
    enabled: false,
  };
  const session = new QueryObserver(client, sessionOptions);
  t.after(session.subscribe(() => {}));
  const settings = new QueryObserver(client, {
    queryKey: settingsKey, queryFn: () => runtimeJson<managerApi.ManagerSettings>(runtimeUrl, '/api/manager/settings'),
    staleTime: 30_000,
  });
  t.after(settings.subscribe(result => session.setOptions({ ...sessionOptions, enabled: result.data?.enabled === true })));
  await settle();

  await managerApi.synchronizeManagerFeatureSettings(client, runtimeUrl, 'user-a', true, () => true);
  releaseRead();
  await settle();
  await settle();

  assert.equal(client.getQueryData<managerApi.ManagerSettings>(settingsKey)?.enabled, true);
  assert.equal(session.getCurrentResult().data?.chat_id, 'manager_current');
  assert.deepEqual(client.getQueryData(unrelatedKey), { enabled: false });
  assert.deepEqual(calls, ['GET /api/manager/settings', 'PUT /api/manager/settings', 'POST /api/manager/session']);
});

test('feature synchronization cannot publish a confirmed result after its authenticated Runtime scope changes', async t => {
  const client = new QueryClient();
  t.after(() => client.clear());
  const key = ['manager-settings', 'http://runtime.test', 'user-a'];
  client.setQueryData(key, { enabled: false });
  let current = true;
  t.mock.method(globalThis, 'fetch', async () => {
    current = false;
    return Response.json({ enabled: true });
  });

  await managerApi.synchronizeManagerFeatureSettings(client, 'http://runtime.test', 'user-a', true, () => current);

  assert.deepEqual(client.getQueryData(key), { enabled: false });
});

test('committed project navigation cleans the project the user opened before reconciliation finishes', async t => {
  const { client, keys } = setup();
  t.after(() => client.clear());
  let records = [{ id: 'archived-project' }, { id: 'unrelated-project' }];
  let route = '/manager';
  const cleaned: string[] = [];
  const changed = await managerApi.reconcileManagerWorkspacesAndRefresh(client, {
    list: async () => records,
    reconcile: async () => {
      route = '/workspace/archived-project/chat/worker';
      records = [{ id: 'unrelated-project' }];
      return true;
    },
  }, () => true, async workspaceId => {
    cleaned.push(workspaceId);
    if (route.startsWith(`/workspace/${workspaceId}/`)) route = '/workspace/unrelated-project/chat/surviving-worker';
  });

  assert.equal(changed, true);
  assert.deepEqual(cleaned, ['archived-project']);
  assert.equal(route, '/workspace/unrelated-project/chat/surviving-worker');
  for (const key of keys.slice(1)) assert.equal(client.getQueryState(key)?.isInvalidated, true);
});

test('project navigation cannot clean another user session after its scope changes', async t => {
  const { client } = setup();
  t.after(() => client.clear());
  let current = true;
  let cleaned = false;
  let reads = 0;
  await managerApi.reconcileManagerWorkspacesAndRefresh(client, {
    list: async () => { reads += 1; return reads === 1 ? [{ id: 'archived-project' }] : []; },
    reconcile: async () => { current = false; return true; },
  }, () => current, async () => { cleaned = true; });

  assert.equal(cleaned, false);
});

test('a project already reconciled by another window still leaves this window and refreshes its cached sidebar', async t => {
  const { client } = setup();
  t.after(() => client.clear());
  client.setQueryData(['workspaces'], [{ id: 'archived-project' }, { id: 'surviving-project' }]);
  const cleaned: string[] = [];

  await managerApi.reconcileManagerWorkspacesAndRefresh(client, {
    list: async () => [{ id: 'surviving-project' }], reconcile: async () => false,
  }, () => true, async id => { cleaned.push(id); });

  assert.deepEqual(cleaned, ['archived-project']);
  assert.equal(client.getQueryState(['workspaces'])?.isInvalidated, true);
});
