import assert from 'node:assert/strict';
import test from 'node:test';

import { parseScheduledChatTitle } from '../src/renderer/src/shell/scheduled-chat-groups.ts';


test('a scheduled title splits into its task and run time', () => {
  assert.deepEqual(parseScheduledChatTitle('[Scheduled] send me hi · 14:05'), {
    taskTitle: 'send me hi',
    runLabel: '14:05',
  });
  // The separator also occurs inside task titles; only the tail is the time.
  assert.deepEqual(parseScheduledChatTitle('[Scheduled] MRs · approvals · 09:00'), {
    taskTitle: 'MRs · approvals',
    runLabel: '09:00',
  });
  // Older runs carried a date suffix instead.
  assert.deepEqual(
    parseScheduledChatTitle('[Scheduled] nightly — 2026-08-27 03:00'),
    { taskTitle: 'nightly', runLabel: null },
  );
});

test('ordinary chats are not scheduled runs', () => {
  assert.equal(parseScheduledChatTitle('Fix the lint errors'), null);
  assert.equal(parseScheduledChatTitle('Talking about [Scheduled] tasks'), null);
});
