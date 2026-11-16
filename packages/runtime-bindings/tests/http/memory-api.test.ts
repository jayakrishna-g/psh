import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getGlobalMemoryFile,
  getWorkspaceMemoryFile,
  listGlobalMemory,
  listWorkspaceMemory,
} from '../../src/runtime-api/api.js';

test('listGlobalMemory calls the personal memory index endpoint', async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = '';
  globalThis.fetch = (async (input: string | URL | Request) => {
    requestedUrl = input instanceof Request ? input.url : String(input);
    return new Response(JSON.stringify({ default_path: 'MEMORY.md', files: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    await listGlobalMemory('http://127.0.0.1:7777');
    assert.equal(requestedUrl, 'http://127.0.0.1:7777/api/memory');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('getGlobalMemoryFile encodes memory path as one route segment', async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = '';
  globalThis.fetch = (async (input: string | URL | Request) => {
    requestedUrl = input instanceof Request ? input.url : String(input);
    return new Response(JSON.stringify({
      path: 'user role.md',
      markdown: 'Prefers concise answers.',
      metadata: { kind: 'entry' },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    await getGlobalMemoryFile('http://127.0.0.1:7777', 'user role.md');
    assert.equal(requestedUrl, 'http://127.0.0.1:7777/api/memory/user%20role.md');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('listWorkspaceMemory calls the workspace memory index endpoint', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    return new Response(JSON.stringify({
      default_path: 'MEMORY.md',
      files: [{ path: 'MEMORY.md', name: 'MEMORY.md', kind: 'file' }],
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const result = await listWorkspaceMemory('http://127.0.0.1:7777', 'ws_123');

    assert.equal(calls[0], 'http://127.0.0.1:7777/api/workspaces/ws_123/memory');
    assert.equal(result.default_path, 'MEMORY.md');
    assert.equal(result.files[0]?.path, 'MEMORY.md');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('getWorkspaceMemoryFile encodes memory path as one route segment', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    return new Response(JSON.stringify({
      path: 'folder/name.md',
      markdown: 'Body',
      metadata: { kind: 'entry', slug: 'folder/name' },
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const result = await getWorkspaceMemoryFile(
      'http://127.0.0.1:7777',
      'ws_123',
      'folder/name.md',
    );

    assert.equal(
      calls[0],
      'http://127.0.0.1:7777/api/workspaces/ws_123/memory/folder%2Fname.md',
    );
    assert.equal(result.markdown, 'Body');
    assert.equal(result.metadata.kind, 'entry');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
