import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildNextComposerPreferences,
  ClientViewStateStore,
  normalizeClientViewState,
  reduceClientViewStateMessage,
} from '../../src/state/view-state.js';
import { createEmptyClientViewState } from '../../src/state/protocol.js';

test('client state retains cache counts without adding them to total consumption', () => {
  const chatUsage = { input_tokens: 1000, output_tokens: 20, total_tokens: 1020,
    cache_read_tokens: 600, cache_write_tokens: 100 };
  const state = normalizeClientViewState({ chatUsage } as never);
  assert.deepEqual(state.chatUsage, chatUsage);
  const next = reduceClientViewStateMessage(state, {
    type: 'statePatch', patch: { chatUsage: { ...chatUsage, cache_read_tokens: 700 } },
  });
  assert.deepEqual(next.state.chatUsage, { ...chatUsage, cache_read_tokens: 700 });
});

test('normalizeClientViewState hydrates legacy session-shaped state', () => {
  const state = normalizeClientViewState({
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
  } as never);

  assert.equal(state.chat?.chat_id, 'chat_legacy');
  assert.equal(state.activeChatId, 'chat_legacy');
  assert.deepEqual(state.openChats, [{ chatId: 'chat_legacy', title: 'chat_legacy' }]);
  assert.deepEqual(state.messages, []);
  assert.deepEqual(state.streamingChatIds, []);
  assert.deepEqual(state.subAgentTasks, {});
  assert.deepEqual(state.installedSkills, []);
  assert.equal(state.chatBrowseScope, 'workspace');
  assert.equal(state.chatBrowseLimit, 40);
  assert.equal(state.chatBrowseHasMore, false);
  assert.deepEqual(state.chat?.composer_preferences, {
    harness_id: 'psh',
    mode: null,
    llm_id: null,
    incognito: false,
    auto_mode: false,
    thinking_level: null,
    extra_tool_server_ids: [],
    disabled_mcp_server_ids: [],
    enabled_runtime_default_mcp_server_ids: [],
    harness_options: {},
  });
});

test('reduceClientViewStateMessage applies patches and message updates', () => {
  const initial = createEmptyClientViewState();
  const patched = reduceClientViewStateMessage(initial, {
    type: 'statePatch',
    patch: {
      isBusy: true,
      notice: 'Streaming',
    },
  });

  assert.equal(patched.changed, true);
  assert.equal(patched.state.isBusy, true);
  assert.equal(patched.state.notice, 'Streaming');

  const approval = reduceClientViewStateMessage(patched.state, {
    type: 'statePatch',
    patch: {
      pendingApproval: {
        request_id: 'approval-1',
        tool_calls: [
          {
            tool_call_id: 'tool-1',
            tool_name: 'execute',
            args: { command: 'npm test' },
          },
        ],
      },
    },
  });

  assert.equal(approval.state.pendingApproval?.request_id, 'approval-1');
  assert.equal(approval.state.pendingApproval?.tool_calls[0]?.tool_name, 'execute');

  const updated = reduceClientViewStateMessage(patched.state, {
    type: 'messageUpdate',
    message: {
      id: 'm1',
      role: 'assistant',
      content: 'Hello',
      contentParts: [{ type: 'text', content: 'Hello' }],
    },
  });

  assert.equal(updated.state.messages.length, 1);
  assert.equal(updated.state.messages[0]?.id, 'm1');
});

test('ClientViewStateStore dispatches side effects without false state notifications', () => {
  const navigations: string[] = [];
  const errors: string[] = [];
  let notifications = 0;
  const store = new ClientViewStateStore({
    onNavigate: (to) => navigations.push(to),
    onError: (message) => errors.push(message),
  });
  store.subscribe(() => {
    notifications += 1;
  });

  store.applyMessage({ type: 'navigate', to: '/login' });
  store.applyMessage({ type: 'error', message: 'Runtime failed' });

  assert.deepEqual(navigations, ['/login']);
  assert.deepEqual(errors, ['Runtime failed']);
  assert.equal(notifications, 0);
});

test('buildNextComposerPreferences preserves disabled MCP server ids', () => {
  assert.deepEqual(
    buildNextComposerPreferences(
      {
        mode: 'code',
        llm_id: 'kimi',
        extra_tool_server_ids: ['docs'],
        disabled_mcp_server_ids: ['runtime_search'],
      },
      {
        llm_id: null,
      },
    ),
    {
      harness_id: 'psh',
      mode: 'code',
      llm_id: null,
      incognito: false,
      auto_mode: false,
      thinking_level: null,
      extra_tool_server_ids: ['docs'],
      disabled_mcp_server_ids: ['runtime_search'],
      enabled_runtime_default_mcp_server_ids: [],
      harness_options: {},
    },
  );
});
