import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getCustomization,
  updateCustomization,
} from '../../src/runtime-api/api.js';

test('getCustomization reads user settings from the selected runtime', async () => {
  const originalFetch = globalThis.fetch;
  let requested = null as Request | null;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requested = input instanceof Request ? input : new Request(input, init);
    return new Response(JSON.stringify({
      tone: 'default',
      custom_instructions: '',
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const result = await getCustomization('http://127.0.0.1:7777');

    assert.equal(requested?.url, 'http://127.0.0.1:7777/api/customization');
    assert.equal(requested?.method, 'GET');
    assert.deepEqual(result, { tone: 'default', custom_instructions: '' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('updateCustomization replaces user settings on the selected runtime', async () => {
  const originalFetch = globalThis.fetch;
  let requested = null as Request | null;
  let requestedBody: unknown = null;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requested = input instanceof Request ? input : new Request(input, init);
    requestedBody = await requested.clone().json();
    return new Response(JSON.stringify({
      tone: 'concise',
      custom_instructions: 'Prefer direct answers.',
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const result = await updateCustomization('http://127.0.0.1:8888', {
      tone: 'concise',
      custom_instructions: 'Prefer direct answers.',
    });

    assert.equal(requested?.url, 'http://127.0.0.1:8888/api/customization');
    assert.equal(requested?.method, 'PUT');
    assert.deepEqual(requestedBody, {
      tone: 'concise',
      custom_instructions: 'Prefer direct answers.',
    });
    assert.deepEqual(result, {
      tone: 'concise',
      custom_instructions: 'Prefer direct answers.',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
