import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildWorkspaceSessionIdentityModel,
  formatWorkspaceSessionStatusLine,
  workspaceBasename,
  workspaceSessionLabel,
} from '../../src/workspace/workspace-session.js';

test('workspace session identity prefers explicit label then path basename then workspace id', () => {
  assert.equal(workspaceBasename('/Users/me/project/'), 'project');
  assert.equal(
    workspaceSessionLabel({
      workspaceLabel: 'repo',
      workspacePath: '/Users/me/project',
      workspaceId: 'ws_123',
    }),
    'repo',
  );
  assert.equal(
    workspaceSessionLabel({
      workspacePath: '/Users/me/project',
      workspaceId: 'ws_123',
    }),
    'project',
  );
  assert.equal(workspaceSessionLabel({ workspaceId: 'ws_123' }), 'ws_123');
  assert.equal(workspaceSessionLabel({}), null);
});

test('workspace session identity exposes command only for ready chat sessions', () => {
  assert.deepEqual(
    buildWorkspaceSessionIdentityModel({
      workspaceLabel: 'repo',
      workspacePath: '/Users/me/repo',
      workspaceId: 'ws_repo',
      chatId: 'chat_123',
      runtimeUrl: 'http://127.0.0.1:12345',
      runtimeReady: true,
      hasChat: true,
    }),
    {
      label: 'repo',
      title: [
        'Workspace: repo',
        'Path: /Users/me/repo',
        'Workspace ID: ws_repo',
        'Chat ID: chat_123',
        'Runtime: http://127.0.0.1:12345',
      ].join('\n'),
      command: '/workspace',
    },
  );

  assert.deepEqual(
    buildWorkspaceSessionIdentityModel({
      workspacePath: '/Users/me/repo',
      runtimeReady: false,
    }),
    {
      label: 'repo',
      title: 'Workspace: repo\nPath: /Users/me/repo',
      command: null,
    },
  );
});

test('workspace session status line gives non-React clients a compact identity summary', () => {
  assert.equal(
    formatWorkspaceSessionStatusLine({
      workspaceLabel: '~/repo',
      workspacePath: '/Users/me/repo',
      workspaceId: 'ws_repo',
      chatId: 'chat_123',
      runtimeUrl: 'http://127.0.0.1:12345',
    }),
    'Workspace: ~/repo | Workspace ID: ws_repo | Chat: chat_123 | Runtime: http://127.0.0.1:12345',
  );
});
