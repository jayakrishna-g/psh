import assert from 'node:assert/strict';
import test from 'node:test';

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
});

const {
  MAX_RECENT_CHATS,
  forgetRecentChat,
  forgetWorkspaceRecentChats,
  trackRecentChats,
  useRecentChatsStore,
  withRecentChat,
  withRecentChatTitles,
} = await import('../src/renderer/src/features/chat/state/recent-chats.ts');
const { useActiveChatStore } = await import('../src/renderer/src/state/active-chat-store.ts');

const STORAGE_KEY = 'cairnly:renderer:recent-chats:v1';
type Chat = { workspaceId: string; chatId: string; title: string | null };

test('the most recent chat leads, once, and keeps the title it had', () => {
  let chats: Chat[] = withRecentChat([], { workspaceId: 'w', chatId: 'a', title: 'Fix hover' });
  chats = withRecentChat(chats, { workspaceId: 'w', chatId: 'b', title: null });
  chats = withRecentChat(chats, { workspaceId: 'w', chatId: 'a', title: null });
  assert.deepEqual(chats.map((chat) => [chat.chatId, chat.title]), [['a', 'Fix hover'], ['b', null]]);
  chats = withRecentChat(chats, { workspaceId: 'other', chatId: 'a', title: null });
  assert.equal(chats.length, 3, 'the same id in another project is another chat');

  let many: Chat[] = [];
  for (let index = 0; index < MAX_RECENT_CHATS + 5; index += 1) {
    many = withRecentChat(many, { workspaceId: 'w', chatId: `c${index}`, title: null });
  }
  assert.equal(many.length, MAX_RECENT_CHATS);
  assert.equal(many[0]?.chatId, `c${MAX_RECENT_CHATS + 4}`);

  const titled = withRecentChatTitles(chats, (chat) => (chat.chatId === 'b' ? 'Worktree naming' : null));
  assert.equal(titled.find((chat) => chat.chatId === 'b')?.title, 'Worktree naming');
  assert.equal(withRecentChatTitles(titled, () => null), titled, 'nothing new keeps the same list');
});

test('focused chats are recorded; deleting one or removing its project forgets it', () => {
  useRecentChatsStore.setState({ chats: [] });
  const stop = trackRecentChats();
  const active = useActiveChatStore.getState();
  active.setActive('w1', 'a');
  active.setActive('w1', 'b');
  active.setActive('w2', 'c');
  active.setActive('w1', 'a');
  active.setActive(null, null);
  stop();
  assert.deepEqual(useRecentChatsStore.getState().chats.map((chat) => chat.chatId), ['a', 'c', 'b']);
  assert.match(storage.get(STORAGE_KEY) ?? '', /"chatId":"a"/, 'kept across restarts');

  forgetRecentChat('w1', 'b');
  forgetWorkspaceRecentChats('w2');
  assert.deepEqual(useRecentChatsStore.getState().chats.map((chat) => chat.chatId), ['a']);
});

test('a stored list is cleaned up when it loads', async () => {
  storage.set(STORAGE_KEY, JSON.stringify({
    version: 1,
    state: {
      chats: [
        { workspaceId: 'w', chatId: 'x', title: 7 },
        { broken: true },
        { workspaceId: 'w', chatId: 'x', title: 'duplicate' },
        { workspaceId: 'w', chatId: 'y', title: 'Release notes' },
      ],
    },
  }));
  await useRecentChatsStore.persist.rehydrate();
  assert.deepEqual(useRecentChatsStore.getState().chats, [
    { workspaceId: 'w', chatId: 'x', title: null },
    { workspaceId: 'w', chatId: 'y', title: 'Release notes' },
  ]);
});
