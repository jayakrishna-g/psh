import test from 'node:test';
import assert from 'node:assert/strict';

import { applyRuntimeEventToLines, buildFreshChatLines, chatMessagesToLines } from '../src/transcript.js';

test('applyRuntimeEventToLines appends assistant text and tool lifecycle updates', () => {
  let counter = 0;
  const nextId = (prefix: string) => `${prefix}-${String(counter++)}`;

  let lines = applyRuntimeEventToLines([], 'assistant-1', { type: 'text_delta', text: 'Hello' }, nextId);
  lines = applyRuntimeEventToLines(
    lines,
    'assistant-1',
    { type: 'tool_call', name: 'workspace.read', arguments: '{"path":"README.md"}' },
    nextId,
  );
  lines = applyRuntimeEventToLines(lines, 'assistant-1', { type: 'tool_result', name: 'workspace.read' }, nextId);

  assert.deepEqual(lines, [
    { id: 'assistant-1', kind: 'assistant', text: 'Hello' },
    {
      id: 'tool-0',
      kind: 'tool',
      text: 'Calling workspace.read {"path":"README.md"}',
    },
    { id: 'tool-1', kind: 'tool', text: 'Completed workspace.read.' },
  ]);
});

test('applyRuntimeEventToLines normalizes legacy agent wording in runtime chrome', () => {
  let counter = 0;
  const nextId = (prefix: string) => `${prefix}-${String(counter++)}`;

  let lines = applyRuntimeEventToLines([], 'assistant-1', { type: 'status', message: 'Booting agent...' }, nextId);
  lines = applyRuntimeEventToLines(lines, 'assistant-1', { type: 'error', error: 'Agent registry unavailable.' }, nextId);

  assert.deepEqual(lines, [
    { id: 'status-0', kind: 'status', text: 'Booting mode...' },
    { id: 'error-1', kind: 'error', text: 'Mode registry unavailable.' },
  ]);
});

test('applyRuntimeEventToLines uses the shared runtime compaction transcript', () => {
  let counter = 0;
  const nextId = (prefix: string) => `${prefix}-${String(counter++)}`;

  let lines = applyRuntimeEventToLines([], 'assistant-1', {
    type: 'compaction_started',
    message: 'Compacting agent context...',
  }, nextId);
  lines = applyRuntimeEventToLines(lines, 'assistant-1', {
    type: 'compaction_finished',
    message: 'Agent context compacted.',
  }, nextId);

  assert.deepEqual(lines, [
    { id: 'status-0', kind: 'status', text: 'Compacting mode context...' },
    { id: 'status-1', kind: 'status', text: 'Mode context compacted.' },
  ]);
});

test('applyRuntimeEventToLines appends delegated task lifecycle events', () => {
  let counter = 0;
  const nextId = (prefix: string) => `${prefix}-${String(counter++)}`;

  let lines = applyRuntimeEventToLines([], 'assistant-1', {
    type: 'sub_agent_event',
    task_id: 'task-1',
    kind: 'task_started',
    description: 'Inspect auth flow',
  }, nextId);
  lines = applyRuntimeEventToLines(lines, 'assistant-1', {
    type: 'sub_agent_event',
    task_id: 'task-1',
    kind: 'task_completed',
    output: 'Patch auth guard.',
  }, nextId);

  assert.deepEqual(lines, [
    { id: 'status-0', kind: 'status', text: 'Delegated task started: Inspect auth flow.' },
    { id: 'status-1', kind: 'status', text: 'Delegated task completed: Patch auth guard.' },
  ]);
});

test('buildFreshChatLines uses shared Desktop mode labels', () => {
  assert.deepEqual(
    buildFreshChatLines(
      {
        chat_id: 'chat_1',
        title: null,
        status: 'active',
        is_pinned: false,
        metadata: {},
        extra: {},
        model: null,
        composer_preferences: {
          mode: null,
          llm_id: null,
          extra_tool_server_ids: [],
          disabled_mcp_server_ids: [],
        },
        tool_count: 0,
        local_tools: [],
        warnings: [],
      },
      '/tmp/project',
    ),
    [{ id: 'ready-0', kind: 'status', text: 'Runtime ready in /tmp/project. Mode: Ask Permission.' }],
  );
});

test('chatMessagesToLines rebuilds a readable transcript from persisted runtime messages', () => {
  const lines = chatMessagesToLines(
    [
      { message_id: 'user-1', role: 'user', content: 'Hello there', metadata: {}, variant_count: 1 },
      { message_id: 'assistant-1', role: 'assistant', content: 'Hi', metadata: {}, variant_count: 1 },
      { message_id: 'tool-1', role: 'tool', content: '', metadata: { name: 'workspace.read' }, variant_count: 1 },
    ],
    '/tmp/project',
  );

  assert.deepEqual(lines, [
    { id: 'restored-0', kind: 'status', text: 'Restored chat in /tmp/project.' },
    { id: 'msg-user-0', kind: 'user', text: 'Hello there' },
    { id: 'msg-assistant-1', kind: 'assistant', text: 'Hi' },
    { id: 'msg-tool-2', kind: 'tool', text: 'Completed workspace.read.' },
  ]);
});
