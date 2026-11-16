/**
 * Piece C — chat-stream-store invariants.
 *
 * Verifies the stable-shape array + keyed streaming-content cache + identity-stable
 * `chatsById` and `activeStreamingChatIds` writes. These are the
 * renderer-side guarantees the bubble/list/sidebar memoization relies on.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EMPTY_STREAM_STATE,
  type ChatStreamState,
} from '../../../packages/runtime-bindings/src/streaming-core/stream-manager.ts';
import type { StructuredMessage } from '../../../packages/runtime-bindings/src/chat/structured.ts';
import type { ChatSummary } from '../../../packages/runtime-bindings/src/core/types.ts';
import {
  chatStreamKey,
  getStreamingContentSnapshot,
  getTranscriptRowKey,
  subscribeStreamingContent,
  useChatStreamStore,
} from '../src/renderer/src/features/chat/state/chat-stream-store.ts';
import { projectPetNotifications, projectPetWorkingChatKeys } from '../src/renderer/src/features/desktop-pet/pet-notifications.ts';

const WORKSPACE_ID = 'ws-1';
const CHAT_KEY = chatStreamKey(WORKSPACE_ID, 'chat-1');

test('foreground output and handoff controls update without another chat event', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();
  const initial = streamState({ status: 'streaming', messages: [message('assistant', 'assistant', '')],
    streamingMessageId: 'assistant' });
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', initial);
  const execution = { exec_id: 'exec-live', tool_call_id: 'tool-1', command: 'sleep 30',
    output: 'started', running: true, can_background: true, exit_code: null };
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', { ...initial, foregroundExecs: [execution] });
  assert.equal(useChatStreamStore.getState().foregroundExecsByChatId[CHAT_KEY][0]?.can_background, true);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', { ...initial,
    foregroundExecs: [{ ...execution, output: 'progress' }] });
  assert.equal(useChatStreamStore.getState().foregroundExecsByChatId[CHAT_KEY][0]?.output, 'progress');
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', { ...initial,
    foregroundExecs: [{ ...execution, running: false, can_background: false, shell_id: 'bg_1' }] });
  const finished = useChatStreamStore.getState().foregroundExecsByChatId[CHAT_KEY][0];
  assert.equal(finished.running, false);
  assert.equal(finished.shell_id, 'bg_1');
});

function message(
  id: string,
  role: StructuredMessage['role'],
  content: string,
  extras: Partial<StructuredMessage> = {},
): StructuredMessage {
  return {
    id,
    role,
    content,
    contentParts: [{ type: 'text', content }],
    ...extras,
  };
}

function streamState(patch: Partial<ChatStreamState>): ChatStreamState {
  return {
    ...EMPTY_STREAM_STATE,
    subAgentTasks: {},
    ...patch,
  };
}

function chatSummary(id: string, title: string): ChatSummary {
  return {
    chat_id: id,
    title,
    status: 'open',
    workspace_id: 'ws-1',
    extra: {},
    composer_preferences: { mode: 'agent' },
  } as ChatSummary;
}

test('command-only output updates reach terminal subscribers without rebuilding the transcript', (t) => {
  const store = useChatStreamStore.getState();
  store.resetForTests();
  t.after(() => store.resetForTests());
  const baseline = streamState({
    status: 'streaming', streamingMessageId: 'assistant',
    messages: [message('assistant', 'assistant', '', { contentParts: [{
      type: 'tool_call', id: 'cmd', name: 'execute', args: '{"command":"npm test"}', state: 'running',
    }] })],
  });
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', baseline);
  const transcript = useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY];
  let notifications = 0;
  const unsubscribe = useChatStreamStore.subscribe(() => { notifications += 1; });
  t.after(unsubscribe);
  const exec = { exec_id: 'exec', tool_call_id: 'cmd', command: 'npm test', running: true, exit_code: null };
  for (const output of ['Building', 'Building\n12 tests passed']) {
    store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', { ...baseline, foregroundExecs: [{ ...exec, output }] });
    const state = useChatStreamStore.getState();
    assert.deepEqual(state.foregroundExecsByChatId[CHAT_KEY]?.map((call) => call.output), [output]);
    assert.equal(state.messageArraysByChatId[CHAT_KEY], transcript);
  }
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', { ...baseline, foregroundExecs: [{ ...exec, output: 'Done', running: false, exit_code: 0 }] });
  assert.equal(useChatStreamStore.getState().foregroundExecsByChatId[CHAT_KEY]?.[0]?.running, false);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', { ...baseline, foregroundExecs: [] });
  assert.deepEqual(useChatStreamStore.getState().foregroundExecsByChatId[CHAT_KEY], []);
  assert.equal(notifications, 4);
});

test('committed replies keep their render key while exposing the durable message ID', (t) => {
  const store = useChatStreamStore.getState();
  store.resetForTests();
  t.after(() => store.resetForTests());
  const pending = streamState({ status: 'streaming', activeStreamId: 'turn', streamingMessageId: 'pending', messages: [message('pending', 'assistant', 'Answer')] });
  const committed = streamState({ ...pending, streamingMessageId: 'stored', messages: [message('stored', 'assistant', 'Answer', { messageId: 'stored' })] });
  const renderKey = getTranscriptRowKey;
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', pending);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', committed);
  assert.equal(renderKey(WORKSPACE_ID, 'chat-1', 'stored'), 'pending');
  assert.equal(useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY]?.[0]?.id, 'stored');
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', { ...committed, status: 'done', streamingMessageId: null, activeStreamId: null });
  assert.equal(renderKey(WORKSPACE_ID, 'chat-1', 'stored'), 'pending');
  assert.equal(renderKey('another-workspace', 'chat-1', 'stored'), 'stored');
  store.clearChat(WORKSPACE_ID, 'chat-1');
  assert.equal(renderKey(WORKSPACE_ID, 'chat-1', 'stored'), 'stored');
});

test('a commit coalesced with done keeps its key, while a different turn keeps its own identity', (t) => {
  const store = useChatStreamStore.getState();
  store.resetForTests();
  t.after(() => store.resetForTests());
  const pending = streamState({ status: 'streaming', activeStreamId: 'turn', streamingMessageId: 'pending', messages: [message('pending', 'assistant', 'Answer')] });
  const committed = streamState({ ...pending, status: 'done', streamingMessageId: null, activeStreamId: null, messages: [message('stored', 'assistant', 'Answer', { messageId: 'stored' })] });
  const renderKey = (id: string) => getTranscriptRowKey(WORKSPACE_ID, 'chat-1', id);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', pending);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', committed);
  assert.equal(renderKey('stored'), 'pending');
  store.resetForTests();
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', pending);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', { ...committed, status: 'streaming', streamingMessageId: 'stored', activeStreamId: 'another-turn' });
  assert.equal(renderKey('stored'), 'stored');
});

test('a status row coalesced before a committed reply does not change the reply render key', (t) => {
  const store = useChatStreamStore.getState();
  store.resetForTests();
  t.after(() => store.resetForTests());
  const pending = streamState({ status: 'streaming', activeStreamId: 'turn', streamingMessageId: 'pending', messages: [message('pending', 'assistant', 'Answer')] });
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', pending);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', { ...pending, streamingMessageId: 'stored', messages: [
    message('notice', 'status', 'Switched model'),
    message('stored', 'assistant', 'Answer', { messageId: 'stored' }),
  ] });
  assert.equal(getTranscriptRowKey(WORKSPACE_ID, 'chat-1', 'stored'), 'pending');
});

test('Pet task count follows live stream admission, input pauses, recovery, completion and errors', (t) => {
  const store = useChatStreamStore.getState();
  store.resetForTests();
  t.after(() => store.resetForTests());
  const running = () => {
    const state = useChatStreamStore.getState();
    return projectPetWorkingChatKeys(state.activeStreamingChatIds, projectPetNotifications({}, state).waiting);
  };
  assert.deepEqual(running(), []);
  for (const status of ['submitted', 'streaming'] as const) {
    store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({ status }));
    assert.deepEqual(running(), [CHAT_KEY]);
  }
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming', pendingDeferred: { kind: 'approval', tool_calls: [] },
  }));
  assert.equal(useChatStreamStore.getState().activeStreamingChatIds.has(CHAT_KEY), true);
  assert.deepEqual(running(), [], 'a deferred approval is not an actively working task');
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({ status: 'streaming' }));
  assert.deepEqual(running(), [CHAT_KEY], 'resolved input resumes the count');
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({ status: 'done' }));
  assert.deepEqual(running(), []);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({ status: 'streaming' }));
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({ status: 'error' }));
  assert.deepEqual(running(), []);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({ status: 'submitted' }));
  store.clearChat(WORKSPACE_ID, 'chat-1');
  assert.deepEqual(running(), [], 'clearing an unmounted chat cannot leave a stale count');
});

test('messageArraysByChatId preserves reference across pure streaming deltas (same streamingId, same shape)', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();

  const msgs1 = [
    message('user-1', 'user', 'hi'),
    message('asst-1', 'assistant', 'par'),
  ];
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: msgs1,
    streamingMessageId: 'asst-1',
  }));
  const arr1 = useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY];
  assert.ok(arr1, 'array exists');

  // Same shape, only the streaming row's content (and object identity) changed.
  const msgs2 = [
    msgs1[0], // unchanged identity preserved by the builder
    message('asst-1', 'assistant', 'partial'),
  ];
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: msgs2,
    streamingMessageId: 'asst-1',
  }));
  const arr2 = useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY];

  assert.strictEqual(arr2, arr1, 'array reference preserved across streaming deltas');
});

test('keyed streaming content updates per delta when the messages array reference is preserved', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();

  const user = message('user-1', 'user', 'hi');
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [user, message('asst-1', 'assistant', 'a')],
    streamingMessageId: 'asst-1',
  }));
  const snap1 = getStreamingContentSnapshot(WORKSPACE_ID, 'chat-1');
  assert.equal(snap1?.content, 'a');

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [user, message('asst-1', 'assistant', 'ab')],
    streamingMessageId: 'asst-1',
  }));
  const snap2 = getStreamingContentSnapshot(WORKSPACE_ID, 'chat-1');
  assert.equal(snap2?.content, 'ab', 'streaming snapshot reflects the latest delta');

  // And the array reference should STILL be preserved (regression guard for the win we get from C).
  const arr1 = useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY];
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [user, message('asst-1', 'assistant', 'abc')],
    streamingMessageId: 'asst-1',
  }));
  const arr2 = useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY];
  assert.strictEqual(arr2, arr1, 'array reference preserved across multiple deltas');
});

test('pure streaming-content deltas do not notify global chat-store subscribers', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();

  const user = message('user-1', 'user', 'hi');
  const subAgentTasks = {};
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [user, message('asst-1', 'assistant', 'a')],
    streamingMessageId: 'asst-1',
    subAgentTasks,
  }));

  let globalNotifications = 0;
  let streamingNotifications = 0;
  const unsubscribe = useChatStreamStore.subscribe(() => {
    globalNotifications += 1;
  });
  const unsubscribeStreaming = subscribeStreamingContent(
    WORKSPACE_ID,
    'chat-1',
    () => {
      streamingNotifications += 1;
    },
  );

  for (const content of ['ab', 'abc', 'abcd']) {
    store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
      status: 'streaming',
      messages: [user, message('asst-1', 'assistant', content)],
      streamingMessageId: 'asst-1',
      subAgentTasks,
    }));
  }
  unsubscribe();
  unsubscribeStreaming();

  assert.equal(
    globalNotifications,
    0,
    'content-only deltas should wake the keyed streaming bubble, not every chat-store selector',
  );
  assert.equal(streamingNotifications, 3, 'the active bubble receives every changed snapshot');
  assert.equal(
    getStreamingContentSnapshot(WORKSPACE_ID, 'chat-1')?.content,
    'abcd',
  );
});

test('keyed streaming content carries live LLM retry status without changing transcript shape', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();
  const messages = [
    message('user-1', 'user', 'hi'),
    {
      id: 'asst-1',
      role: 'assistant' as const,
      content: '',
      contentParts: [],
    },
  ];

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages,
    streamingMessageId: 'asst-1',
    llmRetryStatus: {
      message: 'Model temporarily unavailable — retrying 1/4…',
      messages: ['Model temporarily unavailable — retrying 1/4…'],
      exhausted: false,
      retryAttempt: 1,
      maxRetries: 4,
      waitSeconds: 0.5,
    },
  }));
  const messagesWithRetry = useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY];
  const retrySnapshot = getStreamingContentSnapshot(WORKSPACE_ID, 'chat-1');
  assert.equal(retrySnapshot?.llmRetryStatus?.retryAttempt, 1);

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages,
    streamingMessageId: 'asst-1',
    llmRetryStatus: null,
  }));
  const messagesAfterRetry = useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY];
  const recoveredSnapshot = getStreamingContentSnapshot(WORKSPACE_ID, 'chat-1');
  assert.strictEqual(messagesAfterRetry, messagesWithRetry);
  assert.equal(recoveredSnapshot?.llmRetryStatus, null);
});

test('keyed streaming content carries live runtime progress without changing transcript shape', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();
  const messages = [
    message('user-1', 'user', 'hi'),
    {
      id: 'asst-1',
      role: 'assistant' as const,
      content: '',
      contentParts: [],
    },
  ];

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages,
    streamingMessageId: 'asst-1',
  }));
  const messagesBeforeProgress = useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY];

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages,
    streamingMessageId: 'asst-1',
    runtimeStatusMessage: 'Requesting completion from llm-1.',
  }));
  const messagesWithProgress = useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY];
  const progressSnapshot = getStreamingContentSnapshot(WORKSPACE_ID, 'chat-1');

  assert.strictEqual(messagesWithProgress, messagesBeforeProgress);
  assert.equal(progressSnapshot?.runtimeStatusMessage, 'Requesting completion from llm-1.');
  assert.equal(progressSnapshot?.isEmpty, true);
});

test('same-id NON-streaming row update forces a new array reference (handlePlanSaved regression)', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();

  const planV1: StructuredMessage = {
    id: 'plan-row',
    role: 'plan',
    content: '',
    contentParts: [],
    plan: { slug: 'p', name: 'Initial', isActive: false },
  } as StructuredMessage;
  const planV2: StructuredMessage = {
    id: 'plan-row', // SAME id
    role: 'plan',
    content: '',
    contentParts: [],
    plan: { slug: 'p', name: 'Updated', isActive: true }, // NEW object, NEW content
  } as StructuredMessage;
  const user = message('user-1', 'user', 'hi');
  const asst = message('asst-1', 'assistant', 'partial');

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [user, planV1, asst],
    streamingMessageId: 'asst-1',
  }));
  const arr1 = useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY];

  // Plan card re-saved in place — SAME id, NEW object identity, NOT the streaming row.
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [user, planV2, asst],
    streamingMessageId: 'asst-1',
  }));
  const arr2 = useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY];

  assert.notStrictEqual(
    arr2,
    arr1,
    'same-id non-streaming update must publish a new array, or React will never see it',
  );
  assert.equal(
    (arr2?.[1] as StructuredMessage).plan?.name,
    'Updated',
    'updated plan visible in the new array',
  );
});

test('plan review state is derived once per transcript-shape change', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();

  const user = message('user-1', 'user', 'hi');
  const planV1: StructuredMessage = {
    id: 'plan-row',
    role: 'plan',
    content: '',
    contentParts: [],
    plan: { slug: 'p', name: 'Plan', isActive: false },
  } as StructuredMessage;
  const subAgentTasks = {};

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [user, planV1, message('asst-1', 'assistant', 'a')],
    streamingMessageId: 'asst-1',
    subAgentTasks,
  }));
  const derived1 = useChatStreamStore.getState().planReviewStateByChatId;
  assert.equal(derived1[CHAT_KEY], false);

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [user, planV1, message('asst-1', 'assistant', 'ab')],
    streamingMessageId: 'asst-1',
    subAgentTasks,
  }));
  const derived2 = useChatStreamStore.getState().planReviewStateByChatId;
  assert.strictEqual(derived2, derived1, 'pure assistant deltas do not rederive plan state');

  const planV2 = {
    ...planV1,
    plan: { ...planV1.plan!, isActive: true },
  };
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [user, planV2, message('asst-1', 'assistant', 'ab')],
    streamingMessageId: 'asst-1',
    subAgentTasks,
  }));
  const derived3 = useChatStreamStore.getState().planReviewStateByChatId;
  assert.notStrictEqual(derived3, derived2);
  assert.equal(derived3[CHAT_KEY], true);
});

test('streaming row at a non-trailing position still keys the wrapper correctly via id', () => {
  // Verifies the wrapper-selection invariant: streaming row may be in the
  // middle of the list (e.g. plan card or tool row landed after it).
  const store = useChatStreamStore.getState();
  store.resetForTests();

  const user = message('user-1', 'user', 'hi');
  const asst = message('asst-1', 'assistant', 'streaming');
  const planRow: StructuredMessage = {
    id: 'plan-row',
    role: 'plan',
    content: '',
    contentParts: [],
    plan: { slug: 'p', name: 'Plan', isActive: true },
  } as StructuredMessage;

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [user, asst, planRow], // streaming row in the middle... wait, asst is index 1 here
    streamingMessageId: 'asst-1',
  }));
  const snap = getStreamingContentSnapshot(WORKSPACE_ID, 'chat-1');
  assert.equal(snap?.id, 'asst-1', 'snapshot id matches streamingMessageId regardless of array position');

  // Now stream another delta. Array shape unchanged, streaming row still at index 1.
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [user, message('asst-1', 'assistant', 'streaming more'), planRow],
    streamingMessageId: 'asst-1',
  }));
  const snap2 = getStreamingContentSnapshot(WORKSPACE_ID, 'chat-1');
  assert.equal(snap2?.content, 'streaming more');
});

test('streamingMessageId swap (pendingId → realId) publishes a new array', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();

  const user = message('user-1', 'user', 'hi');

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [user, message('pending-asst', 'assistant', 'partial')],
    streamingMessageId: 'pending-asst',
  }));
  const arr1 = useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY];
  const snap1 = getStreamingContentSnapshot(WORKSPACE_ID, 'chat-1');
  assert.equal(snap1?.id, 'pending-asst');

  // Server commits — id swaps in place.
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [user, message('real-asst', 'assistant', 'partial', { messageId: 'real-asst' })],
    streamingMessageId: 'real-asst',
  }));
  const arr2 = useChatStreamStore.getState().messageArraysByChatId[CHAT_KEY];
  const snap2 = getStreamingContentSnapshot(WORKSPACE_ID, 'chat-1');

  assert.notStrictEqual(arr2, arr1, 'id swap publishes new array');
  assert.equal(snap2?.id, 'real-asst', 'snapshot id reflects the swap');
  assert.equal(snap2?.messageId, 'real-asst');
});

test('chatsById preserves reference when state.chat reference is unchanged', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();

  const chat = chatSummary('chat-1', 'A chat');

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [message('asst-1', 'assistant', 'a')],
    streamingMessageId: 'asst-1',
    chat,
  }));
  const map1 = useChatStreamStore.getState().chatsById;

  // Stream another delta; chat record reference unchanged.
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [message('asst-1', 'assistant', 'ab')],
    streamingMessageId: 'asst-1',
    chat,
  }));
  const map2 = useChatStreamStore.getState().chatsById;

  assert.strictEqual(map2, map1, 'chatsById map reference preserved when chat record is unchanged');
});

test('activeStreamingChatIds Set reference preserved when membership unchanged', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [message('asst-1', 'assistant', 'a')],
    streamingMessageId: 'asst-1',
  }));
  const set1 = useChatStreamStore.getState().activeStreamingChatIds;
  assert.equal(set1.has(CHAT_KEY), true);

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [message('asst-1', 'assistant', 'ab')],
    streamingMessageId: 'asst-1',
  }));
  const set2 = useChatStreamStore.getState().activeStreamingChatIds;

  assert.strictEqual(set2, set1, 'Set ref preserved when membership unchanged');
});

test('activeStreamingChatIds Set reference changes when membership flips', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [message('asst-1', 'assistant', 'a')],
    streamingMessageId: 'asst-1',
  }));
  const set1 = useChatStreamStore.getState().activeStreamingChatIds;

  // chat-1 transitions to done — should leave the streaming set.
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'done',
    messages: [message('asst-1', 'assistant', 'final')],
    streamingMessageId: null,
  }));
  const set2 = useChatStreamStore.getState().activeStreamingChatIds;

  assert.notStrictEqual(set2, set1);
  assert.equal(set2.has(CHAT_KEY), false);
});

test('todosByChatId preserves reference when no todo snapshot is present', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [message('asst-1', 'assistant', 'a')],
    streamingMessageId: 'asst-1',
  }));
  const map1 = useChatStreamStore.getState().todosByChatId;
  assert.deepEqual(map1[CHAT_KEY], []);

  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'streaming',
    messages: [message('asst-1', 'assistant', 'ab')],
    streamingMessageId: 'asst-1',
  }));
  const map2 = useChatStreamStore.getState().todosByChatId;

  assert.strictEqual(map2, map1, 'no-todo stream flushes should not churn the todos map');
});

test('the same runtime chat id remains isolated across workspaces', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();

  store.hydrateFromStreamState('ws-a', 'shared-chat', streamState({
    status: 'done',
    messages: [message('assistant-a', 'assistant', 'workspace A')],
    chat: chatSummary('shared-chat', 'A chat'),
  }));
  store.hydrateFromStreamState('ws-b', 'shared-chat', streamState({
    status: 'streaming',
    messages: [message('assistant-b', 'assistant', 'workspace B')],
    streamingMessageId: 'assistant-b',
    chat: { ...chatSummary('shared-chat', 'B chat'), workspace_id: 'ws-b' },
  }));

  const keyA = chatStreamKey('ws-a', 'shared-chat');
  const keyB = chatStreamKey('ws-b', 'shared-chat');
  assert.equal(useChatStreamStore.getState().messageArraysByChatId[keyA]?.[0]?.content, 'workspace A');
  assert.equal(useChatStreamStore.getState().messageArraysByChatId[keyB]?.[0]?.content, 'workspace B');
  assert.equal(useChatStreamStore.getState().activeStreamingChatIds.has(keyA), false);
  assert.equal(useChatStreamStore.getState().activeStreamingChatIds.has(keyB), true);

  store.clearChat('ws-a', 'shared-chat');
  assert.equal(useChatStreamStore.getState().messageArraysByChatId[keyA], undefined);
  assert.equal(useChatStreamStore.getState().messageArraysByChatId[keyB]?.[0]?.content, 'workspace B');
});

test('review progress reaches the streaming bubble after content and disappears when finished', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();
  const messages = [message('asst-1', 'assistant', 'Running tests')];
  const state = streamState({ status: 'streaming', messages, streamingMessageId: 'asst-1' });
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', state);
  let notifications = 0;
  const unsubscribe = subscribeStreamingContent(WORKSPACE_ID, 'chat-1', () => notifications++);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', {
    ...state, activeAutoReviews: { review: 'execute' },
  });
  assert.deepEqual(getStreamingContentSnapshot(WORKSPACE_ID, 'chat-1')?.activeAutoReviews, { review: 'execute' });
  assert.equal(getStreamingContentSnapshot(WORKSPACE_ID, 'chat-1')?.isEmpty, false);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', { ...state, activeAutoReviews: {} });
  assert.deepEqual(getStreamingContentSnapshot(WORKSPACE_ID, 'chat-1')?.activeAutoReviews, {});
  assert.equal(notifications, 2);
  unsubscribe();
});

test('idle monitor snapshots remain visible and clear with their chat', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();
  const taskMonitors = [{ task_id: 'bg_1', kind: 'shell' as const, label: 'npm run build', listening: true, status: 'running', on: ['exit'] }];
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({ taskMonitors }));
  assert.deepEqual(useChatStreamStore.getState().taskMonitorsByChatId[CHAT_KEY], taskMonitors);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({ taskMonitors: [{ ...taskMonitors[0], listening: false, status: 'completed' }] }));
  assert.equal(useChatStreamStore.getState().taskMonitorsByChatId[CHAT_KEY][0].listening, false);
  store.clearChat(WORKSPACE_ID, 'chat-1');
  assert.equal(useChatStreamStore.getState().taskMonitorsByChatId[CHAT_KEY], undefined);
});

test('interrupted work alone keeps an idle chat visible and clears with it', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();
  const interruptedTasks = [{ task_id: 'bg_1', kind: 'shell' as const, tool_call_id: 'call-1', label: 'npm run build',
    reason: 'crash' as const, pid: 4242, still_running: true, started_at: 1, ended_at: 2 }];
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({ interruptedTasks }));
  const first = useChatStreamStore.getState().interruptedTasksByChatId[CHAT_KEY];
  assert.deepEqual(first, interruptedTasks);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({ interruptedTasks }));
  assert.equal(useChatStreamStore.getState().interruptedTasksByChatId[CHAT_KEY], first, 'an unchanged list keeps its reference');
  store.clearChat(WORKSPACE_ID, 'chat-1');
  assert.equal(useChatStreamStore.getState().interruptedTasksByChatId[CHAT_KEY], undefined);
});

test('steering alone keeps an idle chat visible and publishes delivery changes', () => {
  const store = useChatStreamStore.getState();
  store.resetForTests();
  const pending = { steering_id: 'steer_1', source: 'user' as const, state: 'pending' as const,
    prompt: 'Change direction', created_at: '2026-10-04T00:00:00Z' };
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({ steeringPrompts: [pending] }));
  assert.deepEqual(useChatStreamStore.getState().steeringPromptsByChatId[CHAT_KEY], [pending]);
  store.hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({ steeringPrompts: [{ ...pending, state: 'applied' }] }));
  assert.equal(useChatStreamStore.getState().steeringPromptsByChatId[CHAT_KEY][0].state, 'applied');
  store.clearChat(WORKSPACE_ID, 'chat-1');
  assert.equal(useChatStreamStore.getState().steeringPromptsByChatId[CHAT_KEY], undefined);
});
