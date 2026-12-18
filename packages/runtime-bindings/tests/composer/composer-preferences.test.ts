import test from 'node:test';
import assert from 'node:assert/strict';

import {
  areComposerOverridesEnabled,
  buildNextComposerPreferences,
  getComposerOverrideBlockReason,
  resetComposerPreferencesForMode,
  toggleMcpServerPreference,
} from '../../src/composer/composer-preferences.js';
import { buildToolInventory } from '../../src/composer/tools.js';
import type { ChatSummary, ResolveComposerPayload, StoreMcpServer } from '../../src/core/types.js';

const basePreferences = {
  mode: 'builder',
  llm_id: 'gpt-main',
  incognito: true,
  extra_tool_server_ids: ['docs'],
  disabled_mcp_server_ids: ['runtime-search'],
};

test('composer preference patches preserve disabled MCP server ids', () => {
  assert.deepEqual(
    buildNextComposerPreferences(basePreferences, { llm_id: null }),
    {
      harness_id: 'psh',
      mode: 'builder',
      llm_id: null,
      incognito: true,
      auto_mode: false,
      thinking_level: null,
      extra_tool_server_ids: ['docs'],
      disabled_mcp_server_ids: ['runtime-search'],
      enabled_runtime_default_mcp_server_ids: [],
      harness_options: {},
    },
  );

  assert.deepEqual(
    resetComposerPreferencesForMode(basePreferences, 'edit'),
    {
      harness_id: 'psh',
      mode: 'edit',
      llm_id: null,
      incognito: true,
      auto_mode: false,
      thinking_level: null,
      extra_tool_server_ids: [],
      disabled_mcp_server_ids: ['runtime-search'],
      enabled_runtime_default_mcp_server_ids: [],
      harness_options: {},
    },
  );
});

test('composer override guard allows built-in runtime modes', () => {
  assert.equal(
    getComposerOverrideBlockReason(
      {
        mode: null,
        llm_id: null,
        extra_tool_server_ids: [],
        disabled_mcp_server_ids: [],
      },
      false,
    ),
    null,
  );

  assert.equal(
    areComposerOverridesEnabled(
      {
        mode: 'dangerous-edit',
        llm_id: null,
        extra_tool_server_ids: [],
        disabled_mcp_server_ids: [],
      },
      false,
    ),
    true,
  );

  assert.equal(
    getComposerOverrideBlockReason(
      {
        mode: 'builder',
        llm_id: null,
        extra_tool_server_ids: [],
        disabled_mcp_server_ids: [],
      },
      false,
    ),
    'Mode defaults only for the selected mode.',
  );
});

test('runtime-managed MCP tool toggles write disabled ids instead of extra ids', () => {
  const server: StoreMcpServer = {
    server_id: 'runtime-search',
    display_name: 'Runtime search',
    runtime_managed: true,
  };

  assert.deepEqual(
    toggleMcpServerPreference(
      {
        mode: 'builder',
        llm_id: null,
        extra_tool_server_ids: ['docs'],
        disabled_mcp_server_ids: [],
      },
      server,
      false,
    ),
    {
      harness_id: 'psh',
      mode: 'builder',
      llm_id: null,
      incognito: false,
      auto_mode: false,
      thinking_level: null,
      extra_tool_server_ids: ['docs'],
      disabled_mcp_server_ids: ['runtime-search'],
      enabled_runtime_default_mcp_server_ids: [],
      harness_options: {},
    },
  );
});

test('tool inventory keeps composer-disabled servers in extra tool options', () => {
  const repoServer: StoreMcpServer = {
    server_id: 'repo',
    display_name: 'Repo',
  };
  const docsServer: StoreMcpServer = {
    server_id: 'docs',
    display_name: 'Docs',
  };
  const chat = {
    chat_id: 'chat_1',
    title: null,
    status: 'active',
    is_pinned: false,
    metadata: {},
    extra: {},
    model: null,
    composer_preferences: {
      mode: 'builder',
      llm_id: null,
      extra_tool_server_ids: [],
      disabled_mcp_server_ids: ['repo'],
    },
    tool_count: 0,
    local_tools: [],
    warnings: [],
  } satisfies ChatSummary;
  const resolved = {
    composer_preferences: chat.composer_preferences,
    default_llm_id: null,
    default_llm: null,
    selected_llm_id: null,
    selected_llm: null,
    extra_tool_servers: [],
    effective_model_name: null,
    request_params: {},
  } satisfies ResolveComposerPayload;

  const inventory = buildToolInventory(chat, resolved, [repoServer, docsServer]);

  assert.deepEqual(inventory.builtInToolServers, []);
  assert.deepEqual(inventory.builtInToolOptions, []);
  // A disabled server stays listed so its toggle can turn it back on.
  assert.deepEqual(inventory.extraToolOptions.map((server) => server.server_id), ['repo', 'docs']);
});
