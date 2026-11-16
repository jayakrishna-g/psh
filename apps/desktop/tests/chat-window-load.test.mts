import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';

const globals = globalThis as unknown as Record<string, unknown>;
globals.window ??= globalThis;
globals.requestAnimationFrame ??= (callback: (time: number) => void) => setTimeout(() => callback(performance.now()), 0);
globals.cancelAnimationFrame ??= (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle);

const { desktopStreamRegistry } = await import('../src/renderer/src/lib/desktop-stream-manager.ts');
const { prefetchChat, refreshChat } = await import('../src/renderer/src/features/chat/hooks/use-chat-hydration.ts');
const { chatStreamKey, useChatStreamStore } = await import('../src/renderer/src/features/chat/state/chat-stream-store.ts');

const RUNTIME = 'http://127.0.0.1:47198';
const target = { workspaceId: 'ws', chatId: 'chat-window', runtimeUrl: RUNTIME };
const approval = { kind: 'approval', request_id: 'req-1', tool_calls: [{ tool_call_id: 'call-1', tool_name: 'write_file' }] };
const record = (ids: string[], extra: Record<string, unknown> = {}) => ({
  chat_id: target.chatId, title: 'Chat', status: 'active', is_pinned: false, metadata: {}, extra: {},
  messages: ids.map((id) => ({ message_id: id, chat_id: target.chatId, role: id.startsWith('u') ? 'user' : 'assistant', content: id, metadata: {}, variant_count: 1 })),
  ...extra,
});
const shownIds = () => desktopStreamRegistry.getState(target).messages.map((message) => message.messageId ?? message.id);
const pendingInStore = () => useChatStreamStore.getState().pendingDeferredByChatId[chatStreamKey('ws', target.chatId)] ?? null;

// The room join always succeeds; each record read waits for the test to answer it.
(desktopStreamRegistry as unknown as { openChat: () => Promise<void> }).openChat = async () => {};
const pending: Array<(body: unknown) => void> = [];
const reads: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => (reads.push(input instanceof Request ? input.url : String(input)), new Response(JSON.stringify(await new Promise((resolve) => { pending.push(resolve); })), {
  status: 200, headers: { 'Content-Type': 'application/json' },
}))) as typeof fetch;
process.on('exit', () => { globalThis.fetch = realFetch; });

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

afterEach(() => {
  pending.length = 0;
  reads.length = 0;
  desktopStreamRegistry.clearChat(target);
});

test('a load that live events outran keeps the turn they added', async () => {
  const opening = prefetchChat(target);
  await settle();
  // A turn runs and finishes (live events) while the read is in flight.
  desktopStreamRegistry.hydrateFromRecord(target, record(['u1', 'a1', 'u2', 'a2']) as never);
  pending.shift()!(record(['u1', 'a1']));
  await opening;
  assert.equal(pending.length, 0, 'one read: the record and the newer turn are joined');
  assert.deepEqual(shownIds(), ['u1', 'a1', 'u2', 'a2']);
});

test('an approval in the record shows after a window load and survives switching away and back', async () => {
  const opening = prefetchChat(target);
  await settle();
  pending.shift()!(record(['u1', 'a1'], { history_before: 'cursor-1', pending_deferred: approval }));
  await opening;
  await settle();
  assert.equal(pendingInStore()?.request_id, 'req-1');

  // Away to another chat and back: shown from memory, nothing read again.
  await prefetchChat(target);
  await settle();
  assert.equal(pending.length, 0);
  assert.equal(pendingInStore()?.request_id, 'req-1');
});

test('a load that an approval outran keeps it', async () => {
  const opening = prefetchChat(target);
  await settle();
  // The approval arrives (live) before the older record does.
  desktopStreamRegistry.hydrateFromRecord(target, record(['u1'], { pending_deferred: approval }) as never);
  pending.shift()!(record(['u1']));
  await opening;
  await settle();
  assert.equal(desktopStreamRegistry.getState(target).pendingDeferred?.request_id, 'req-1');
  assert.equal(pendingInStore()?.request_id, 'req-1');
});

test('a refresh reads the newest turns again and keeps the earlier ones paged in', async () => {
  const opening = prefetchChat(target);
  await settle();
  pending.shift()!(record(['u2', 'a2'], { history_before: 'cursor-1' }));
  await opening;
  desktopStreamRegistry.prependHistory(target, 'cursor-1', { messages: record(['u1', 'a1']).messages as never, before: null });
  assert.deepEqual(shownIds(), ['u1', 'a1', 'u2', 'a2']);

  // Focus comes back after a turn ran elsewhere.
  reads.length = 0;
  const refreshing = refreshChat(target);
  await settle();
  pending.shift()!(record(['u2', 'a2', 'u3', 'a3'], { history_before: 'cursor-1' }));
  await refreshing;
  assert.equal(reads.length, 1);
  assert.match(reads[0]!, /[?&]turns=\d+/, 'the window, not the whole history');
  assert.deepEqual(shownIds(), ['u1', 'a1', 'u2', 'a2', 'u3', 'a3']);
});
