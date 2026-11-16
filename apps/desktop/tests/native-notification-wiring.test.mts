import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  isApprovalRequiredNotificationEvent,
  isNativeNotificationRequest,
  isTurnCompletedNotificationEvent,
} from '../src/shared/notification-events.ts';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function source(path: string): string {
  return readFileSync(resolve(desktopRoot, path), 'utf8');
}

test('native notification payload validation accepts chat categories', () => {
  assert.equal(isTurnCompletedNotificationEvent(null), false);
  assert.equal(isTurnCompletedNotificationEvent({ type: 'turn.completed' }), false);
  assert.equal(isTurnCompletedNotificationEvent({
    type: 'turn.completed',
    id: 'assistant-1',
    occurredAt: Date.now(),
    workspaceId: 'workspace-1',
    chatId: 'chat-1',
    chatTitle: null,
  }), true);
  assert.equal(isApprovalRequiredNotificationEvent({
    type: 'approval.required',
    id: 'approval-1',
    occurredAt: Date.now(),
    workspaceId: 'workspace-1',
    chatId: 'chat-1',
    chatTitle: null,
  }), true);
  assert.equal(isApprovalRequiredNotificationEvent({
    type: 'turn.failed',
    id: 'approval-1',
    occurredAt: Date.now(),
    workspaceId: 'workspace-1',
    chatId: 'chat-1',
    chatTitle: null,
  }), false);

  const longInternalEvent = {
    type: 'turn.completed' as const,
    id: 'assistant-1',
    occurredAt: Date.now(),
    workspaceId: 'workspace-1',
    chatId: 'chat-1',
    chatTitle: 'x'.repeat(2_001),
  };
  assert.equal(isTurnCompletedNotificationEvent(longInternalEvent), true);
  assert.equal(isNativeNotificationRequest({
    event: longInternalEvent,
    title: 'Task completed',
    untitledChatTitle: 'Untitled chat',
  }), false);
  assert.equal(isNativeNotificationRequest({
    event: {
      ...longInternalEvent,
      chatTitle: null,
      type: 'turn.failed',
    },
    title: 'Task failed',
    untitledChatTitle: 'Untitled chat',
  }), false);
  assert.equal(isNativeNotificationRequest({
    event: { ...longInternalEvent, chatTitle: null },
    title: 'x'.repeat(201),
    untitledChatTitle: 'Untitled chat',
  }), false);
});

test('native category copy is localized before crossing IPC', () => {
  const english = JSON.parse(source('../../packages/localization/renderer/en/notifications.json')) as {
    turn_completion: { title: string; untitled_chat: string };
    approval_required: { title: string };
  };
  const chinese = JSON.parse(source('../../packages/localization/renderer/zh-CN/notifications.json')) as {
    turn_completion: { title: string; untitled_chat: string };
    approval_required: { title: string };
  };
  assert.equal(english.turn_completion.title, 'Task completed');
  assert.equal(english.approval_required.title, 'Approval needed');
  assert.equal(chinese.turn_completion.title, '任务已完成');
  assert.equal(chinese.approval_required.title, '需要审批');
});
