import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveToolCallOutput } from '../webview-ui/src/components/chat/toolOutput.js';
import { getSystemCompactionDetails } from '../webview-ui/src/components/chat/systemMessage.js';
import {
  getLatestActivePlanMessageModel,
  getPlanMessageModel,
} from '../webview-ui/src/components/chat/planMessage.js';
import {
  buildMessageTimelineEntries,
  previewMessageLine,
} from '../webview-ui/src/components/chat/timelineRail.js';

test('resolveToolCallOutput reads merged runtime tool output from tool_call parts', () => {
  const toolCall = {
    type: 'tool_call' as const,
    id: 'tc-1',
    name: 'diagram.render',
    args: '{}',
    state: 'completed' as const,
    output: 'Rendered diagram',
    mcpApp: {
      resourceUri: 'ui://diagram/editor',
      serverId: 'diagram',
    },
  };

  assert.deepEqual(resolveToolCallOutput(toolCall, [toolCall]), {
    output: 'Rendered diagram',
    isError: undefined,
    mcpApp: {
      resourceUri: 'ui://diagram/editor',
      serverId: 'diagram',
    },
  });
});

test('resolveToolCallOutput still supports separate tool_result parts', () => {
  const toolCall = {
    type: 'tool_call' as const,
    id: 'tc-1',
    name: 'workspace.read',
    args: '{}',
    state: 'completed' as const,
  };
  const toolResult = {
    type: 'tool_result' as const,
    id: 'tc-1',
    name: 'workspace.read',
    output: 'File contents',
    isError: false,
  };

  assert.deepEqual(resolveToolCallOutput(toolCall, [toolCall, toolResult]), {
    output: 'File contents',
    isError: false,
    mcpApp: undefined,
  });
});

test('getSystemCompactionDetails renders persisted compaction markers as neutral transcript state', () => {
  assert.deepEqual(
    getSystemCompactionDetails({
      content: '[compacted] Earlier build discussion',
      metadata: {
        segment_seq: 3,
        segment_is_active: true,
      },
    } as never),
    {
      label: 'Conversation compacted · Segment 3 · Active',
      summary: 'Earlier build discussion',
    },
  );
  assert.equal(
    getSystemCompactionDetails({
      content: 'plain system note',
      metadata: {},
    } as never),
    null,
  );
});

test('getPlanMessageModel renders runtime plan messages as compact transcript cards', () => {
  assert.deepEqual(
    getPlanMessageModel({
      role: 'plan',
      content: 'Implement auth guard\n\nThen add tests',
      plan: {
        slug: 'auth-guard',
        name: 'Auth guard',
        isActive: true,
      },
    } as never),
    {
      slug: 'auth-guard',
      name: 'Auth guard',
      isActive: true,
      preview: 'Implement auth guard Then add tests',
    },
  );

  assert.equal(
    getPlanMessageModel({
      role: 'assistant',
      content: 'not a plan',
    } as never),
    null,
  );
});

test('getLatestActivePlanMessageModel mirrors Desktop plan review visibility', () => {
  assert.deepEqual(
    getLatestActivePlanMessageModel([
      {
        role: 'plan',
        content: 'Older active plan',
        plan: {
          slug: 'older',
          name: 'Older',
          isActive: true,
        },
      },
      {
        role: 'assistant',
        content: 'Progress note',
      },
      {
        role: 'plan',
        content: 'New active plan',
        plan: {
          slug: 'newer',
          name: 'Newer',
          isActive: true,
        },
      },
    ] as never),
    {
      slug: 'newer',
      name: 'Newer',
      isActive: true,
      preview: 'New active plan',
    },
  );

  assert.equal(
    getLatestActivePlanMessageModel([
      {
        role: 'plan',
        content: 'Plan already accepted',
        plan: {
          slug: 'accepted',
          name: 'Accepted',
          isActive: false,
        },
      },
    ] as never),
    null,
  );
});

test('buildMessageTimelineEntries mirrors Desktop rail by indexing user prompts only', () => {
  assert.deepEqual(
    buildMessageTimelineEntries([
      {
        id: 'status-1',
        role: 'status',
        content: 'Connecting',
      },
      {
        id: 'u-1',
        role: 'user',
        content: '\n\nFirst question\nsecond line',
        messageId: 'msg-1',
        createdAt: '2026-05-30T10:00:00Z',
      },
      {
        id: 'a-1',
        role: 'assistant',
        content: 'Answer',
      },
      {
        id: 'p-1',
        role: 'plan',
        content: 'Plan details',
      },
      {
        id: 'u-2',
        role: 'user',
        content: 'Second question',
      },
    ] as never),
    [
      {
        messageIndex: 1,
        messageId: 'msg-1',
        preview: 'First question',
        createdAt: '2026-05-30T10:00:00Z',
      },
      {
        messageIndex: 4,
        messageId: 'u-2',
        preview: 'Second question',
        createdAt: null,
      },
    ],
  );
});

test('previewMessageLine returns the first non-empty line and truncates long prompts', () => {
  assert.equal(previewMessageLine('\n  Inspect this workspace\nmore'), 'Inspect this workspace');
  assert.equal(previewMessageLine('\n\n'), '');
  assert.equal(
    previewMessageLine('x'.repeat(180)),
    `${'x'.repeat(139)}...`,
  );
});
