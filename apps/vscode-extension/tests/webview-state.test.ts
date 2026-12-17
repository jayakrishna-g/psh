import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildNextComposerPreferences,
  getViewSnapshot,
  initVsCodeApi,
  restorePersistedState,
  useViewStore,
} from '../webview-ui/src/store.js';

// What the helpers fill in for fields the input leaves out.
const NORMALIZED_DEFAULTS = {
  harness_id: 'psh',
  incognito: false,
  auto_mode: false,
  enabled_runtime_default_mcp_server_ids: [],
  harness_options: {},
};

// Mock vscode API for tests
initVsCodeApi({
  postMessage: () => {},
  getState: () => undefined,
  setState: () => {},
});

function getView() {
  return getViewSnapshot();
}

test('applyHostMessage hydrates and patches webview state from host messages', () => {
  const { applyHostMessage } = useViewStore.getState();
  const initial = getView();

  applyHostMessage({
    type: 'initState',
    state: {
      ...initial,
      workspaceLabel: 'repo',
      activeWorkspaceId: 'ws_repo',
      workspaceRuntimeUrls: { ws_repo: 'http://127.0.0.1:12345' },
      lines: [{ id: 'line-1', kind: 'status', text: 'Ready' }],
    },
  });

  assert.equal(getView().workspaceLabel, 'repo');
  assert.equal(getView().activeWorkspaceId, 'ws_repo');
  assert.equal(getView().workspaceRuntimeUrls.ws_repo, 'http://127.0.0.1:12345');
  assert.deepEqual(getView().lines, [{ id: 'line-1', kind: 'status', text: 'Ready' }]);

  applyHostMessage({
    type: 'statePatch',
    patch: {
      isBusy: true,
      notice: 'Streaming',
    },
  });

  assert.equal(getView().isBusy, true);
  assert.equal(getView().notice, 'Streaming');
});

test('applyHostMessage normalizes legacy saved session-shaped webview state', () => {
  const { applyHostMessage } = useViewStore.getState();

  applyHostMessage({
    type: 'initState',
    state: {
      workspaceLabel: 'repo',
      session: {
        session_id: 'chat_legacy',
        composer_preferences: {
          mode: null,
          llm_id: null,
          extra_tool_server_ids: [],
        },
        tool_count: 0,
        local_tools: [],
        warnings: [],
      },
      lines: [{ id: 'line-1', kind: 'status', text: 'Restored' }],
    } as never,
  });

  assert.equal(getView().chat?.chat_id, 'chat_legacy');
  assert.equal(getView().activeChatId, 'chat_legacy');
  assert.deepEqual(getView().openChats, [{ chatId: 'chat_legacy', title: 'chat_legacy' }]);
  assert.deepEqual(getView().messages, []);
  assert.deepEqual(getView().streamingChatIds, []);
  assert.deepEqual(getView().subAgentTasks, {});
  assert.equal(getView().chatBrowseScope, 'workspace');
  assert.equal(getView().chatBrowseLimit, 40);
  assert.equal(getView().chatBrowseHasMore, false);
});

test('runtime panel tab persists alongside shared webview state', () => {
  let persisted: unknown = null;
  initVsCodeApi({
    postMessage: () => {},
    getState: () => undefined,
    setState: (state) => {
      persisted = state;
    },
  });

  useViewStore.getState().setRuntimePanelTab('catalog');

  assert.deepEqual(persisted, {
    view: getView(),
    ui: { runtimePanelTab: 'catalog' },
  });
});

test('restorePersistedState hydrates valid runtime panel tabs and rejects stale values', () => {
  const view = getView();
  initVsCodeApi({
    postMessage: () => {},
    getState: <T,>() => ({
      view,
      ui: { runtimePanelTab: 'mcp' },
    }) as T,
    setState: () => {},
  });
  useViewStore.getState().setRuntimePanelTab(null);

  restorePersistedState();

  assert.equal(useViewStore.getState().runtimePanelTab, 'mcp');

  initVsCodeApi({
    postMessage: () => {},
    getState: <T,>() => ({
      view,
      ui: { runtimePanelTab: 'legacy' },
    }) as T,
    setState: () => {},
  });

  restorePersistedState();

  assert.equal(useViewStore.getState().runtimePanelTab, null);
});

test('buildNextComposerPreferences applies UI control changes without dropping untouched fields', () => {
  assert.deepEqual(
    buildNextComposerPreferences(
      {
        mode: 'chat',
        llm_id: 'gpt-5.4',
        extra_tool_server_ids: ['docs'],
      },
      {
        llm_id: null,
      },
    ),
    {
      mode: 'chat',
      llm_id: null,
      thinking_level: null,
      ...NORMALIZED_DEFAULTS,
      extra_tool_server_ids: ['docs'],
      disabled_mcp_server_ids: [],
    },
  );
});
