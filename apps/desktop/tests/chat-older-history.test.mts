import assert from 'node:assert/strict';
import test, { afterEach, mock } from 'node:test';

const globals = globalThis as unknown as Record<string, unknown>;
globals.window ??= globalThis;
globals.requestAnimationFrame ??= (callback: (time: number) => void) => setTimeout(() => callback(performance.now()), 0);
globals.cancelAnimationFrame ??= (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle);

const React = await import('react');
const { mount } = await import('./fixtures/hook-renderer.mts');
const { desktopStreamRegistry } = await import('../src/renderer/src/lib/desktop-stream-manager.ts');
const { useHistoryBefore } = await import('../src/renderer/src/features/chat/hooks/use-stream-state.ts');
const {
  OLDER_HISTORY_RETRY_MS,
  loadOlderPage,
  useOlderHistory,
} = await import('../src/renderer/src/features/chat/components/chat-shell/use-older-history.ts');

const RUNTIME = 'http://127.0.0.1:47197';
const target = { workspaceId: 'ws', chatId: 'chat-older', runtimeUrl: RUNTIME };
const record = (cursor: string | null, ...ids: string[]) => ({
  chat_id: target.chatId, title: 'Chat', status: 'active', is_pinned: false, metadata: {}, extra: {},
  history_before: cursor,
  messages: ids.map((id) => ({ message_id: id, chat_id: target.chatId, role: id.startsWith('u') ? 'user' : 'assistant', content: id, metadata: {}, variant_count: 1 })),
});
const page = (before: string | null, ...ids: string[]) => ({ before, messages: record(null, ...ids).messages });
const shownIds = () => desktopStreamRegistry.getState(target).messages.map((message) => message.messageId ?? message.id);

// History reads are answered by the test, one queued reply per request.
type Reply = { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;
const replies: Reply[] = [];
let requests = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  requests += 1;
  const reply = await (replies.shift() ?? { status: 500, body: {} });
  return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
}) as typeof fetch;
process.on('exit', () => { globalThis.fetch = realFetch; });

afterEach(() => {
  replies.length = 0;
  requests = 0;
  desktopStreamRegistry.clearChat(target);
});

// Real timers: the store publishes on animation frames.
const frames = async () => {
  for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setTimeout(resolve, 5));
};

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

test('a page that lands after a sign-out is not written to the chat signed in again', async () => {
  desktopStreamRegistry.hydrateFromRecord(target, record('c2', 'u3', 'a3') as never);
  let answer!: (reply: { status: number; body: unknown }) => void;
  replies.push(new Promise((resolve) => { answer = resolve; }));
  const loading = loadOlderPage(target, 'c2', () => {});
  await settle();

  // Signed out and back in: the same chat and cursor, a new session.
  desktopStreamRegistry.disconnectAll();
  desktopStreamRegistry.hydrateFromRecord(target, record('c2', 'u3', 'a3') as never);
  answer({ status: 200, body: page(null, 'u2', 'a2') });
  await loading;
  assert.deepEqual(shownIds(), ['u3', 'a3']);
  assert.equal(desktopStreamRegistry.getState(target).historyBefore, 'c2');
});

test('a 409 starts over from the newest turns, dropping the earlier pages it invalidated', async () => {
  desktopStreamRegistry.hydrateFromRecord(target, record('c2', 'u3', 'a3') as never);
  replies.push({ status: 200, body: page('c1', 'u2', 'a2') });
  assert.equal(await loadOlderPage(target, 'c2', () => {}), true);
  assert.deepEqual(shownIds(), ['u2', 'a2', 'u3', 'a3']);

  // The chat was edited since: the next page's cursor is stale.
  replies.push({ status: 409, body: { code: 'history_changed', message: 'History changed' } });
  replies.push({ status: 200, body: record('c9', 'u3', 'a3b') });
  assert.equal(await loadOlderPage(target, 'c1', () => {}), true);
  assert.deepEqual(shownIds(), ['u3', 'a3b']);
  assert.equal(desktopStreamRegistry.getState(target).historyBefore, 'c9');
});

test('a 409 recovery still lands when only non-transcript state changed meanwhile', async () => {
  desktopStreamRegistry.hydrateFromRecord(target, record('c2', 'u3', 'a3') as never);
  replies.push({ status: 409, body: { code: 'history_changed', message: 'History changed' } });
  let answer!: (reply: { status: number; body: unknown }) => void;
  replies.push(new Promise((resolve) => { answer = resolve; }));
  const loading = loadOlderPage(target, 'c2', () => {});
  await settle();

  // A summary or task update arrives; the transcript itself does not move.
  const chat = desktopStreamRegistry.getState(target).chat!;
  desktopStreamRegistry.updateChat(target, { ...chat, title: 'Renamed' });
  answer({ status: 200, body: record('c9', 'u3', 'a3b') });
  assert.equal(await loading, true);
  assert.deepEqual(shownIds(), ['u3', 'a3b']);
  assert.equal(desktopStreamRegistry.getState(target).historyBefore, 'c9');
});

test('a 409 recovery read that a finished turn outran does not replace it', async () => {
  desktopStreamRegistry.hydrateFromRecord(target, record('c2', 'u3', 'a3') as never);
  replies.push({ status: 409, body: { code: 'history_changed', message: 'History changed' } });
  let answer!: (reply: { status: number; body: unknown }) => void;
  replies.push(new Promise((resolve) => { answer = resolve; }));
  const loading = loadOlderPage(target, 'c2', () => {});
  await settle();

  // A turn finishes while the newest turns are being read again.
  desktopStreamRegistry.hydrateFromRecord(target, record('c2', 'u3', 'a3', 'u4', 'a4') as never);
  answer({ status: 200, body: record('c1', 'u3', 'a3') });
  await assert.rejects(loading);
  assert.deepEqual(shownIds(), ['u3', 'a3', 'u4', 'a4']);
});

test('a page dropped for a sign-out does not stop the same cursor paging later', async () => {
  desktopStreamRegistry.hydrateFromRecord(target, record('c2', 'u3', 'a3') as never);
  let answer!: (reply: { status: number; body: unknown }) => void;
  replies.push(new Promise((resolve) => { answer = resolve; }));
  replies.push({ status: 200, body: page(null, 'u2', 'a2') });

  function Reader() {
    const historyBefore = useHistoryBefore(target.workspaceId, target.chatId);
    useOlderHistory({ target, historyBefore, nearTop: true, beforePrepend: () => {} });
    return null;
  }
  const container = mount(React.createElement(Reader));
  await frames();
  assert.equal(requests, 1);

  // Signed out and back in while the page was in flight: it is dropped, and
  // the chat, open again at the same cursor, still pages.
  desktopStreamRegistry.disconnectAll();
  desktopStreamRegistry.hydrateFromRecord(target, record('c2', 'u3', 'a3') as never);
  answer({ status: 200, body: page(null, 'u1', 'a1') });
  await frames();
  assert.equal(requests, 2);
  assert.deepEqual(shownIds(), ['u2', 'a2', 'u3', 'a3']);
  container.unmount();
  await frames();
});

test('a failed page is retried once its back-off ends, while the reader stays at the top', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    desktopStreamRegistry.hydrateFromRecord(target, record('c2', 'u3', 'a3') as never);
    replies.push({ status: 400, body: { code: 'bad_request', message: 'temporarily unavailable' } });
    replies.push({ status: 200, body: page(null, 'u2', 'a2') });

    function Reader() {
      // The cursor comes from the store, as in the transcript.
      const historyBefore = useHistoryBefore(target.workspaceId, target.chatId);
      useOlderHistory({ target, historyBefore, nearTop: true, beforePrepend: () => {} });
      return null;
    }
    const container = mount(React.createElement(Reader));
    await settle();
    assert.equal(requests, 1);
    assert.deepEqual(shownIds(), ['u3', 'a3']);

    // Nothing scrolls; only time passes.
    mock.timers.tick(OLDER_HISTORY_RETRY_MS);
    await settle();
    assert.equal(requests, 2);
    assert.deepEqual(shownIds(), ['u2', 'a2', 'u3', 'a3']);
    container.unmount();
    await settle();
  } finally {
    mock.timers.reset();
  }
});

test('a hidden pane pages no further until it is shown again', async () => {
  // Open in a pane, as a transcript that pages is: its state reaches the store each frame.
  const { useActiveChatStore } = await import('../src/renderer/src/state/active-chat-store.ts');
  useActiveChatStore.getState().setOpenedChats([{ workspaceId: target.workspaceId, chatId: target.chatId }]);
  desktopStreamRegistry.hydrateFromRecord(target, record('c3', 'u4', 'a4') as never);
  let answer!: (reply: { status: number; body: unknown }) => void;
  replies.push(new Promise((resolve) => { answer = resolve; }));
  replies.push({ status: 200, body: page(null, 'u2', 'a2') });

  function Reader({ visible }: { visible: boolean }) {
    const historyBefore = useHistoryBefore(target.workspaceId, target.chatId);
    useOlderHistory({ target, historyBefore, nearTop: true, visible, beforePrepend: () => {} });
    return null;
  }
  const container = mount(React.createElement(Reader, { visible: true }));
  await frames();
  assert.equal(requests, 1);
  // The reader moves to another tab: the page in flight lands, the next waits.
  container.update(React.createElement(Reader, { visible: false }));
  await frames();
  answer({ status: 200, body: page('c2', 'u3', 'a3') });
  await frames();
  assert.equal(requests, 1);
  assert.deepEqual(shownIds(), ['u3', 'a3', 'u4', 'a4']);

  container.update(React.createElement(Reader, { visible: true }));
  await frames();
  assert.equal(requests, 2);
  assert.deepEqual(shownIds(), ['u2', 'a2', 'u3', 'a3', 'u4', 'a4']);
  container.unmount();
  await frames();
  useActiveChatStore.getState().clear();
});
