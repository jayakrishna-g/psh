import assert from 'node:assert/strict';
import test from 'node:test';
import * as indexed from '../src/renderer/src/features/command-palette/lib/indexed-chat-search.ts';

test('indexed palette search groups only explicitly bound local and connected SSH workspaces', () => {
  const sources = indexed.chatSearchSources(
    [{ id: 'local', label: 'Local' }, { id: 'unbound', label: 'Hidden' }],
    [{ connected: true, workspaces: [{ id: 'remote', label: 'Remote' }] },
     { connected: false, workspaces: [{ id: 'offline', label: 'Offline' }] }],
    { local: 'http://local', remote: 'http://ssh', offline: 'http://old-tunnel' },
  );
  assert.deepEqual(sources, [
    { runtimeUrl: 'http://local', workspaceIds: ['local'] },
    { runtimeUrl: 'http://ssh', workspaceIds: ['remote'] },
  ]);
});

test('content matches join fuzzy title matches without duplicate or unlisted chats', () => {
  const titles = [{ workspaceId: 'ws', chatId: 'title', title: 'API', workspaceLabel: 'Project', current: false }];
  const result = indexed.mergeChatSearchResults(titles, [
    { workspace_id: 'ws', chat_id: 'title', title: 'API' },
    { workspace_id: 'ws', chat_id: 'content', title: 'Review' },
    { workspace_id: 'hidden', chat_id: 'foreign', title: 'Secret' },
  ], new Map([['ws', 'Project']]), { workspaceId: 'ws', chatId: 'content' }, 'Untitled', 50);
  assert.deepEqual(result.map(row => [row.chatId, row.workspaceLabel, row.current]), [
    ['title', 'Project', false], ['content', 'Project', true],
  ]);
});

test('palette searches transcripts through the shared Runtime route with project filters', async t => {
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.equal(url.pathname, '/api/chats/search');
    assert.equal(url.searchParams.get('q'), 'zebra');
    assert.deepEqual(url.searchParams.getAll('workspace_id'), ['ws-a', 'ws-b']);
    return new Response(JSON.stringify([{ chat_id: 'content', workspace_id: 'ws-a', title: 'API' }]), {
      headers: { 'Content-Type': 'application/json', 'X-Cairnly-Index-Pending': '3' },
    });
  });
  const page = await indexed.fetchIndexedChats('http://runtime.test', ['ws-a', 'ws-b'], 'zebra');
  assert.deepEqual(page, { hits: [{ chat_id: 'content', workspace_id: 'ws-a', title: 'API' }], pending: 3 });
});

test('a Runtime without index coverage reports final palette results', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
  assert.deepEqual(await indexed.fetchIndexedChats('http://runtime.test', ['ws-a'], 'zebra'), { hits: [], pending: 0 });
});
