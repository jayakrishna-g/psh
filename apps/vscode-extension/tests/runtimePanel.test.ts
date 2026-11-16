import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildPlanAcceptCommand,
  buildPlanFeedbackCommand,
  coerceTodosFromExtra,
  isRuntimePanelTab,
  latestPlanSlug,
  localMemoryPathFromHref,
  memoryIndexGroups,
  mcpConfigRows,
  normalizeMemoryMarkdownLinks,
  stripLeadingPlanHeadings,
  summarizeDelegatedTasks,
  summarizeTodos,
} from '../webview-ui/src/runtimePanel.js';

test('runtime panel tabs include persistent capability views', () => {
  assert.equal(isRuntimePanelTab('delegated'), true);
  assert.equal(isRuntimePanelTab('skills'), true);
  assert.equal(isRuntimePanelTab('mcp'), true);
  assert.equal(isRuntimePanelTab('catalog'), true);
});

test('summarizeDelegatedTasks computes task and delegated tool-call progress', () => {
  assert.deepEqual(
    summarizeDelegatedTasks([
      {
        taskId: 'task-1',
        parentToolCallId: 'parent-1',
        depth: 1,
        subagentType: 'debugger',
        description: 'Inspect issue',
        status: 'running',
        text: '',
        thinking: '',
        toolCalls: [
          { toolCallId: 'call-1', name: 'read_file', args: '', state: 'completed' },
          { toolCallId: 'call-2', name: 'grep', args: '', state: 'started' },
        ],
        startedAt: 1,
      },
      {
        taskId: 'task-2',
        parentToolCallId: 'parent-2',
        depth: 1,
        subagentType: 'reviewer',
        description: 'Review issue',
        status: 'error',
        text: '',
        thinking: '',
        toolCalls: [
          { toolCallId: 'call-3', name: 'test', args: '', state: 'error', isError: true },
        ],
        startedAt: 2,
      },
      {
        taskId: 'task-3',
        parentToolCallId: 'parent-3',
        depth: 1,
        subagentType: 'writer',
        description: 'Write summary',
        status: 'completed',
        text: '',
        thinking: '',
        toolCalls: [],
        startedAt: 3,
      },
    ]),
    {
      runningCount: 1,
      stoppedCount: 0,
      completedCount: 1,
      failedCount: 1,
      totalToolCalls: 3,
      completedToolCalls: 1,
      failedToolCalls: 1,
    },
  );
});

test('summarizeTodos groups runtime todos and computes completion progress', () => {
  const summary = summarizeTodos([
    {
      id: '1',
      content: 'Implement panel',
      active_form: 'Implementing panel',
      status: 'in_progress',
      depends_on: [],
    },
    {
      id: '2',
      content: 'Write tests',
      active_form: 'Writing tests',
      status: 'completed',
      depends_on: [],
    },
    {
      id: '3',
      content: 'Polish empty states',
      active_form: 'Polishing empty states',
      status: 'pending',
      depends_on: [],
    },
  ]);

  assert.equal(summary.total, 3);
  assert.equal(summary.groups.in_progress.length, 1);
  assert.equal(summary.groups.completed.length, 1);
  assert.equal(summary.completionPercent, 33);
});

test('coerceTodosFromExtra accepts live stream snapshots and drops invalid rows', () => {
  assert.deepEqual(
    coerceTodosFromExtra({
      todos: [
        {
          id: 'todo-1',
          content: 'Review',
          status: 'blocked',
          depends_on: ['todo-0', 42],
        },
        {
          id: 'todo-2',
          content: 'Bad',
          status: 'unknown',
        },
      ],
    }),
    [
      {
        id: 'todo-1',
        content: 'Review',
        status: 'blocked',
        active_form: 'Review',
        parent_id: null,
        depends_on: ['todo-0'],
      },
    ],
  );
});

test('latestPlanSlug prefers the active plan and otherwise falls back to the newest listed plan', () => {
  assert.equal(latestPlanSlug([]), null);
  assert.equal(
    latestPlanSlug([
      { slug: 'first', name: 'First', is_active: false },
      { slug: 'second', name: 'Second', is_active: false },
    ]),
    'second',
  );
  assert.equal(
    latestPlanSlug([
      { slug: 'first', name: 'First', is_active: false },
      { slug: 'active', name: 'Active', is_active: true },
      { slug: 'later', name: 'Later', is_active: false },
    ]),
    'active',
  );
});

test('stripLeadingPlanHeadings removes duplicate plan title blocks', () => {
  assert.equal(
    stripLeadingPlanHeadings('# Plan\n\n# Plan\n\n1. Build\n2. Test'),
    '1. Build\n2. Test',
  );
});

test('plan review commands route panel actions through shared runtime slash commands', () => {
  assert.equal(buildPlanAcceptCommand('plan-a'), '/plan accept plan-a');
  assert.equal(buildPlanAcceptCommand('  '), null);
  assert.equal(
    buildPlanFeedbackCommand('plan-a', 'Add tests before editing'),
    '/plan feedback plan-a Add tests before editing',
  );
  assert.equal(buildPlanFeedbackCommand('plan-a', '   '), null);
});

test('memory markdown links are normalized only for known local memory paths', () => {
  const knownPaths = new Set(['notes/foo.md']);
  assert.equal(localMemoryPathFromHref('./notes/foo.md#top'), 'notes/foo.md');
  assert.equal(localMemoryPathFromHref('https://example.com/foo.md'), null);
  assert.equal(
    normalizeMemoryMarkdownLinks(
      '[foo](notes/foo.md) [external](https://example.com/foo.md) [missing](notes/missing.md)',
      knownPaths,
    ),
    '[foo](./notes/foo.md) [external](https://example.com/foo.md) [missing](notes/missing.md)',
  );
});

test('memoryIndexGroups mirrors Desktop project memory grouping', () => {
  assert.deepEqual(
    memoryIndexGroups([
      {
        path: 'MEMORY.md',
        name: 'Memory',
        kind: 'file',
        type: null,
        description: 'Project overview',
      },
      {
        path: 'notes/api.md',
        name: 'API/Runtime',
        kind: 'file',
        type: 'reference',
        description: 'Runtime API notes',
      },
      {
        path: 'notes/no-name.md',
        name: '',
        kind: 'file',
        type: null,
        description: null,
      },
    ]),
    [
      {
        id: 'index',
        label: 'Index',
        entries: [
          {
            path: 'MEMORY.md',
            label: 'Index',
            detail: 'Project overview',
            badge: null,
          },
        ],
      },
      {
        id: 'memories',
        label: 'Collected memories',
        entries: [
          {
            path: 'notes/api.md',
            label: 'API / Runtime',
            detail: 'Runtime API notes',
            badge: 'R',
          },
          {
            path: 'notes/no-name.md',
            label: 'notes / no-name',
            detail: 'notes/no-name.md',
            badge: null,
          },
        ],
      },
    ],
  );
});

test('mcpConfigRows renders stable configured server summaries', () => {
  assert.deepEqual(
    mcpConfigRows({
      docs: { command: 'npx', transport: 'stdio' },
      browser: { url: 'http://127.0.0.1:9000' },
      bare: true,
    }),
    [
      { name: 'bare', details: null },
      { name: 'browser', details: 'http://127.0.0.1:9000' },
      { name: 'docs', details: 'stdio npx' },
    ],
  );
});

test('summarizeDelegatedTasks does not count a stopped task as running', () => {
  const summary = summarizeDelegatedTasks([
    {
      taskId: 'task-stopped',
      parentToolCallId: 'parent-1',
      depth: 1,
      subagentType: 'debugger',
      description: 'Inspect issue',
      status: 'aborted',
      text: '',
      thinking: '',
      toolCalls: [{ toolCallId: 'call-1', name: 'grep', args: '', state: 'aborted' }],
      startedAt: 1,
      completedAt: 2,
    },
  ]);
  assert.equal(summary.runningCount, 0);
  assert.equal(summary.stoppedCount, 1);
});
