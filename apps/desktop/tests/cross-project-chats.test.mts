import assert from 'node:assert/strict';
import test from 'node:test';

const { fetchCrossProjectChats } = await import(
  '../src/renderer/src/features/workspace/lib/fetch-workspace-chats.ts'
);

const RUNTIME = 'http://127.0.0.1:7777';

/** Answer each runtime request from `routes`, by path; anything else is a 404. */
async function withRuntime<T>(
  routes: Record<string, unknown>,
  run: (requests: URL[]) => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const requests: URL[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    requests.push(url);
    if (url.pathname in routes) {
      return new Response(JSON.stringify(routes[url.pathname]), { status: 200 });
    }
    return new Response(JSON.stringify({ detail: 'Not Found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    return await run(requests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('one request asks the runtime for its projects\' chats across projects', async () => {
  await withRuntime({
    '/api/chats': [
      { chat_id: 'pinned', title: 'Pinned', is_pinned: true, workspace_id: 'ws_b' },
      { chat_id: 'latest', title: 'Latest', workspace_id: 'ws_a' },
    ],
  }, async (requests) => {
    const page = await fetchCrossProjectChats(RUNTIME, ['ws_a', 'ws_b'], 2, 'created');

    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].searchParams.getAll('workspace_id'), ['ws_a', 'ws_b']);
    assert.equal(requests[0].searchParams.get('sort'), 'created');
    assert.equal(requests[0].searchParams.get('limit'), '2');
    assert.deepEqual(
      page.chats.map((chat) => [chat.chat_id, chat.workspace_id, chat.is_pinned]),
      [['pinned', 'ws_b', true], ['latest', 'ws_a', false]],
    );
    // A full page may have more behind it.
    assert.equal(page.hasMore, true);
  });
});

test('a runtime from before the cross-project route falls back to each project\'s list', async () => {
  await withRuntime({
    '/api/workspaces/ws_a/chats/pinned': [{ chat_id: 'a-pinned', title: 'A pinned', is_pinned: true }],
    '/api/workspaces/ws_a/chats': [
      { chat_id: 'a-pinned', title: 'A pinned', is_pinned: true },
      { chat_id: 'a-1', title: 'A one' },
    ],
    '/api/workspaces/ws_b/chats/pinned': [],
    '/api/workspaces/ws_b/chats': [{ chat_id: 'b-1', title: 'B one' }, { chat_id: 'b-2', title: 'B two' }],
  }, async (requests) => {
    const page = await fetchCrossProjectChats(RUNTIME, ['ws_a', 'ws_b'], 2, 'recent');

    assert.equal(requests[0].pathname, '/api/chats');
    assert.deepEqual(
      page.chats.map((chat) => [chat.chat_id, chat.workspace_id, chat.is_pinned]),
      [['a-pinned', 'ws_a', true], ['a-1', 'ws_a', false], ['b-1', 'ws_b', false], ['b-2', 'ws_b', false]],
    );
    // ws_a sent a full page, so there may be older chats.
    assert.equal(page.hasMore, true);
  });
});

test('other runtime errors are not mistaken for an older runtime', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(
    JSON.stringify({ code: 'internal_error', message: 'boom', request_id: 'req_1' }),
    { status: 500, headers: { 'Content-Type': 'application/json' } },
  )) as typeof fetch;
  try {
    await assert.rejects(
      fetchCrossProjectChats(RUNTIME, ['ws_a'], 5, 'recent'),
      (error: unknown) => (error as { status?: number }).status === 500,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
