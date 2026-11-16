import assert from 'node:assert/strict';
import test from 'node:test';

import { sourceChatFieldsForNewTask } from '../src/renderer/src/features/scheduled-tasks/types.ts';

test('a form seeded from a chat records that chat', () => {
  // The card and /schedule seed the form with the chat they opened from. The
  // form used to drop it on submit, so a task scheduled from a chat came back
  // unmanageable from that very chat.
  assert.deepEqual(sourceChatFieldsForNewTask({ source_chat_id: 'chat_1' }), {
    source_chat_id: 'chat_1',
  });
});

test('a form opened with no chat records none', () => {
  assert.deepEqual(sourceChatFieldsForNewTask(null), {});
  assert.deepEqual(sourceChatFieldsForNewTask(undefined), {});
  assert.deepEqual(sourceChatFieldsForNewTask({}), {});
});

test('a seed whose chat was stripped records none', () => {
  // What the Scheduled Tasks page does when duplicating: the copy is a new
  // task made on the page, and the chat behind the original has no claim on it.
  assert.deepEqual(sourceChatFieldsForNewTask({ source_chat_id: null }), {});
});
