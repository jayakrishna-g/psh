import assert from 'node:assert/strict';
import test from 'node:test';

import { EMPTY_STREAM_STATE, type ChatStreamState } from '../../../packages/runtime-bindings/src/streaming-core/stream-manager.ts';
import type { StructuredMessage } from '../../../packages/runtime-bindings/src/chat/structured.ts';
import {
  chatStreamKey,
  getChatMessagesSnapshot,
  useChatStreamStore,
} from '../src/renderer/src/features/chat/state/chat-stream-store.ts';
import { shouldHighlightChatRow, showsFullScreenMark } from '../src/renderer/src/shell/sidebar-chat-state.ts';
import { useActiveChatStore } from '../src/renderer/src/state/active-chat-store.ts';
import { resolveChatNotificationCategory } from '../src/renderer/src/features/notifications/notification-ui-state.ts';

const WORKSPACE_ID = 'ws-1';

function key(chatId: string): string {
  return chatStreamKey(WORKSPACE_ID, chatId);
}

function message(id: string, role: StructuredMessage['role'], content: string): StructuredMessage {
  return { id, role, content, contentParts: [{ type: 'text', content }] };
}

function streamState(patch: Partial<ChatStreamState>): ChatStreamState {
  return {
    ...EMPTY_STREAM_STATE,
    subAgentTasks: {},
    ...patch,
  };
}

test('chat hot store marks working and preserves optimistic messages synchronously', () => {
  useChatStreamStore.getState().resetForTests();

  useChatStreamStore.getState().hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'submitted',
    messages: [
      message('user-1', 'user', 'fix the scroll'),
      message('assistant-pending-1', 'assistant', ''),
    ],
    streamingMessageId: 'assistant-pending-1',
  }));

  const state = useChatStreamStore.getState();
  assert.equal(state.workingByChatId[key('chat-1')], true);
  assert.equal(state.statusByChatId[key('chat-1')], 'submitted');
  assert.deepEqual(
    state.messageArraysByChatId[key('chat-1')]?.map((m) => m.id),
    ['user-1', 'assistant-pending-1'],
  );
  assert.equal(getChatMessagesSnapshot(WORKSPACE_ID, 'chat-1').length, 2);
});

test('hydration errors do not blank cached messages', () => {
  useChatStreamStore.getState().resetForTests();
  useChatStreamStore.getState().hydrateFromStreamState(WORKSPACE_ID, 'chat-1', streamState({
    status: 'idle',
    messages: [message('assistant-1', 'assistant', 'cached answer')],
  }));

  useChatStreamStore.getState().markHydrationPending(WORKSPACE_ID, 'chat-1');
  useChatStreamStore.getState().markHydrationError(
    WORKSPACE_ID,
    'chat-1',
    new Error('runtime offline'),
  );

  assert.equal(getChatMessagesSnapshot(WORKSPACE_ID, 'chat-1')[0]?.content, 'cached answer');
  assert.equal(useChatStreamStore.getState().hydrationByChatId[key('chat-1')]?.state, 'error');
});

test('chat hot store refreshes token usage and terminal working state', () => {
  useChatStreamStore.getState().resetForTests();

  useChatStreamStore.getState().hydrateFromStreamState(WORKSPACE_ID, 'chat-ctx', streamState({
    status: 'streaming',
    messages: [message('assistant-live', 'assistant', 'partial')],
    streamingMessageId: 'assistant-live',
    activeStreamId: 'stream-1',
    lastUsage: {
      input_tokens: 127000,
      output_tokens: 1000,
      total_tokens: 128000,
    },
  }));
  assert.equal(useChatStreamStore.getState().usageByChatId[key('chat-ctx')]?.input_tokens, 127000);
  assert.equal(useChatStreamStore.getState().workingByChatId[key('chat-ctx')], true);

  useChatStreamStore.getState().hydrateFromStreamState(WORKSPACE_ID, 'chat-ctx', streamState({
    status: 'done',
    messages: [
      message('msg-user-1', 'user', 'prompt'),
      message('msg-assistant-1', 'assistant', 'answer'),
      message('compaction-2', 'system', '[compacted] summary'),
    ],
    lastUsage: {
      input_tokens: 2048,
      output_tokens: 0,
      total_tokens: 2048,
    },
  }));

  const state = useChatStreamStore.getState();
  assert.equal(state.usageByChatId[key('chat-ctx')]?.input_tokens, 2048);
  assert.equal(state.workingByChatId[key('chat-ctx')], false);
  assert.equal(state.activeStreamingChatIds.has(key('chat-ctx')), false);
  assert.deepEqual(
    getChatMessagesSnapshot(WORKSPACE_ID, 'chat-ctx').map((item) => item.content),
    ['prompt', 'answer', '[compacted] summary'],
  );
});

test('chat hot store ignores stale active stream id on terminal states', () => {
  useChatStreamStore.getState().resetForTests();

  useChatStreamStore.getState().hydrateFromStreamState(
    WORKSPACE_ID,
    'chat-stale-error',
    streamState({
      status: 'error',
      error: 'resumeStream timed out',
      activeStreamId: 'stream-stale',
      streamingMessageId: 'assistant-live',
      messages: [message('assistant-live', 'assistant', 'partial')],
    }),
  );

  const state = useChatStreamStore.getState();
  assert.equal(state.workingByChatId[key('chat-stale-error')], false);
  assert.equal(state.activeStreamingChatIds.has(key('chat-stale-error')), false);
});

// Viewport-store test removed in Piece B: the bespoke viewport store is gone.
// Chat-shell now delegates streaming follow and turn anchoring to shadcn's
// Message Scroller; source-level guards live in chat-shell-scroll.test.mts.

test('sidebar chat highlights are route-aware', () => {
  const opened = new Set([
    chatStreamKey(WORKSPACE_ID, 'chat-1'),
    chatStreamKey(WORKSPACE_ID, 'chat-2'),
  ]);

  assert.equal(shouldHighlightChatRow(true, opened, WORKSPACE_ID, 'chat-1'), true);
  assert.equal(shouldHighlightChatRow(false, opened, WORKSPACE_ID, 'chat-1'), false);
  assert.equal(shouldHighlightChatRow(true, opened, WORKSPACE_ID, 'chat-3'), false);
  assert.equal(shouldHighlightChatRow(true, opened, 'ws-2', 'chat-1'), false);
});

test('a workspace in full screen gets a quiet mark and lights only the chat it shows', () => {
  const shown = new Set([key('chat-2')]);
  const fullScreenWorkspaces = new Set([WORKSPACE_ID]);

  assert.equal(shouldHighlightChatRow(true, shown, WORKSPACE_ID, 'chat-2'), true, 'the chat tab the reader is on is lit');
  assert.equal(shouldHighlightChatRow(true, shown, WORKSPACE_ID, 'chat-1'), false, 'another chat tab is not');
  assert.equal(showsFullScreenMark(true, fullScreenWorkspaces, WORKSPACE_ID), true);
  assert.equal(showsFullScreenMark(true, fullScreenWorkspaces, 'ws-2'), false);
  assert.equal(showsFullScreenMark(false, fullScreenWorkspaces, WORKSPACE_ID), false, 'route-aware like chat rows');
});

test('the active-chat store records full-screen workspaces alongside open chats', () => {
  const store = useActiveChatStore.getState();
  store.setOpenedChats(
    [{ workspaceId: WORKSPACE_ID, chatId: 'chat-1' }, { workspaceId: WORKSPACE_ID, chatId: 'chat-2' }],
    [WORKSPACE_ID],
  );
  let state = useActiveChatStore.getState();
  assert.deepEqual([...state.openedChatKeys], [key('chat-1'), key('chat-2')]);
  assert.deepEqual([...state.shownChatKeys], [key('chat-1'), key('chat-2')], 'every opened chat is shown unless told otherwise');
  assert.deepEqual([...state.fullScreenWorkspaceIds], [WORKSPACE_ID]);

  const opened = state.openedChatKeys;
  store.setOpenedChats(
    [{ workspaceId: WORKSPACE_ID, chatId: 'chat-1' }, { workspaceId: WORKSPACE_ID, chatId: 'chat-2' }],
    [WORKSPACE_ID],
    [{ workspaceId: WORKSPACE_ID, chatId: 'chat-2' }],
  );
  state = useActiveChatStore.getState();
  assert.deepEqual([...state.shownChatKeys], [key('chat-2')]);
  assert.equal(state.openedChatKeys, opened, 'an unchanged set keeps its identity, so subscribers skip it');

  store.setOpenedChats([{ workspaceId: WORKSPACE_ID, chatId: 'chat-1' }]);
  assert.equal(useActiveChatStore.getState().fullScreenWorkspaceIds.size, 0, 'leaving full screen clears it');
  store.clear();
});

test('sidebar notification category follows approval, streaming, completion precedence', () => {
  assert.equal(resolveChatNotificationCategory({
    needsApproval: true,
    isStreaming: true,
    planReady: true,
    hasUnreadCompletion: true,
    isFocused: true,
  }), 'approval.required');
  assert.equal(resolveChatNotificationCategory({
    needsApproval: false,
    isStreaming: true,
    planReady: true,
    hasUnreadCompletion: true,
    isFocused: false,
  }), 'streaming');
  assert.equal(resolveChatNotificationCategory({
    needsApproval: false,
    isStreaming: false,
    planReady: true,
    hasUnreadCompletion: true,
    isFocused: true,
  }), 'plan.ready');
  assert.equal(resolveChatNotificationCategory({
    needsApproval: false,
    isStreaming: false,
    planReady: false,
    hasUnreadCompletion: true,
    isFocused: false,
  }), 'turn.completed');
  assert.equal(resolveChatNotificationCategory({
    needsApproval: false,
    isStreaming: false,
    planReady: false,
    hasUnreadCompletion: true,
    isFocused: true,
  }), null);
});

test('pending input remains live in the hot store until the runtime clears it', () => {
  useChatStreamStore.getState().resetForTests();
  useChatStreamStore.getState().hydrateFromStreamState(WORKSPACE_ID, 'chat-input', streamState({
    status: 'streaming',
    pendingDeferred: { kind: 'elicitation', request_id: 'question-1' },
  }));
  assert.equal(
    useChatStreamStore.getState().pendingDeferredByChatId[key('chat-input')]?.kind,
    'elicitation',
  );

  useChatStreamStore.getState().hydrateFromStreamState(WORKSPACE_ID, 'chat-input', streamState({
    status: 'streaming',
    pendingDeferred: null,
  }));
  assert.equal(useChatStreamStore.getState().pendingDeferredByChatId[key('chat-input')], null);
});
