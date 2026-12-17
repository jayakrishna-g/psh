import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getOverrideBlockReason,
  resetComposerPreferencesForService,
  toggleMcpToolServer,
  toggleExtraToolServer,
} from '../webview-ui/src/preferences.js';

// What the helpers fill in for fields the input leaves out.
const NORMALIZED_DEFAULTS = {
  harness_id: 'psh',
  incognito: false,
  auto_mode: false,
  enabled_runtime_default_mcp_server_ids: [],
  harness_options: {},
};

test('getOverrideBlockReason allows built-in runtime modes to override model and tools', () => {
  assert.equal(
    getOverrideBlockReason(
      {
        mode: null,
        llm_id: null,
        extra_tool_server_ids: [],
      },
      false,
    ),
    null,
  );

  assert.equal(
    getOverrideBlockReason(
      {
        mode: 'edit',
        llm_id: null,
        extra_tool_server_ids: [],
      },
      false,
    ),
    null,
  );

  assert.equal(
    getOverrideBlockReason(
      {
        mode: 'plan',
        llm_id: null,
        extra_tool_server_ids: [],
      },
      false,
    ),
    null,
  );
});

test('getOverrideBlockReason blocks custom modes when mode settings do not allow overrides', () => {
  assert.equal(
    getOverrideBlockReason(
      {
        mode: 'builder',
        llm_id: null,
        extra_tool_server_ids: [],
      },
      false,
    ),
    'Mode defaults only for the selected mode.',
  );
});

test('extension composer helpers toggle runtime-managed MCP servers via disabled ids', () => {
  assert.deepEqual(
    toggleMcpToolServer(
      {
        mode: 'builder',
        llm_id: null,
        extra_tool_server_ids: ['docs'],
        disabled_mcp_server_ids: [],
      },
      {
        server_id: 'runtime-search',
        display_name: 'Runtime search',
        runtime_managed: true,
      },
      false,
    ),
    {
      mode: 'builder',
      llm_id: null,
      thinking_level: null,
      ...NORMALIZED_DEFAULTS,
      extra_tool_server_ids: ['docs'],
      disabled_mcp_server_ids: ['runtime-search'],
    },
  );
});

test('extension composer helpers reset and toggle preferences without shared CLI helpers', () => {
  assert.deepEqual(
    resetComposerPreferencesForService(
      {
        mode: 'research',
        llm_id: 'gpt-5.4',
        extra_tool_server_ids: ['docs'],
        disabled_mcp_server_ids: ['runtime-search'],
      },
      'builder',
    ),
    {
      mode: 'builder',
      llm_id: null,
      thinking_level: null,
      ...NORMALIZED_DEFAULTS,
      extra_tool_server_ids: [],
      disabled_mcp_server_ids: ['runtime-search'],
    },
  );

  assert.deepEqual(
    toggleExtraToolServer(
      {
        mode: 'builder',
        llm_id: 'gpt-5.4',
        extra_tool_server_ids: ['docs'],
        disabled_mcp_server_ids: ['runtime-search'],
      },
      'browser',
      true,
    ),
    {
      mode: 'builder',
      llm_id: 'gpt-5.4',
      thinking_level: null,
      ...NORMALIZED_DEFAULTS,
      extra_tool_server_ids: ['docs', 'browser'],
      disabled_mcp_server_ids: ['runtime-search'],
    },
  );

  assert.deepEqual(
    toggleExtraToolServer(
      {
        mode: 'builder',
        llm_id: 'gpt-5.4',
        extra_tool_server_ids: ['docs', 'browser'],
        disabled_mcp_server_ids: ['runtime-search'],
      },
      'docs',
      false,
    ),
    {
      mode: 'builder',
      llm_id: 'gpt-5.4',
      thinking_level: null,
      ...NORMALIZED_DEFAULTS,
      extra_tool_server_ids: ['browser'],
      disabled_mcp_server_ids: ['runtime-search'],
    },
  );
});
