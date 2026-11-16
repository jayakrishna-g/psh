import assert from 'node:assert/strict';
import test from 'node:test';

const writes: string[] = [];
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: () => null,
    setItem: (key: string) => { writes.push(key); },
    removeItem: () => {},
  },
});

const {
  countUnreadChatActivities,
  listUnreadChatActivities,
  useUnreadChatsStore,
} = await import(
  '../src/renderer/src/state/unread-chats-store.ts'
);

const completion = {
  type: 'turn.completed' as const,
  id: 'assistant-1',
  occurredAt: 123,
  workspaceId: 'workspace-1',
  chatId: 'chat-1',
  chatTitle: 'Compile the app',
};

test('activity no-op actions avoid persisted localStorage writes', () => {
  useUnreadChatsStore.setState({ activities: {} });
  writes.length = 0;

  useUnreadChatsStore.getState().markRead('missing');
  useUnreadChatsStore.getState().removeChat('missing');
  useUnreadChatsStore.getState().removeWorkspace('missing');
  assert.equal(writes.length, 0);

  useUnreadChatsStore.getState().recordCompletion(completion, true);
  assert.equal(writes.length, 1);
  writes.length = 0;

  useUnreadChatsStore.getState().recordCompletion(completion, true);
  useUnreadChatsStore.getState().markRead('chat-1', 'workspace-1');
  assert.equal(writes.length, 0);
});

test('tray unread projection counts chats with unseen completions', () => {
  useUnreadChatsStore.setState({ activities: {} });
  useUnreadChatsStore.getState().recordCompletion(completion, false);
  useUnreadChatsStore.getState().recordCompletion({
    ...completion,
    id: 'assistant-2',
    chatId: 'chat-2',
  }, true);

  assert.equal(countUnreadChatActivities(useUnreadChatsStore.getState().activities), 1);
  assert.deepEqual(listUnreadChatActivities(useUnreadChatsStore.getState().activities), [{
    chatId: 'chat-1',
    workspaceId: 'workspace-1',
    title: 'Compile the app',
  }]);
});

test('a focused second observer can mark the same completion read without creating another turn', async () => {
  useUnreadChatsStore.setState({ activities: {} });
  await useUnreadChatsStore.getState().recordCompletion(completion, false);
  await useUnreadChatsStore.getState().recordCompletion(completion, true);
  assert.equal(countUnreadChatActivities(useUnreadChatsStore.getState().activities), 0);
  assert.equal(useUnreadChatsStore.getState().activities['chat-1'].lastCompletedId, 'assistant-1');
});

test('a delayed older completion cannot replace a newer turn or resurrect its unread badge', async () => {
  useUnreadChatsStore.setState({ activities: {} });
  await useUnreadChatsStore.getState().recordCompletion({ ...completion, id: 'assistant-2', occurredAt: 124 }, true);
  await useUnreadChatsStore.getState().recordCompletion(completion, false);
  assert.equal(useUnreadChatsStore.getState().activities['chat-1'].lastCompletedId, 'assistant-2');
  assert.equal(countUnreadChatActivities(useUnreadChatsStore.getState().activities), 0);
});
