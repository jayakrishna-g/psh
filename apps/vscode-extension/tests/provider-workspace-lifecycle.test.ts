import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, beforeEach, test } from 'node:test';

// Share the actual-method source loader from the Desktop/VS Code review probes.
const { setup } = createRequire(__filename)('../../desktop/tests/fixtures/client-workspace-harness.cjs');
const h = setup();
after(() => h.cleanup());
beforeEach(() => { h.requests.length = 0; });
const { CairnlySidebarProvider } = h.sourceImport('apps/vscode-extension/src/provider.ts');
const { WorkspaceChatStore } = h.sourceImport('apps/vscode-extension/src/chatStore.ts');
const { createEmptySidebarState } = h.sourceImport('apps/vscode-extension/shared/protocol.ts');
const { ChatOperations, TabManager, RuntimeManager, StructuredMessageBuilder, resolveWorkspaceBinding } =
  h.sourceImport('packages/runtime-bindings/src/entrypoints/index.ts');

const workspaceId = 'ws_aaaaaaaaaaaa';
const runtimeUrl = 'http://runtime.test';
const automatic = { harness_id: 'cairnly', mode: null, llm_id: null, incognito: false, auto_mode: false, thinking_level: null,
  extra_tool_server_ids: [], disabled_mcp_server_ids: [], enabled_runtime_default_mcp_server_ids: [], harness_options: {} };
const preferences = { ...automatic, mode: 'plan', llm_id: 'selected-model', extra_tool_server_ids: ['tool-server'] };
type RuntimeRequest = { method: string; path: string; body: Record<string, unknown> | null };

function fixture({ ready = true, restoredWorkspaceId = workspaceId, beforeMutation }: {
  ready?: boolean; restoredWorkspaceId?: string; beforeMutation?: () => Promise<void>;
} = {}) {
  const folder = { uri: { fsPath: h.syntheticRoot, toString: () => `file://${h.syntheticRoot}` }, name: 'Project' };
  const values = new Map();
  const provider = Object.create(CairnlySidebarProvider.prototype);
  Object.assign(provider, {
    log: () => {}, getWorkspaceFolder: () => folder,
    bindingForFolder: () => resolveWorkspaceBinding({ cwd: h.syntheticRoot, hostClient: 'vscode', clientName: 'test' }),
    state: { ...createEmptySidebarState(), runtimeStatus: ready ? 'ready' : 'error', runtimeUrl: ready ? runtimeUrl : null,
      activeWorkspaceId: workspaceId, workspaceRuntimeUrls: { [workspaceId]: runtimeUrl },
      chat: { chat_id: 'existing-chat', composer_preferences: preferences } },
    activeWorkspaceId: workspaceId, activeWorkspaceKey: folder.uri.toString(),
    chatOps: new ChatOperations(), tabs: new TabManager(), messageBuilder: new StructuredMessageBuilder(),
    chatStore: new WorkspaceChatStore({ get: (key: string, fallback: unknown) => values.get(key) ?? fallback,
      update: async (key: string, value: unknown) => { values.set(key, value); } }),
    streams: { isBusy: () => false, getActiveStreamChatIds: () => [] },
    runtime: new RuntimeManager({}),
    postMessage: async () => {},
  });
  provider.patchState = async (patch: object) => { provider.state = { ...provider.state, ...patch }; };
  const resolved = {
    composer_preferences: automatic, selected_service: '', overrides_enabled: false, selected_agent: null,
    default_llm_id: null, default_llm: null, selected_llm_id: null, selected_llm: null,
    bound_mcp_servers: [], extra_tool_servers: [], effective_model_name: null, request_params: {},
  };
  // Boot/catalog discovery is external. Initialization, registration, chat CRUD,
  // persistence and tab changes still run their actual production methods.
  provider.runtime.ensureRuntimeReady = async () => ({ runtimeUrl, user: null, resolved,
    models: [], runtimeAgents: [], storeAgents: [], llms: [], mcpServers: [] });
  const runtime = { archived: true, chats: [] as Array<Record<string, unknown>> };
  h.useHttp(async (request: RuntimeRequest) => {
    if (request.method === 'POST') await beforeMutation?.();
    if (request.method === 'POST' && request.path === '/api/workspaces') {
      if (runtime.archived && !request.body!.restore_archived) {
        return Response.json({ detail: { code: 'workspace_archived', message: 'Explicit restore required' } }, { status: 409 });
      }
      if (request.body!.restore_archived) runtime.archived = false;
      return Response.json({ workspace_id: restoredWorkspaceId, workspace_root: h.syntheticRoot,
        workspace_key: request.body!.workspace_key, cwd: h.syntheticRoot, client_context: request.body!.client_context,
        mcp_config_path: null, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-04T14:00:00Z' });
    }
    if (request.method === 'POST' && request.path === `/api/workspaces/${restoredWorkspaceId}/chats`) {
      if (runtime.archived) {
        return Response.json({ detail: 'Workspace is archived; restore it before creating chats' }, { status: 400 });
      }
      const chat = { chat_id: `chat-${runtime.chats.length + 1}`, title: 'New chat', status: 'active', is_pinned: false,
        metadata: {}, extra: {}, model: null, composer_preferences: request.body!.composer_preferences,
        client_context: request.body!.client_context, workspace_id: restoredWorkspaceId, workspace_root: h.syntheticRoot,
        tool_count: 0, local_tools: [], warnings: [], mcp_config_path: null, instructions_path: null,
        cwd: h.syntheticRoot, created_at: '2026-10-04T14:00:00Z', updated_at: '2026-10-04T14:00:00Z', messages: [] };
      runtime.chats.push(chat);
      return Response.json(chat);
    }
    if (request.method === 'POST' && request.path === '/api/store/composer/resolve') return Response.json(resolved);
    if (request.method === 'POST' && request.path === `/api/workspaces/${workspaceId}/chats`) {
      return Response.json({ detail: 'Workspace not found' }, { status: 404 });
    }
    if (request.method === 'GET') {
      if (request.path === '/api/skills' || request.path.endsWith('/chats/pinned')) return Response.json([]);
      if (request.path === `/api/workspaces/${restoredWorkspaceId}/chats`) return Response.json(runtime.chats);
      const chat = runtime.chats.find(chat => request.path === `/api/workspaces/${restoredWorkspaceId}/chats/${chat.chat_id}`);
      if (chat) return Response.json(chat);
    }
    throw new Error(`Unexpected request: ${request.method} ${request.path}`);
  });
  return { provider, runtime, folder };
}

test('ready New Chat restores an externally archived folder and preserves composer preferences', async () => {
  const { provider, runtime, folder } = fixture();
  for (let attempt = 1; attempt <= 2; attempt++) {
    runtime.archived = true; // Desktop can archive the same connected folder again.
    await provider.triggerNewChat();
    assert.equal(runtime.archived, false);
    assert.equal(provider.state.runtimeStatus, 'ready');
    assert.equal(provider.state.chat.chat_id, `chat-${attempt}`);
    assert.deepEqual(provider.state.chat.composer_preferences, preferences);
    assert.equal(provider.chatStore.getChatId(folder.uri.toString()), `chat-${attempt}`);
  }
  assert.deepEqual(provider.tabs.getOpenChatIds(), ['chat-1', 'chat-2']);
  assert.equal(h.requests.filter((request: RuntimeRequest) => request.path === '/api/workspaces' && request.body?.restore_archived).length, 2);
});

test('ready New Chat uses the registration identity after a Runtime database reset', async () => {
  const { provider, runtime } = fixture({ restoredWorkspaceId: 'ws_bbbbbbbbbbbb' });
  await provider.triggerNewChat();
  assert.equal(runtime.archived, false);
  assert.equal(provider.activeWorkspaceId, 'ws_bbbbbbbbbbbb');
  assert.equal(provider.state.activeWorkspaceId, 'ws_bbbbbbbbbbbb');
  assert.deepEqual(provider.state.workspaceRuntimeUrls, { ws_bbbbbbbbbbbb: runtimeUrl });
  assert.equal(provider.state.chat.chat_id, 'chat-1');
});

test('New Chat does not publish into a newer workspace initialization after registration waits', async () => {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const response = new Promise<void>(resolve => { release = resolve; });
  const { provider, runtime } = fixture({ beforeMutation: () => { entered(); return response; } });
  const creation = provider.triggerNewChat();
  const completed = assert.doesNotReject(creation);
  await started;
  provider.runtime.nextInitToken();
  provider.activeWorkspaceId = 'ws_bbbbbbbbbbbb';
  provider.state = { ...provider.state, activeWorkspaceId: 'ws_bbbbbbbbbbbb', chat: null };
  const currentState = structuredClone(provider.state);
  release();
  await completed;
  assert.deepEqual(provider.state, currentState);
  assert.equal(provider.activeWorkspaceId, 'ws_bbbbbbbbbbbb');
  assert.deepEqual(runtime.chats, []);
  assert.deepEqual(provider.tabs.getOpenChatIds(), []);
});

test('New Chat from an error state still explicitly restores during initialization', async () => {
  const { provider, runtime } = fixture({ ready: false });
  await provider.triggerNewChat();
  assert.equal(runtime.archived, false);
  assert.equal(provider.state.runtimeStatus, 'ready');
  assert.equal(provider.state.chat.chat_id, 'chat-1');
});

test('passive VS Code initialization leaves an externally archived folder in the recycle bin', async () => {
  const { provider, runtime } = fixture();
  await provider.initializeForActiveWorkspace();
  assert.equal(runtime.archived, true);
  assert.equal(provider.state.runtimeStatus, 'error');
  assert.deepEqual(runtime.chats, []);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].body.restore_archived, undefined);
});
