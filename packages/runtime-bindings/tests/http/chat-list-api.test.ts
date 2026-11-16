import assert from 'node:assert/strict';
import test from 'node:test';

import { listAllChats } from '../../src/runtime-api/api.js';

async function withFetch<T>(
  respond: (url: URL) => unknown,
  run: (urls: URL[]) => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const urls: URL[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    urls.push(url);
    return new Response(JSON.stringify(respond(url)), { status: 200 });
  }) as typeof fetch;
  try {
    return await run(urls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('listAllChats asks for one page across the given workspaces', async () => {
  await withFetch(
    () => [
      { chat_id: 'c1', title: 'One', is_pinned: true, workspace_id: 'ws_a' },
      { chat_id: 'c2', title: null, workspace_id: 'ws_b' },
    ],
    async (urls) => {
      const chats = await listAllChats('http://127.0.0.1:7777', {
        workspaceIds: ['ws_a', 'ws_b'],
        sort: 'name',
        limit: 40,
        offset: 20,
      });

      assert.equal(urls.length, 1);
      assert.equal(urls[0].pathname, '/api/chats');
      assert.deepEqual(urls[0].searchParams.getAll('workspace_id'), ['ws_a', 'ws_b']);
      assert.equal(urls[0].searchParams.get('sort'), 'name');
      assert.equal(urls[0].searchParams.get('limit'), '40');
      assert.equal(urls[0].searchParams.get('offset'), '20');
      assert.deepEqual(
        chats.map((chat) => [chat.chat_id, chat.workspace_id, chat.is_pinned, chat.title]),
        [['c1', 'ws_a', true, 'One'], ['c2', 'ws_b', false, null]],
      );
    },
  );
});

test('listAllChats with no workspaces asks nothing and lists nothing', async () => {
  await withFetch(
    () => [{ chat_id: 'stray', workspace_id: 'ws_forgotten' }],
    async (urls) => {
      assert.deepEqual(await listAllChats('http://127.0.0.1:7777', { workspaceIds: [] }), []);
      assert.equal(urls.length, 0);
    },
  );
});

test('the recycle bin lists, restores and deletes archived chats', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ method: string; url: URL; body: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const text = request.method === 'GET' ? '' : await request.text();
    requests.push({ method: request.method, url, body: text ? JSON.parse(text) : null });
    if (url.pathname === '/api/chats/archived') {
      return new Response(JSON.stringify([{ chat_id: 'c1', status: 'archived', workspace_id: 'ws_a' }]));
    }
    if (url.pathname.endsWith('/restore')) {
      return new Response(JSON.stringify({ chat_id: 'c1', status: 'active', workspace_id: 'ws_a' }));
    }
    if (url.pathname === '/api/chats/archived/purge') return new Response(JSON.stringify({ purged: 3 }));
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  try {
    const { listArchivedChats, purgeArchivedChats, purgeChat, restoreChat } = await import(
      '../../src/runtime-api/api.js'
    );
    const runtime = 'http://127.0.0.1:7777';

    const binned = await listArchivedChats(runtime, { workspaceIds: ['ws_a', 'ws_b'], limit: 50 });
    const restored = await restoreChat(runtime, 'ws_a', 'c1');
    await purgeChat(runtime, 'ws_a', 'c2');
    const purged = await purgeArchivedChats(runtime, { workspaceIds: ['ws_a'] });

    assert.deepEqual(binned.map((chat) => [chat.chat_id, chat.status, chat.workspace_id]), [['c1', 'archived', 'ws_a']]);
    assert.equal(restored.status, 'active');
    assert.equal(purged, 3);
    assert.deepEqual(
      requests.map(({ method, url }) => `${method} ${url.pathname}${url.search}`),
      [
        'GET /api/chats/archived?workspace_id=ws_a&workspace_id=ws_b&limit=50',
        'POST /api/workspaces/ws_a/chats/c1/restore',
        'POST /api/workspaces/ws_a/chats/c2/purge',
        'POST /api/chats/archived/purge',
      ],
    );
    assert.deepEqual(requests[3].body, { workspace_ids: ['ws_a'] });
    // Nothing to look in, or nothing to empty, asks nothing.
    assert.deepEqual(await listArchivedChats(runtime, { workspaceIds: [] }), []);
    assert.equal(await purgeArchivedChats(runtime, { workspaceIds: [] }), 0);
    assert.equal(requests.length, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
