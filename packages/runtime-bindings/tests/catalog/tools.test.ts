import test from 'node:test';
import assert from 'node:assert/strict';

import { buildToolInventory } from '../../src/composer/tools.js';

test('buildToolInventory includes selected extra and workspace local tools', () => {
  const inventory = buildToolInventory(
    {
      chat_id: 'chat_1',
      title: 'Workspace chat',
      status: 'active',
      is_pinned: false,
      metadata: {},
      extra: {},
      model: 'builder',
      composer_preferences: {
        mode: 'builder',
        llm_id: null,
        extra_tool_server_ids: ['docs'],
      },
      scope: { kind: 'workspace', workspace_root: '/repo' },
      tool_count: 1,
      local_tools: [{ alias: 'fs_read', name: 'workspace.read_file', description: 'Read files' }],
      warnings: [],
    },
    {
      composer_preferences: {
        mode: 'builder',
        llm_id: null,
        extra_tool_server_ids: ['docs'],
      },
      default_llm_id: 'gpt-main',
      default_llm: null,
      selected_llm_id: null,
      selected_llm: null,
      extra_tool_servers: [{ server_id: 'docs', display_name: 'Docs' }],
      enabled_mcp_servers: [
        { server_id: 'knowledge_mcp', display_name: 'Knowledge Base', source: 'runtime', runtime_managed: true },
        { server_id: 'repo', display_name: 'Repo' },
        { server_id: 'docs', display_name: 'Docs' },
      ],
      effective_model_name: 'gpt-main',
      request_params: {},
    },
    [
      { server_id: 'repo', display_name: 'Repo' },
      { server_id: 'docs', display_name: 'Docs' },
    ],
  );

  // Agent-bound ("built-in") tools were removed with the agent catalog.
  assert.deepEqual(inventory.builtInToolServers, []);
  assert.deepEqual(inventory.builtInToolOptions, []);
  assert.deepEqual(
    inventory.extraToolOptions.map((server) => server.server_id),
    ['repo', 'docs'],
  );
  assert.deepEqual(
    inventory.selectedExtraToolServers.map((server) => server.server_id),
    ['docs'],
  );
  assert.deepEqual(
    inventory.workspaceLocalTools.map((tool) => tool.alias),
    ['fs_read'],
  );
});

test('buildToolInventory keeps composer-disabled MCP servers toggleable', () => {
  const inventory = buildToolInventory(
    {
      chat_id: 'chat_1',
      title: 'Workspace chat',
      status: 'active',
      is_pinned: false,
      metadata: {},
      extra: {},
      model: 'builder',
      composer_preferences: {
        mode: 'edit',
        llm_id: null,
        extra_tool_server_ids: [],
        disabled_mcp_server_ids: ['knowledge_mcp'],
      },
      scope: { kind: 'workspace', workspace_root: '/repo' },
      tool_count: 0,
      local_tools: [],
      warnings: [],
    },
    {
      composer_preferences: {
        mode: 'edit',
        llm_id: null,
        extra_tool_server_ids: [],
        disabled_mcp_server_ids: ['knowledge_mcp'],
      },
      default_llm_id: null,
      default_llm: null,
      selected_llm_id: null,
      selected_llm: null,
      extra_tool_servers: [],
      enabled_mcp_servers: [
        { server_id: 'knowledge_mcp', display_name: 'Knowledge Base', source: 'runtime', runtime_managed: true },
      ],
      effective_model_name: 'gpt-main',
      request_params: {},
    },
    [
      { server_id: 'knowledge_mcp', display_name: 'Knowledge Base', source: 'runtime', runtime_managed: true },
    ],
  );

  assert.deepEqual(inventory.builtInToolServers, []);
  // A composer-disabled server stays offered so it can be re-enabled.
  assert.deepEqual(
    inventory.extraToolOptions.map((server) => server.server_id),
    ['knowledge_mcp'],
  );
});
