import assert from 'node:assert/strict';
import test from 'node:test';

// A renderer without Web Locks: the store rereads storage before each write.
const stored = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  },
});
Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });

// Before per-account keys, every account's cursors shared this one.
const SHARED = 'cairnly:renderer:unread-chats:v1';
const record = (chatId: string, title: string) => JSON.stringify({ version: 4, state: { activities: {
  [chatId]: { workspaceId: 'w', chatTitle: title, lastCompletedId: `${chatId}-turn`, lastCompletedAt: 1, lastReadId: null },
} } });
stored.set(SHARED, record('chat-1', 'Compile the app'));

const { useUnreadChatsStore } = await import('../src/renderer/src/state/unread-chats-store.ts');

test('the first account after the upgrade keeps the shared unread record, and the shared key is deleted', async () => {
  await useUnreadChatsStore.getState().setUserId('alice');
  assert.equal(useUnreadChatsStore.getState().activities['chat-1']?.lastCompletedId, 'chat-1-turn');
  assert.equal(stored.has(SHARED), false);
  assert.equal(stored.get(`${SHARED}:alice`), record('chat-1', 'Compile the app'));

  await useUnreadChatsStore.getState().setUserId('bob');
  assert.deepEqual(useUnreadChatsStore.getState().activities, {});
});

test('a shared record written again later never replaces an account\'s own', async () => {
  stored.set(SHARED, record('chat-2', 'Stale'));
  await useUnreadChatsStore.getState().setUserId('alice');
  assert.deepEqual(Object.keys(useUnreadChatsStore.getState().activities), ['chat-1']);
  assert.equal(stored.has(SHARED), false);
});

test('rereading unchanged storage keeps the same activities object', async () => {
  await useUnreadChatsStore.getState().setUserId('carol');
  await useUnreadChatsStore.getState().recordCompletion({
    type: 'turn.completed', id: 'turn-1', occurredAt: 1, workspaceId: 'w', chatId: 'chat-3', chatTitle: 'Review',
  }, false);
  const activities = useUnreadChatsStore.getState().activities;
  // A locked write that changes nothing still rereads storage first.
  await useUnreadChatsStore.getState().removeChat('missing');
  assert.equal(useUnreadChatsStore.getState().activities, activities);
});
