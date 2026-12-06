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

const { QueryClient } = await import('@tanstack/react-query');
const { parsePaletteQuery, searchPaletteChats } = await import(
  '../src/renderer/src/features/command-palette/lib/palette-search.ts'
);
const { knownChatEntries, recentChatEntries } = await import('../src/renderer/src/features/chat/lib/chat-entries.ts');
const { useRecentChatsStore } = await import('../src/renderer/src/features/chat/state/recent-chats.ts');
const { queryKeys } = await import('../src/renderer/src/lib/query-keys.ts');

const summary = (chat_id: string, title: string | null, updated_at: string) => ({ chat_id, title, updated_at });

test('@ opens the chats mode of the palette', () => {
  assert.deepEqual(parsePaletteQuery('@ release'), { mode: 'chats', search: 'release' });
  assert.deepEqual(parsePaletteQuery('@'), { mode: 'chats', search: '' });
  assert.equal(parsePaletteQuery('release @notes').mode, 'all', 'only a leading @ switches mode');
});

test('the palette lists recent chats first, then every other loaded chat by activity', () => {
  const client = new QueryClient();
  client.setQueryData(queryKeys.workspaces(), [{ id: 'cairnly', label: 'cairnly' }, { id: 'docs', label: 'docs' }]);
  client.setQueryData(queryKeys.workspaceChats('http://runtime', 'cairnly', 0, 20), {
    pinnedChats: [summary('pinned', 'Pinned plan', '2026-09-01T00:00:00Z')],
    recentChats: [
      summary('a', 'Fix sidebar hover', '2026-09-28T10:00:00Z'),
      summary('old', 'Old spike', '2026-08-01T00:00:00Z'),
    ],
    hasMore: false,
  });
  // A longer page of the same list must not list its chats twice.
  client.setQueryData(queryKeys.workspaceChats('http://runtime', 'cairnly', 0, 40), {
    pinnedChats: [],
    recentChats: [summary('old', 'Old spike', '2026-08-01T00:00:00Z')],
    hasMore: false,
  });
  client.setQueryData(queryKeys.workspaceChats('http://runtime', 'docs', 0, 20), {
    pinnedChats: [],
    recentChats: [summary('notes', null, '2026-09-27T00:00:00Z')],
    hasMore: false,
  });
  useRecentChatsStore.setState({
    chats: [
      { workspaceId: 'docs', chatId: 'notes', title: 'Release notes' },
      { workspaceId: 'cairnly', chatId: 'a', title: null },
    ],
  });

  const entries = knownChatEntries(client, { workspaceId: 'cairnly', chatId: 'a' }, 'New chat');
  assert.deepEqual(entries.map((entry) => [entry.chatId, entry.title, entry.workspaceLabel, entry.current]), [
    ['notes', 'Release notes', 'docs', false],
    ['a', 'Fix sidebar hover', 'cairnly', true],
    ['pinned', 'Pinned plan', 'cairnly', false],
    ['old', 'Old spike', 'cairnly', false],
  ]);
  // A held switch walks only the recent ones; their titles were remembered.
  assert.deepEqual(recentChatEntries(client, null, 'New chat').map((entry) => entry.chatId), ['notes', 'a']);
  assert.equal(useRecentChatsStore.getState().chats[1]?.title, 'Fix sidebar hover');

  assert.deepEqual(searchPaletteChats(entries, 'hover').map((entry) => entry.chatId), ['a']);
  assert.deepEqual(searchPaletteChats(entries, 'docs').map((entry) => entry.chatId), ['notes'], 'the project matches too');
  assert.equal(searchPaletteChats(entries, '', 2).length, 2);
});

test('the palette also lists the chats the flat Projects list loaded', () => {
  const client = new QueryClient();
  client.setQueryData(queryKeys.workspaces(), [{ id: 'cairnly', label: 'cairnly' }, { id: 'docs', label: 'docs' }]);
  client.setQueryData(queryKeys.crossProjectChats('http://runtime', ['docs', 'cairnly'], '0.0', 30, 'recent'), {
    chats: [
      { ...summary('flat-a', 'Across projects', '2026-09-28T09:00:00Z'), workspace_id: 'cairnly' },
      { ...summary('flat-b', null, '2026-09-20T00:00:00Z'), workspace_id: 'docs' },
      // Without its project, a row has nowhere to open.
      summary('stray', 'No project', '2026-09-29T00:00:00Z'),
    ],
    hasMore: false,
  });
  useRecentChatsStore.setState({ chats: [{ workspaceId: 'cairnly', chatId: 'flat-a', title: null }] });

  const entries = knownChatEntries(client, null, 'New chat');
  assert.deepEqual(entries.map((entry) => [entry.chatId, entry.title, entry.workspaceLabel]), [
    ['flat-a', 'Across projects', 'cairnly'],
    ['flat-b', 'New chat', 'docs'],
  ]);
});
