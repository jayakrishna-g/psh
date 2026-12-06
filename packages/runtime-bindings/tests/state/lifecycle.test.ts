import test from 'node:test';
import assert from 'node:assert/strict';
import { registerWorkspaceBinding } from '../../src/runtime-api/lifecycle.js';
import { ChatOperations } from '../../src/chat/chat-ops.js';

import {
  loadWorkspaceHistory,
  resolveRemoteWorkspaceBinding,
  resolveWorkspaceChatSession,
  resolveWorkspaceBinding,
  workspaceCreateBodyFromBinding,
} from '../../src/entrypoints/index.js';

test('resolveRemoteWorkspaceBinding preserves remote paths and host metadata without local discovery', () => {
  const binding = resolveRemoteWorkspaceBinding({
    cwd: '~',
    workspaceRoot: '~',
    workspaceKey: 'ssh://dev@linux.example.test:22/~',
    remoteHost: 'linux.example.test',
    remoteUser: 'dev',
    remotePort: 22,
    remotePath: '~',
    hostClient: 'desktop',
    clientName: 'Cairnly Desktop',
    platform: 'linux',
    shell: '/bin/bash',
  });

  assert.equal(binding.cwd, '~');
  assert.equal(binding.workspaceRoot, '~');
  assert.equal(binding.configRoot, null);
  assert.equal(binding.mcpConfigPath, null);
  assert.equal(binding.instructionsPath, null);
  assert.equal(binding.scope.workspace_source, 'ssh');
  assert.equal(binding.scope.remote_path, '~');
  assert.equal(binding.clientContext.platform, 'linux');
  assert.equal(binding.clientContext.shell, '/bin/bash');
  assert.deepEqual(binding.clientContext.workspace_roots, ['~']);
});

test('resolveWorkspaceBinding builds workspace-scoped runtime binding for clients', () => {
  const binding = resolveWorkspaceBinding({
    cwd: '/tmp/repo/packages/cli',
    workspaceRoot: '/tmp/repo',
    hostClient: 'cli',
    clientName: 'cairnly-cli',
    platform: 'darwin',
    shell: '/bin/zsh',
    skillsPaths: ['/tmp/repo/.cairnly/skills'],
  });

  assert.equal(binding.workspaceRoot, '/tmp/repo');
  assert.equal(binding.scope.kind, 'workspace');
  assert.equal(binding.scope.workspace_root, '/tmp/repo');
  assert.equal(binding.scope.workspace_key, '/tmp/repo');
  assert.equal(binding.scope.workspace_source, 'local');
  assert.equal(binding.clientContext.host_client, 'cli');
  assert.deepEqual(binding.clientContext.workspace_roots, ['/tmp/repo']);
});

test('workspaceCreateBodyFromBinding builds the shared runtime registration body', () => {
  const binding = resolveWorkspaceBinding({
    cwd: '/tmp/repo',
    workspaceRoot: '/tmp/repo',
    hostClient: 'vscode',
    clientName: 'VS Code',
    platform: 'darwin',
    shell: '/bin/zsh',
    skillsPaths: [],
  });

  assert.deepEqual(workspaceCreateBodyFromBinding(binding), {
    workspace_root: '/tmp/repo',
    workspace_key: '/tmp/repo',
    cwd: '/tmp/repo',
    client_context: binding.clientContext,
    mcp_config_path: null,
  });
});

for (const hostClient of ['cli', 'vscode'] as const) {
  test(`${hostClient} explicit opening restores an archive but passive registration cannot`, async () => {
    const binding = resolveWorkspaceBinding({ cwd: '/tmp/removed-project', hostClient, clientName: hostClient });
    const originalFetch = globalThis.fetch;
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const body = await request.json();
      bodies.push(body);
      return body.restore_archived
        ? new Response(JSON.stringify({ workspace_id: 'same-project', workspace_root: binding.workspaceRoot }), { status: 200 })
        : new Response(JSON.stringify({ detail: { code: 'workspace_archived', message: 'Explicit open required' } }), { status: 409 });
    };
    try {
      await assert.rejects(registerWorkspaceBinding('http://runtime.test', binding), /Explicit open required/);
      const opened = await registerWorkspaceBinding('http://runtime.test', binding, { restoreArchived: true });
      assert.equal(opened.workspace_id, 'same-project');
      assert.equal(bodies[0].restore_archived, undefined);
      assert.equal(bodies[1].restore_archived, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test('resolveWorkspaceChatSession registers workspace then opens strict chat ids', async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    calls.push(`${request.method} ${url.pathname}`);

    if (request.method === 'POST' && url.pathname === '/api/workspaces') {
      return new Response(JSON.stringify({
        workspace_id: 'ws_abc123',
        workspace_root: '/tmp/repo',
        workspace_key: '/tmp/repo',
        cwd: '/tmp/repo',
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (request.method === 'GET' && url.pathname === '/api/workspaces/ws_abc123/chats/chat_fixed') {
      return new Response(JSON.stringify({
        chat_id: 'chat_fixed',
        title: 'Fixed chat',
        messages: [],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ code: 'not_found', message: 'missing', request_id: 'test' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const binding = resolveWorkspaceBinding({
      cwd: '/tmp/repo',
      workspaceRoot: '/tmp/repo',
      hostClient: 'cli',
    });
    const session = await resolveWorkspaceChatSession({
      runtimeUrl: 'http://127.0.0.1:4317',
      binding,
      chatId: 'chat_fixed',
      composerPreferences: {
        mode: null,
        llm_id: null,
        extra_tool_server_ids: [],
        disabled_mcp_server_ids: [],
      },
    });

    assert.equal(session.workspaceId, 'ws_abc123');
    assert.equal(session.chat.chat_id, 'chat_fixed');
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(calls, [
    'POST /api/workspaces',
    'GET /api/workspaces/ws_abc123/chats/chat_fixed',
  ]);
});

test('VS Code chat operations propagate explicit reopen but keep recovery passive', async () => {
  const originalFetch = globalThis.fetch;
  const registrations: Record<string, unknown>[] = [];
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/api/workspaces') {
      registrations.push(await request.json());
      return new Response(JSON.stringify({ workspace_id: 'ws-reopen', workspace_root: '/tmp/repo' }));
    }
    return new Response(JSON.stringify({ chat_id: 'kept-chat', title: 'Keep history', messages: [] }));
  };
  try {
    const binding = resolveWorkspaceBinding({ cwd: '/tmp/repo', hostClient: 'vscode' });
    const operations = new ChatOperations();
    const preferences = { mode: null, llm_id: null, extra_tool_server_ids: [], disabled_mcp_server_ids: [] };
    const opened = await operations.restoreWorkspaceSession('http://runtime.test', binding, 'kept-chat', false, preferences, '/tmp/repo', true);
    assert.equal(opened.chat.chat_id, 'kept-chat');
    await operations.restoreWorkspaceSession('http://runtime.test', binding, 'kept-chat', false, preferences, '/tmp/repo');
    assert.equal(registrations[0].restore_archived, true);
    assert.equal(registrations[1].restore_archived, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('resolveWorkspaceChatSession creates a fresh chat when the latest record is stale', async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    calls.push(`${request.method} ${url.pathname}`);

    if (request.method === 'POST' && url.pathname === '/api/workspaces') {
      return new Response(JSON.stringify({
        workspace_id: 'ws_abc123',
        workspace_root: '/tmp/repo',
        workspace_key: '/tmp/repo',
        cwd: '/tmp/repo',
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (request.method === 'GET' && url.pathname === '/api/workspaces/ws_abc123/chats/latest') {
      return new Response(JSON.stringify({
        chat_id: 'chat_stale',
        title: 'Stale chat',
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (request.method === 'GET' && url.pathname === '/api/workspaces/ws_abc123/chats/chat_stale') {
      return new Response(JSON.stringify({ detail: 'Chat not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (request.method === 'POST' && url.pathname === '/api/workspaces/ws_abc123/chats') {
      return new Response(JSON.stringify({
        chat_id: 'chat_fresh',
        title: null,
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (request.method === 'GET' && url.pathname === '/api/workspaces/ws_abc123/chats/chat_fresh') {
      return new Response(JSON.stringify({
        chat_id: 'chat_fresh',
        title: null,
        messages: [],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ code: 'not_found', message: 'missing', request_id: 'test' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const binding = resolveWorkspaceBinding({
      cwd: '/tmp/repo',
      workspaceRoot: '/tmp/repo',
      hostClient: 'vscode',
    });
    const session = await resolveWorkspaceChatSession({
      runtimeUrl: 'http://127.0.0.1:4317',
      binding,
      composerPreferences: {
        mode: null,
        llm_id: null,
        extra_tool_server_ids: [],
        disabled_mcp_server_ids: [],
      },
    });

    assert.equal(session.workspaceId, 'ws_abc123');
    assert.equal(session.chat.chat_id, 'chat_fresh');
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(calls, [
    'POST /api/workspaces',
    'GET /api/workspaces/ws_abc123/chats/latest',
    'GET /api/workspaces/ws_abc123/chats/chat_stale',
    'POST /api/workspaces/ws_abc123/chats',
    'GET /api/workspaces/ws_abc123/chats/chat_fresh',
  ]);
});

test('loadWorkspaceHistory uses workspace-scoped routes', async () => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);

    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const history = await loadWorkspaceHistory({
      runtimeUrl: 'http://127.0.0.1:4317',
      workspaceId: 'ws_abc123',
      query: 'billing',
      limit: 25,
    });
    assert.deepEqual(history, {
      pinnedChats: [],
      recentChats: [],
      hasMore: false,
      limit: 25,
      query: 'billing',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(calls, [
    'http://127.0.0.1:4317/api/workspaces/ws_abc123/chats/pinned',
    'http://127.0.0.1:4317/api/workspaces/ws_abc123/chats/search?q=billing&limit=25',
  ]);
});
