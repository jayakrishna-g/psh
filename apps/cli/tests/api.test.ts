import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeChatSummary, normalizeComposerPreferences } from '../src/api.js';

test('normalizeComposerPreferences defaults missing values to auto semantics', () => {
	// auto_mode/incognito and the runtime-default MCP list are part of the
	// normalized shape: the payload always names them, so a consumer never has
	// to distinguish "absent" from "off".
	assert.deepEqual(normalizeComposerPreferences(undefined), {
		mode: null,
		llm_id: null,
		incognito: false,
		auto_mode: false,
		thinking_level: null,
		extra_tool_server_ids: [],
		disabled_mcp_server_ids: [],
		enabled_runtime_default_mcp_server_ids: [],
		harness_id: 'cairnly',
		harness_options: {},
	});

	assert.deepEqual(
		normalizeComposerPreferences({
			selected_service: ' chat ',
			llm_id: ' gpt-5.4 ',
			extra_tool_server_ids: [' docs ', 'docs', 'browser'],
		}),
		{
			mode: 'chat',
			llm_id: 'gpt-5.4',
			incognito: false,
			auto_mode: false,
			thinking_level: null,
			extra_tool_server_ids: ['docs', 'browser'],
			disabled_mcp_server_ids: [],
			enabled_runtime_default_mcp_server_ids: [],
			harness_id: 'cairnly',
			harness_options: {},
		},
	);
});

test('normalizeChatSummary fills missing composer preferences and local tool fields', () => {
	assert.deepEqual(
		normalizeChatSummary({
			chat_id: 'chat_1',
			model: 'auto',
			tool_count: 0,
		}),
		{
			chat_id: 'chat_1',
			title: null,
			status: 'active',
			is_pinned: false,
			metadata: {},
			extra: {},
			pending_plan_slug: null,
			model: 'auto',
			composer_preferences: {
				mode: null,
				llm_id: null,
				incognito: false,
				auto_mode: false,
				thinking_level: null,
				extra_tool_server_ids: [],
				disabled_mcp_server_ids: [],
				enabled_runtime_default_mcp_server_ids: [],
				harness_id: 'cairnly',
				harness_options: {},
			},
			client_context: {
				host_client: 'other',
				client_name: null,
				platform: null,
				shell: null,
			},
			scope: {
				kind: 'workspace',
				workspace_root: null,
				workspace_key: null,
				workspace_source: null,
				host: null,
				user: null,
				port: null,
				remote_path: null,
			},
			tool_count: 0,
			local_tools: [],
			warnings: [],
		},
	);
});
