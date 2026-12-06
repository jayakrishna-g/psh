import test from 'node:test';
import assert from 'node:assert/strict';

import type { ChatMessageRecord } from '../../src/core/types.js';

import {
	normalizeChatRecord,
	normalizeChatSummary,
	normalizeChatTodos,
	normalizeComposerPreferences,
} from '../../src/runtime-api/api.js';

test('normalizeComposerPreferences defaults missing values to auto semantics', () => {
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
      disabled_mcp_server_ids: [' knowledge_mcp ', 'knowledge_mcp'],
    }),
    {
      mode: 'chat',
      llm_id: 'gpt-5.4',
      incognito: false,
      auto_mode: false,
      thinking_level: null,
      extra_tool_server_ids: ['docs', 'browser'],
      disabled_mcp_server_ids: ['knowledge_mcp'],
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
			pending_plan_slug: null,
		},
	);

	assert.equal(
		normalizeChatSummary({
			chat_id: 'chat_1',
			pending_plan_slug: 'implementation-plan',
		}).pending_plan_slug,
		'implementation-plan',
	);
});

test('normalizeChatTodos keeps valid todos and drops malformed rows', () => {
	assert.deepEqual(
		normalizeChatTodos([
			{
				id: 'todo-1',
				content: 'Write API route',
				status: 'in_progress',
				active_form: 'Writing API route',
				parent_id: null,
				depends_on: ['todo-0', 12],
			},
			{
				id: 'todo-2',
				content: 'Missing status',
				active_form: 'Missing status',
			},
		]),
		[
			{
				id: 'todo-1',
				content: 'Write API route',
				status: 'in_progress',
				active_form: 'Writing API route',
				parent_id: null,
				depends_on: ['todo-0'],
			},
		],
	);
});

test('chat hydration preserves running shells, subagents and task monitors', () => {
 const shell = { shell_id: 'bg_1', command: 'build', running: true, exit_code: null,
  started_at: 1, output: 'Building.' };
 const monitor = { task_id: 'bg_1', kind: 'shell' as const, label: 'build', listening: true,
  status: 'running', on: ['exit'] };
 const child = { task_id: 'child-1', description: 'Review the changes', status: 'running', running: true, started_at: 1 };
 const record = normalizeChatRecord({ chat_id: 'chat-1', background_tasks: [shell], task_monitors: [monitor], subagent_tasks: [child] });
 assert.deepEqual(record.background_tasks, [shell]);
 assert.deepEqual(record.task_monitors, [monitor]);
 assert.deepEqual(record.subagent_tasks, [child]);
});

test('chat hydration keeps work a Runtime restart interrupted', () => {
 const lost = { task_id: 'bg_1', kind: 'shell' as const, tool_call_id: 'call-1', label: 'npm run build',
  reason: 'crash' as const, pid: 4242, still_running: true, started_at: 1, ended_at: 2 };
 assert.deepEqual(normalizeChatRecord({ chat_id: 'chat-1', interrupted_tasks: [lost] }).interrupted_tasks, [lost]);
 assert.deepEqual(normalizeChatRecord({ chat_id: 'chat-1' }).interrupted_tasks, [], 'older Runtimes send none');
});

test('normalizeChatRecord keeps why a turn failed', () => {
	const [failed, finished] = normalizeChatRecord({
		chat_id: 'c1',
		messages: [
			{ message_id: 'm1', role: 'assistant', finish_reason: 'error', error: 'Push rejected' },
			{ message_id: 'm2', role: 'assistant', finish_reason: 'stop' },
		] as ChatMessageRecord[],
	}).messages;

	assert.equal(failed?.error, 'Push rejected');
	assert.equal(finished?.error, null);
});
