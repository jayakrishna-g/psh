import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

const globals = globalThis as unknown as Record<string, unknown>;
globals.window ??= globalThis;
globals.requestAnimationFrame ??= (callback: (time: number) => void) => setTimeout(() => callback(performance.now()), 0);
globals.cancelAnimationFrame ??= (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle);
// The host bridge the app state subscribes to at import: every call does nothing.
globals.electronAPI = new Proxy({}, { get: () => () => () => {} });

const React = await import('react');
const { mount } = await import('./fixtures/hook-renderer.mts');
const { desktopStreamRegistry } = await import('../src/renderer/src/lib/desktop-stream-manager.ts');
const { useUnreadChatsStore } = await import('../src/renderer/src/state/unread-chats-store.ts');
const {
  ATTENTION_PREFETCH_LIMIT,
  chatsWantingAttention,
  resetAttentionPrefetchForTests,
  useAttentionChatPrefetch,
} = await import('../src/renderer/src/features/chat/hooks/use-chat-prefetch.ts');

const RUNTIME = 'http://127.0.0.1:47195';
(desktopStreamRegistry as unknown as { openChat: () => Promise<void> }).openChat = async () => {};
const reads: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const chatId = url.pathname.split('/').at(-1)!;
  reads.push(chatId);
  return new Response(JSON.stringify({ chat_id: chatId, title: chatId, status: 'active', is_pinned: false, metadata: {}, extra: {}, messages: [] }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
}) as typeof fetch;
process.on('exit', () => { globalThis.fetch = realFetch; });

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

test('only unread chats and chats waiting on the reader are loaded ahead', () => {
  const rows = ['a', 'b', 'c', 'd'].map((chatId) => ({ workspaceId: 'ws', chatId, runtimeUrl: RUNTIME }));
  rows[3] = { ...rows[3]!, runtimeUrl: null as never };
  const picked = chatsWantingAttention(rows, (chatId) => chatId === 'a' || chatId === 'd', (_ws, chatId) => chatId === 'c');
  assert.deepEqual(picked.map((target) => target.chatId), ['a', 'c']);
});

test('a session loads at most the cap ahead, one chat at a time at idle', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const rows = Array.from({ length: ATTENTION_PREFETCH_LIMIT + 3 }, (_, index) => ({
      workspaceId: 'ws', chatId: `chat-${index}`, runtimeUrl: RUNTIME,
    }));
    useUnreadChatsStore.setState({
      activities: Object.fromEntries(rows.map((row) => [row.chatId, {
        workspaceId: 'ws', chatTitle: row.chatId, lastCompletedId: 'done', lastCompletedAt: 1, lastReadId: null,
      }])),
    });
    // A chat already read is not loaded ahead.
    rows.push({ workspaceId: 'ws', chatId: 'chat-read', runtimeUrl: RUNTIME });

    function List() {
      useAttentionChatPrefetch(rows, () => false);
      return null;
    }
    const root = mount(React.createElement(List));
    await settle();
    assert.equal(reads.length, 0, 'nothing is read until the app is idle');
    for (let index = 0; index < rows.length + 2; index += 1) {
      mock.timers.tick(200);
      await settle();
    }
    assert.equal(reads.length, ATTENTION_PREFETCH_LIMIT);
    assert.ok(!reads.includes('chat-read'));
    root.unmount();
    await settle();
  } finally {
    mock.timers.reset();
  }
});

test('a new session after a sign-out gets its own prefetch budget', async () => {
  resetAttentionPrefetchForTests();
  reads.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const listed = (prefix: string) => Array.from({ length: ATTENTION_PREFETCH_LIMIT }, (_, index) => ({
      workspaceId: 'ws', chatId: `${prefix}-${index}`, runtimeUrl: RUNTIME,
    }));
    const unread = (rows: ReturnType<typeof listed>) => useUnreadChatsStore.setState({
      activities: Object.fromEntries(rows.map((row) => [row.chatId, {
        workspaceId: 'ws', chatTitle: row.chatId, lastCompletedId: 'done', lastCompletedAt: 1, lastReadId: null,
      }])),
    });
    const drain = async () => {
      for (let index = 0; index < ATTENTION_PREFETCH_LIMIT + 2; index += 1) {
        mock.timers.tick(200);
        await settle();
      }
    };
    function List({ rows }: { rows: ReturnType<typeof listed> }) {
      useAttentionChatPrefetch(rows, () => false);
      return null;
    }
    const first = listed('a');
    unread(first);
    const root = mount(React.createElement(List, { rows: first }));
    await settle();
    await drain();
    assert.equal(reads.length, ATTENTION_PREFETCH_LIMIT);

    // Signed out and in again: the next session's chats are loaded ahead too.
    desktopStreamRegistry.disconnectAll();
    const second = listed('b');
    unread(second);
    root.update(React.createElement(List, { rows: second }));
    await settle();
    await drain();
    assert.equal(reads.length, ATTENTION_PREFETCH_LIMIT * 2);
    root.unmount();
    await settle();
  } finally {
    mock.timers.reset();
  }
});
