import test from 'node:test';
import assert from 'node:assert/strict';

import {
  installRuntimeMcpServer,
  installRuntimeSkill,
  refreshRuntimeStore,
} from '../../src/runtime-api/runtime-mutations.js';

type CapturedRuntimeRequest = {
  url: string;
  method: string;
  body: unknown;
};

function installFetchMock(calls: CapturedRuntimeRequest[]): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const text = await request.text();
    calls.push({
      url: request.url,
      method: request.method,
      body: text ? JSON.parse(text) as unknown : null,
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

test('runtime mutation helpers post skills to the runtime install route', async () => {
  const calls: CapturedRuntimeRequest[] = [];
  const restoreFetch = installFetchMock(calls);
  try {
    await installRuntimeSkill('http://runtime.test', {
      source: 'aif',
      item_id: 'skills/acme/doc-writer',
      display_name: 'doc-writer',
      target: 'workspace',
      workspace_id: 'ws_123',
      workspace_root: '/tmp/project',
    });
  } finally {
    restoreFetch();
  }

  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/api/skills/install');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, {
    source: 'aif',
    item_id: 'skills/acme/doc-writer',
    display_name: 'doc-writer',
    target: 'workspace',
    workspace_id: 'ws_123',
    workspace_root: '/tmp/project',
  });
});

test('runtime mutation helpers post MCP servers to the selected config scope', async () => {
  const calls: CapturedRuntimeRequest[] = [];
  const restoreFetch = installFetchMock(calls);
  try {
    await installRuntimeMcpServer('http://runtime.test', {
      destination: 'workspace',
      workspace_root: '/tmp/project one',
      alias: 'docs',
      entry: {
        command: 'npx',
        args: ['docs-mcp'],
        env: { API_KEY: 'test' },
      },
    });
  } finally {
    restoreFetch();
  }

  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, '/api/mcp/config/servers');
  assert.equal(url.searchParams.get('workspace_root'), '/tmp/project one');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, {
    alias: 'docs',
    entry: {
      command: 'npx',
      args: ['docs-mcp'],
      env: { API_KEY: 'test' },
    },
  });
});

test('runtime mutation helpers refresh the store catalog', async () => {
  const calls: CapturedRuntimeRequest[] = [];
  const restoreFetch = installFetchMock(calls);
  try {
    await refreshRuntimeStore('http://runtime.test');
  } finally {
    restoreFetch();
  }

  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/api/store/refresh');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].body, null);
});
