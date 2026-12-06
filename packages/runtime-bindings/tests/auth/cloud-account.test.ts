import test from 'node:test';
import assert from 'node:assert/strict';

import {
  fetchCloudAccount,
  fetchLocalProfile,
  localProfileToUser,
  updateLocalProfile,
} from '../../src/runtime-api/api.js';

const RUNTIME_URL = 'http://127.0.0.1:7781';

async function withRuntime<T>(
  handle: (request: Request) => Response | Promise<Response>,
  run: (requests: Array<{ method: string; path: string; body: unknown }>) => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const text = await request.clone().text();
    requests.push({ method: request.method, path: new URL(request.url).pathname, body: text ? JSON.parse(text) : null });
    return await handle(request);
  }) as typeof fetch;
  try {
    return await run(requests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

test('a build without Cairnly Cloud reports the cloud as not configured, not as an error', async () => {
  const status = await withRuntime(
    () => json({ code: 'service_unavailable', message: 'Sign-in is not configured', request_id: 'r' }, 503),
    () => fetchCloudAccount(RUNTIME_URL),
  );
  assert.deepEqual(status, { configured: false, user: null });
});

test('a cloud 401 means configured but not connected', async () => {
  const status = await withRuntime(
    () => json({ code: 'unauthorized', message: 'Not authenticated', request_id: 'r' }, 401),
    () => fetchCloudAccount(RUNTIME_URL),
  );
  assert.deepEqual(status, { configured: true, user: null });
});

test('a connected cloud account is returned as the cloud user', async () => {
  const status = await withRuntime(
    () => json({ id: 'cloud-1', email: 'ada@example.com' }),
    () => fetchCloudAccount(RUNTIME_URL),
  );
  assert.deepEqual(status, { configured: true, user: { id: 'cloud-1', email: 'ada@example.com' } });
});

test('the local profile is read and updated through /api/profile', async () => {
  await withRuntime(
    (request) => request.method === 'PATCH'
      ? json({ id: 'ada', display_name: 'Ada L.', email: null, avatar_url: null })
      : json({ id: 'ada', display_name: 'ada', email: null, avatar_url: null }),
    async (requests) => {
      const profile = await fetchLocalProfile(RUNTIME_URL);
      assert.equal(profile.id, 'ada');
      const updated = await updateLocalProfile(RUNTIME_URL, { display_name: 'Ada L.' });
      assert.equal(updated.display_name, 'Ada L.');
      assert.deepEqual(requests.map(({ method, path }) => `${method} ${path}`), ['GET /api/profile', 'PATCH /api/profile']);
      assert.deepEqual(requests[1]?.body, { display_name: 'Ada L.' });
    },
  );
});

test('the local profile maps onto the user shape clients already consume', () => {
  assert.deepEqual(localProfileToUser({ id: 'ada', display_name: 'Ada', email: null, avatar_url: 'file:///a.png' }), {
    id: 'ada',
    username: 'Ada',
    name: 'Ada',
    display_name: 'Ada',
    email: null,
    avatar_url: 'file:///a.png',
  });
});
