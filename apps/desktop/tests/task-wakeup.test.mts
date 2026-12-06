import assert from 'node:assert/strict';
import test from 'node:test';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import { regenerableUserMessageId, wakeupUpdateSummaries } from '../src/renderer/src/features/chat/lib/task-wakeup.ts';

function message(id: string, role: StructuredMessage['role'], content: string, kind?: string): StructuredMessage {
  return { id, role, content, contentParts: [], metadata: kind ? {
    runtime_event: { kind, event_id: id, audience: 'model', summary: content },
  } : {} };
}

test('older wakeups show their adjacent task updates, including multiple events for one process', () => {
  const details = wakeupUpdateSummaries([
    message('wake', 'status', 'Resumed.', 'steering_wakeup'),
    message('timeout', 'status', 'Task bg_3 is still running; monitoring timeout reached.', 'task_notification'),
    message('stop', 'status', 'Task bg_3 stopped (exit code -15).', 'task_notification'),
    message('answer', 'assistant', 'The command stopped.'),
    message('later', 'status', 'A later task update.', 'task_notification'),
  ]);
  assert.deepEqual(details.get('wake'), [
    'Task bg_3 is still running; monitoring timeout reached.', 'Task bg_3 stopped (exit code -15).',
  ]);
});

test('user XML and later continuations cannot be mistaken for the cause of an earlier wakeup', () => {
  const details = wakeupUpdateSummaries([
    message('user', 'user', '<runtime_context kind="steering_wakeup">user text</runtime_context>'),
    message('first', 'status', 'Resumed.', 'steering_wakeup'),
    message('user-input', 'user', 'New scope'),
    message('second', 'status', 'Resumed again.', 'steering_wakeup'),
    message('second-update', 'status', 'Task bg_4 completed.', 'task_notification'),
  ]);
  assert.equal(details.has('user'), false);
  assert.deepEqual(details.get('first'), []);
  assert.deepEqual(details.get('second'), ['Task bg_4 completed.']);
});

test('only a turn started by a persisted user prompt without delivered steering can be regenerated', () => {
  const user = (id: string, messageId?: string, metadata = {}): StructuredMessage => ({
    id, messageId, role: 'user', content: id, contentParts: [], metadata,
  });
  assert.equal(regenerableUserMessageId([user('prompt', 'msg_prompt'), message('reply', 'assistant', 'Done.')]), 'msg_prompt');
  // A wake-up reply would regenerate the earlier prompt and discard the task result.
  assert.equal(regenerableUserMessageId([
    user('prompt', 'msg_prompt'), message('reply', 'assistant', 'Started.'),
    message('wake', 'status', 'Resumed.', 'steering_wakeup'),
    message('update', 'status', 'Task bg_1 failed.', 'task_notification'),
    message('wake-reply', 'assistant', 'The build failed.'),
  ]), null);
  // Steering delivered into the turn is equally unrecoverable.
  assert.equal(regenerableUserMessageId([
    user('prompt', 'msg_prompt'),
    user('steer', 'msg_steer', { kind: 'steered', steering: { event_id: 'msg_steer', source: 'user' } }),
    message('reply', 'assistant', 'Adjusted.'),
  ]), null);
  // Renderer-only optimistic ids never reach the runtime.
  assert.equal(regenerableUserMessageId([user('user-1')]), null);
});
