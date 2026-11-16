import test from 'node:test';
import assert from 'node:assert/strict';

import { renderMessageBlock } from '../src/timeline.js';

test('renderMessageBlock includes merged runtime tool output and MCP app markers', () => {
  const block = renderMessageBlock({
    id: 'assistant-1',
    role: 'assistant',
    content: '',
    contentParts: [
      {
        type: 'tool_call',
        id: 'tc-1',
        name: 'diagram.render',
        args: '{}',
        state: 'completed',
        output: 'Rendered diagram',
        mcpApp: {
          resourceUri: 'ui://diagram/editor',
          serverId: 'diagram',
        },
      },
    ],
  });

  assert.deepEqual(block.lines.map((line) => line.text), [
    '❯ Assistant',
    '  ⚡ diagram.render [✓ completed]',
    '     Rendered diagram',
    '     MCP App: ui://diagram/editor',
  ]);
});

test('renderMessageBlock includes pending runtime elicitations', () => {
  const block = renderMessageBlock({
    id: 'assistant-2',
    role: 'assistant',
    content: '',
    contentParts: [
      {
        type: 'elicitation',
        id: 'elicit-1',
        serverAlias: 'calendar',
        mode: 'form',
        message: 'Pick a meeting time',
        state: 'pending',
      },
    ],
  });

  assert.deepEqual(block.lines.map((line) => line.text), [
    '❯ Assistant',
    '  ? Runtime request [pending]',
    '     calendar',
    '     Pick a meeting time',
    '     Use /accept, /decline, or /cancel-request.',
  ]);
});

test('renderMessageBlock includes delegated task activity under task tool calls', () => {
  const block = renderMessageBlock(
    {
      id: 'assistant-3',
      role: 'assistant',
      content: '',
      contentParts: [
        {
          type: 'tool_call',
          id: 'tc-parent',
          name: 'task',
          args: '{"description":"Inspect auth flow"}',
          state: 'completed',
        },
      ],
    },
    {
      subAgentTasks: {
        'task-1': {
          taskId: 'task-1',
          parentToolCallId: 'tc-parent',
          depth: 1,
          subagentType: 'debugger',
          description: 'Inspect auth flow',
          status: 'completed',
          text: '',
          thinking: '',
          toolCalls: [],
          output: 'Patch auth guard.',
          startedAt: 1000,
          completedAt: 2000,
        },
      },
    },
  );

  assert.deepEqual(block.lines.map((line) => line.text), [
    '❯ Assistant',
    '  ⚡ task [✓ completed]',
    '     Delegated task [completed]',
    '     Inspect auth flow',
    '     Patch auth guard.',
  ]);
});

test('renderMessageBlock renders runtime plan cards as first-class transcript entries', () => {
  const block = renderMessageBlock({
    id: 'plan-1',
    role: 'plan',
    content: 'Implement auth guard',
    contentParts: [{ type: 'text', content: 'Implement auth guard' }],
    plan: {
      slug: 'auth-guard',
      name: 'Auth guard',
      isActive: true,
    },
  });

  assert.deepEqual(block.lines.map((line) => line.text), [
    '❯ Plan',
    '  Auth guard [active]',
  ]);
  assert.deepEqual(block.lines.map((line) => Boolean(line.dim)), [
    false,
    false,
  ]);
});
