import assert from 'node:assert/strict';
import test from 'node:test';
import { conversationDateMarkers, conversationDateLabel } from '../src/renderer/src/features/chat/lib/conversation-dates.ts';

test('date markers use local calendar boundaries and skip missing or invalid timestamps', () => {
  const first = new Date(2026, 9, 14, 23, 59).toISOString();
  const second = new Date(2026, 9, 15, 0, 1).toISOString();
  assert.deepEqual([...conversationDateMarkers([
    { id: 'one', createdAt: first }, { id: 'missing' }, { id: 'bad', createdAt: 'invalid' },
    { id: 'same', createdAt: first }, { id: 'two', createdAt: second },
  ])], [['one', first], ['two', second]]);
});

test('today and yesterday are calendar days across DST rather than elapsed 24-hour periods', () => {
  const now = new Date(2026, 2, 9, 0, 10);
  assert.equal(conversationDateLabel(new Date(2026, 2, 9, 0, 1).toISOString(), 'en', now), 'Today');
  assert.equal(conversationDateLabel(new Date(2026, 2, 8, 0, 1).toISOString(), 'en', now), 'Yesterday');
  assert.match(conversationDateLabel(new Date(2025, 11, 2).toISOString(), 'en', now), /2025/);
  assert.equal(conversationDateLabel('bad', 'en', now), '');
  assert.equal(conversationDateLabel(new Date(2026, 2, 9).toISOString(), 'zh', now), '今天');
});

test('ordinary chats do not acquire Coordinator calendar markers', () => {
  assert.deepEqual([...conversationDateMarkers([{ id: 'worker', createdAt: '2026-10-04T12:00:00Z' }], false)], []);
});
