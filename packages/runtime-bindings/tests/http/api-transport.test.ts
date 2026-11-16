import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RuntimeError,
  addRuntimeInterceptor,
  disposeWorkspace,
  fetchMcpAppResource,
  fetchStoreLlms,
  fetchWhoami,
  isVersionIncompatibleError,
  runtimeJson,
  updateLlmProvider,
  updateLlmProviderModel,
} from '../../src/runtime-api/api.js';
import {
  configureRuntimeAuthToken,
  runtimeAuthTokenForUrl,
  runtimeSocketAuth,
} from '../../src/core/runtime-auth.js';
import { RuntimeManager } from '../../src/runtime-api/runtime-manager.js';

test('disposeWorkspace sends force consent and returns active-agent confirmation', async () => {
  const originalFetch = globalThis.fetch;
  let requestBody: unknown;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requestBody = await request.clone().json();
    return new Response(JSON.stringify({
      status: 'requires_confirmation',
      reason: 'active_agents',
      active_agent_count: 2,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const result = await disposeWorkspace(
      'http://127.0.0.1:7777',
      'ws_123',
      { force: false },
    );
    assert.deepEqual(result, {
      status: 'requires_confirmation',
      reason: 'active_agents',
      active_agent_count: 2,
    });
    assert.deepEqual(requestBody, { force: false });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runtimeJson treats 204 No Content as a successful empty response', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  try {
    await runtimeJson<unknown>('http://127.0.0.1:7777', '/api/workspaces/ws_123', {
      method: 'DELETE',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(calls, ['http://127.0.0.1:7777/api/workspaces/ws_123']);
});

test('runtime auth tokens are scoped independently by normalized runtime URL', async () => {
  const originalFetch = globalThis.fetch;
  const authorizations: Array<string | null> = [];
  configureRuntimeAuthToken('local-token');
  configureRuntimeAuthToken('remote-one-token', 'http://127.0.0.1:7101/');
  configureRuntimeAuthToken('remote-two-token', 'http://127.0.0.1:7102');
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    authorizations.push(request.headers.get('Authorization'));
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  try {
    await runtimeJson('http://127.0.0.1:7101', '/health');
    await runtimeJson('http://127.0.0.1:7102/', '/health');
    assert.equal(runtimeAuthTokenForUrl('http://127.0.0.1:7101'), 'remote-one-token');
    assert.equal(runtimeAuthTokenForUrl('http://127.0.0.1:7102'), 'remote-two-token');
    assert.deepEqual(runtimeSocketAuth('http://127.0.0.1:7101/'), {
      token: 'remote-one-token',
    });
    assert.deepEqual(runtimeSocketAuth('http://127.0.0.1:7102'), {
      token: 'remote-two-token',
    });
    configureRuntimeAuthToken(null, 'http://127.0.0.1:7101/');
    assert.equal(runtimeAuthTokenForUrl('http://127.0.0.1:7101'), null);
    assert.equal(runtimeAuthTokenForUrl('http://127.0.0.1:7102'), 'remote-two-token');
    assert.equal(runtimeAuthTokenForUrl('http://127.0.0.1:7999'), null);
    assert.equal(runtimeAuthTokenForUrl(), 'local-token');
  } finally {
    configureRuntimeAuthToken(null, 'http://127.0.0.1:7101');
    configureRuntimeAuthToken(null, 'http://127.0.0.1:7102');
    configureRuntimeAuthToken(null);
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(authorizations, [
    'Bearer remote-one-token',
    'Bearer remote-two-token',
  ]);
});

test('runtime manager rotates the local URL credential without retaining the old endpoint', () => {
  const manager = new RuntimeManager({} as never);
  const auth = manager as unknown as {
    configureRuntimeAuth(runtimeUrl: string, authToken: string | null): void;
  };

  auth.configureRuntimeAuth('http://127.0.0.1:7201/', 'first-token');
  assert.equal(runtimeAuthTokenForUrl('http://127.0.0.1:7201'), 'first-token');
  auth.configureRuntimeAuth('http://127.0.0.1:7202', 'second-token');
  assert.equal(runtimeAuthTokenForUrl('http://127.0.0.1:7201'), null);
  assert.equal(runtimeAuthTokenForUrl('http://127.0.0.1:7202'), 'second-token');
  assert.equal(runtimeAuthTokenForUrl(), 'second-token');

  configureRuntimeAuthToken(null, 'http://127.0.0.1:7202');
  configureRuntimeAuthToken(null);
});

test('fetchStoreLlms reads the runtime LLM model catalog route', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    return new Response(JSON.stringify({
      object: 'list',
      data: [
        {
          id: 'kimi-k2.6',
          display_name: 'Kimi K2.6',
          description: 'Fallback',
          description_i18n: { 'zh-CN': '中文' },
          default_reasoning_effort: 'high',
          model_name: 'kimi-k2.6',
          max_input_tokens: 200000,
          image_assistance_model_id: "local:vision",
          supports_image_input: true,
          supports_multiple_system_messages: false,
        },
        { display_name: 'missing id' },
      ],
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const llms = await fetchStoreLlms('http://127.0.0.1:7777');
    assert.deepEqual(llms, [
      {
        llm_id: 'kimi-k2.6',
        description: 'Fallback',
        description_i18n: { 'zh-CN': '中文' },
        default_reasoning_effort: 'high',
        display_name: 'Kimi K2.6',
        model_name: 'kimi-k2.6',
        context_length: 200000,
        image_assistance_model_id: "local:vision",
        supports_image_input: true,
        supports_multiple_system_messages: false,
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(calls, ['http://127.0.0.1:7777/llm/v1/models?incognito=false']);
});

test('updateLlmProviderModel persists visual and strict system-message capabilities', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push({
      url: request.url,
      method: request.method,
      body: await request.clone().json(),
    });
    return new Response(JSON.stringify({ id: 'compatible', models: [] }), { status: 200 });
  }) as typeof fetch;

  try {
    await updateLlmProviderModel(
      'http://127.0.0.1:7777',
      'compatible',
      'compatible:strict',
      { supports_image_input: true, supports_multiple_system_messages: false },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(
    requests[0]?.url,
    'http://127.0.0.1:7777/api/llm/providers/compatible/models/compatible%3Astrict',
  );
  assert.equal(requests[0]?.method, 'PATCH');
  assert.deepEqual(requests[0]?.body, {
    supports_image_input: true,
    supports_multiple_system_messages: false,
  });
});

test('updateLlmProviderModel persists a context-window override', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push({
      url: request.url,
      method: request.method,
      body: await request.clone().json(),
    });
    return new Response(JSON.stringify({ id: 'custom', models: [] }), { status: 200 });
  }) as typeof fetch;

  try {
    await updateLlmProviderModel(
      'http://127.0.0.1:7777',
      'custom/provider',
      'custom/provider:model/name',
      { context_length: 256_000 },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(
    requests[0]?.url,
    'http://127.0.0.1:7777/api/llm/providers/custom%2Fprovider/models/custom%2Fprovider%3Amodel%2Fname',
  );
  assert.equal(requests[0]?.method, 'PATCH');
  assert.deepEqual(requests[0]?.body, { context_length: 256_000 });
});

test('updateLlmProvider persists a custom provider display name', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push({
      url: request.url,
      method: request.method,
      body: await request.clone().json(),
    });
    return new Response(JSON.stringify({ id: 'compatible/work', models: [] }), { status: 200 });
  }) as typeof fetch;

  try {
    await updateLlmProvider(
      'http://127.0.0.1:7777',
      'compatible/work',
      { display_name: 'Work gateway' },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(
    requests[0]?.url,
    'http://127.0.0.1:7777/api/llm/providers/compatible%2Fwork',
  );
  assert.equal(requests[0]?.method, 'PATCH');
  assert.deepEqual(requests[0]?.body, { display_name: 'Work gateway' });
});

test('fetchWhoami can bypass the runtime identity cache at trust boundaries', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(input instanceof Request ? input.url : String(input));
    return new Response(JSON.stringify({ id: 'user-1' }), { status: 200 });
  }) as typeof fetch;

  try {
    await fetchWhoami('http://127.0.0.1:7777', { force: true });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(calls, ['http://127.0.0.1:7777/api/auth/whoami?force=true']);
});

for (const code of ['runtime_transport_unauthorized', 'unauthorized']) {
  test(`fetchWhoami never turns transport rejection ${code} into a logged-out identity`, async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({
      code, message: 'Missing or invalid bearer token', request_id: 'transport-check',
    }), { status: 401 });
    try {
      await assert.rejects(fetchWhoami('http://127.0.0.1:7777', { force: true }),
        (error: unknown) => error instanceof RuntimeError && error.code === code);
    } finally { globalThis.fetch = originalFetch; }
  });
}

test('fetchMcpAppResource scopes resource reads to the active workspace when provided', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    return new Response(JSON.stringify({
      html: '<html></html>',
      uri: 'ui://drawio/editor',
      server_id: 'drawio',
      workspace_id: 'ws_123',
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const result = await fetchMcpAppResource(
      'http://127.0.0.1:7777',
      'ui://drawio/editor',
      'drawio',
      'ws_123',
    );
    assert.equal(result.workspace_id, 'ws_123');
  } finally {
    globalThis.fetch = originalFetch;
  }

  const url = new URL(calls[0] ?? '');
  assert.equal(url.pathname, '/api/mcp-apps/resource');
  assert.equal(url.searchParams.get('uri'), 'ui://drawio/editor');
  assert.equal(url.searchParams.get('server_id'), 'drawio');
  assert.equal(url.searchParams.get('workspace_id'), 'ws_123');
});

test('runtimeJson maps compat envelopes to version-incompatible RuntimeError', async () => {
  const originalFetch = globalThis.fetch;
  const seenErrors: Array<{ error: RuntimeError; url: string }> = [];
  const unsubscribe = addRuntimeInterceptor({
    onError(error, url) {
      seenErrors.push({ error, url });
    },
  });
  globalThis.fetch = (async () => new Response(JSON.stringify({
    error: 'client_version_incompatible',
    message: 'Your app is out of date.',
  }), { status: 409 })) as typeof fetch;

  try {
    await assert.rejects(
      runtimeJson<unknown>('http://127.0.0.1:7777', '/api/workspaces'),
      (error) => error instanceof RuntimeError
        && error.status === 409
        && error.code === 'client_version_incompatible'
        && isVersionIncompatibleError(error),
    );
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }

  assert.equal(seenErrors.length, 1);
  assert.equal(seenErrors[0]?.error.code, 'client_version_incompatible');
  assert.equal(seenErrors[0]?.url, 'http://127.0.0.1:7777/api/workspaces');
});

test('runtimeJson does not classify ordinary 409 conflicts as update-required', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    code: 'conflict',
    message: 'Workspace already exists.',
  }), { status: 409 })) as typeof fetch;

  try {
    await assert.rejects(
      runtimeJson<unknown>('http://127.0.0.1:7777', '/api/workspaces'),
      (error) => error instanceof RuntimeError
        && error.status === 409
        && error.code === 'conflict'
        && !isVersionIncompatibleError(error),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runtimeJson notifies network interceptors on transport failure', async () => {
  const originalFetch = globalThis.fetch;
  const networkErrors: Array<{ message: string; url: string }> = [];
  const unsubscribe = addRuntimeInterceptor({
    onNetworkError(error, url) {
      networkErrors.push({ message: error.message, url });
    },
  });
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;

  try {
    await assert.rejects(
      runtimeJson<unknown>('http://127.0.0.1:7777', '/health'),
      /network error/,
    );
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }

  assert.equal(networkErrors.length, 1);
  assert.match(networkErrors[0]?.message ?? '', /network error/);
  assert.equal(networkErrors[0]?.url, 'http://127.0.0.1:7777/health');
});

test('runtimeJson accepts a per-request timeout for long-running calls', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => new Promise((_resolve, reject) => {
    const signal = (input instanceof Request ? input.signal : undefined) ?? init?.signal;
    signal?.addEventListener('abort', () => reject(signal.reason));
  })) as typeof fetch;

  try {
    const started = Date.now();
    await assert.rejects(runtimeJson<unknown>('http://127.0.0.1:7777', '/api/skills/install', {
      method: 'POST',
      body: {},
      timeout: 20,
    }));
    assert.ok(Date.now() - started < 5_000, 'the 30 s default was not used');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
