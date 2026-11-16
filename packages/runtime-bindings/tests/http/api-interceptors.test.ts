import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RuntimeError,
  addRuntimeInterceptor,
  runtimeJson,
} from '../../src/runtime-api/api.js';

test('runtimeJson does not notify interceptors for expected whoami 401 probes', async () => {
  const originalFetch = globalThis.fetch;
  const seenErrors: RuntimeError[] = [];
  const unsubscribe = addRuntimeInterceptor({
    onError(error) {
      seenErrors.push(error);
    },
  });
  globalThis.fetch = (async () => new Response(JSON.stringify({
    code: 'unauthenticated',
    message: 'Not authenticated',
    request_id: 'req_test',
  }), { status: 401, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;

  try {
    await assert.rejects(
      runtimeJson<unknown>('http://127.0.0.1:7777', '/api/auth/whoami'),
      (error) => error instanceof RuntimeError && error.status === 401,
    );
    assert.equal(seenErrors.length, 0);
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }
});

test('runtimeJson notifies interceptors for non-probe 401 responses', async () => {
  const originalFetch = globalThis.fetch;
  const seenErrors: RuntimeError[] = [];
  const unsubscribe = addRuntimeInterceptor({
    onError(error) {
      seenErrors.push(error);
    },
  });
  globalThis.fetch = (async () => new Response(JSON.stringify({
    code: 'unauthenticated',
    message: 'Not authenticated',
    request_id: 'req_test',
  }), { status: 401, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;

  try {
    await assert.rejects(
      runtimeJson<unknown>('http://127.0.0.1:7777', '/api/workspaces/ws_123/chats'),
      (error) => error instanceof RuntimeError && error.status === 401,
    );
    assert.equal(seenErrors.length, 1);
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }
});