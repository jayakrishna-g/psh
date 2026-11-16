import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveExistingMrChat } from '../src/renderer/src/features/mr-hub/lib/mr-chat-lookup.ts';

test('MR chat discovery reads only its verified workspace and does not retain an unscoped hit', async t => {
  const requests: string[] = [];
  const mr = { project_id: 5, iid: 1 } as any;
  const row = (chat_id: string, iid: number, updated_at: string) => ({ chat_id, title: `MR !${iid}: Fix`, updated_at, status: 'idle', is_pinned: false, metadata: {}, extra: {}, composer_preferences: {}, model: null, tool_count: 0, local_tools: [], warnings: [] });
  const fetch = t.mock.method(globalThis, 'fetch', async (input: Request) => {
    requests.push(input.url);
    return Response.json([row('old', 1, '2026-09-01'), row('other-mr', 2, '2026-09-25'), row('latest', 1, '2026-09-20')]);
  });
  assert.deepEqual(await resolveExistingMrChat('http://lookup.test', mr, 'verified-workspace', '/checkout', 'host'), {
    workspaceId: 'verified-workspace', chatId: 'latest', checkoutPath: '/checkout', hostId: 'host',
  });
  assert.deepEqual(requests, ['http://lookup.test/api/workspaces/verified-workspace/chats?limit=30']);
  fetch.mock.mockImplementation(async () => Response.json([]));
  assert.equal(await resolveExistingMrChat('http://lookup.test', mr, 'verified-workspace', '/checkout', 'host'), null, 'A previous result cannot substitute for this caller verified read');
});

test('an uncertain MR chat lookup is an error, not proof that creating a new chat is safe', async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async () => { await gate; return Response.json([]); });
  try {
    await assert.rejects(resolveExistingMrChat('http://lookup.test', { iid: 1 } as any, 'verified-workspace', '/checkout', null, { networkTimeoutMs: 10 }), /lookup timed out/);
  } finally {
    release();
  }
});

test('a slow SSH chat inventory remains usable beyond the former 2.5 second deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async () => { await gate; return Response.json([]); });
  const discovery = resolveExistingMrChat('http://lookup.test', { iid: 1 } as any, 'verified-workspace', '/checkout');
  const result = discovery.then(value => ({ value }), error => ({ error }));
  t.mock.timers.tick(3_000);
  release();
  assert.deepEqual(await result, { value: null });
});
