import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveChatNotificationCategory } from '../src/renderer/src/features/notifications/notification-ui-state.ts';
import {
  isQuestionOnlyApproval,
  pendingInteractionNeed,
} from '../src/renderer/src/features/chat/lib/pending-interaction.ts';
import {
  collectChatAttention,
  countChatAttention,
  sortChatAttention,
  type ChatAttentionSources,
} from '../src/renderer/src/features/notifications/chat-attention.ts';
import { liveAttentionSignature } from '../src/renderer/src/features/notifications/hooks/use-chat-attention-items.ts';
import {
  chatStreamKey,
  useChatStreamStore,
} from '../src/renderer/src/features/chat/state/chat-stream-store.ts';
import { migrateUnreadStateForStorage } from '../src/renderer/src/state/unread-chats-store.ts';

const approval = {
  kind: 'approval' as const,
  request_id: 'req-1',
  tool_calls: [{ tool_call_id: 'call-1', tool_name: 'execute' }],
};
const question = {
  kind: 'approval' as const,
  request_id: 'req-2',
  tool_calls: [{ tool_call_id: 'call-2', tool_name: 'ask_user_question' }],
};
const elicitation = { kind: 'elicitation' as const, request_id: 'req-3', payload: {} };

function sources(patch: Partial<ChatAttentionSources>): ChatAttentionSources {
  return {
    workingByChatId: {},
    pendingDeferredByChatId: {},
    planReviewStateByChatId: {},
    chatsById: {},
    activities: {},
    focused: { workspaceId: null, chatId: null },
    ...patch,
  };
}

test('question-only approvals read as waiting for an answer, never as a permission prompt', () => {
  assert.equal(isQuestionOnlyApproval(question.tool_calls), true);
  assert.equal(isQuestionOnlyApproval([...question.tool_calls, ...approval.tool_calls]), false);
  assert.equal(isQuestionOnlyApproval([]), false);
  assert.equal(pendingInteractionNeed(approval), 'approval');
  assert.equal(pendingInteractionNeed(question), 'answer');
  // Other pending kinds render in the chat only; they are not attention states.
  assert.equal(pendingInteractionNeed(elicitation), null);
  assert.equal(pendingInteractionNeed(null), null);

  const base = { isStreaming: true, planReady: true, hasUnreadCompletion: true, isFocused: true };
  assert.equal(resolveChatNotificationCategory({ ...base, needsApproval: true, needsAnswer: true }), 'question.pending');
  assert.equal(resolveChatNotificationCategory({ ...base, needsApproval: true }), 'approval.required');
  assert.equal(resolveChatNotificationCategory({ ...base, needsApproval: false }), 'streaming');
});

test('attention is collected across workspaces with the sidebar precedence', () => {
  const items = collectChatAttention(sources({
    workingByChatId: {
      [chatStreamKey('ws-a', 'running')]: true,
      [chatStreamKey('ws-a', 'approving')]: true,
      [chatStreamKey('ws-b', 'idle')]: false,
    },
    pendingDeferredByChatId: {
      [chatStreamKey('ws-a', 'approving')]: approval,
      [chatStreamKey('ws-b', 'asking')]: question,
      [chatStreamKey('ws-b', 'eliciting')]: elicitation,
    },
    planReviewStateByChatId: { [chatStreamKey('ws-b', 'planned')]: true },
    chatsById: { [chatStreamKey('ws-a', 'running')]: { title: '  Build the thing ' } },
    activities: {
      done: { workspaceId: 'ws-b', lastCompletedId: 'm2', lastCompletedAt: 20, lastReadId: null, chatTitle: 'Summarize logs' },
      seen: { workspaceId: 'ws-b', lastCompletedId: 'm3', lastCompletedAt: 30, lastReadId: 'm3' },
      focused: { workspaceId: 'ws-a', lastCompletedId: 'm4', lastCompletedAt: 40, lastReadId: null },
      legacy: { workspaceId: null, lastCompletedId: 'm5', lastCompletedAt: 50, lastReadId: null },
    },
    focused: { workspaceId: 'ws-a', chatId: 'focused' },
  }));

  const byChat = Object.fromEntries(items.map((item) => [item.chatId, item]));
  assert.equal(byChat.running?.category, 'streaming');
  assert.equal(byChat.running?.title, 'Build the thing');
  assert.equal(byChat.approving?.category, 'approval.required');
  assert.equal(byChat.asking?.category, 'question.pending');
  assert.equal(byChat.planned?.category, 'plan.ready');
  assert.equal(byChat.done?.category, 'turn.completed');
  assert.equal(byChat.done?.title, 'Summarize logs');
  assert.equal(byChat.done?.occurredAt, 20);
  // Read, focused, idle, elicitation and workspace-less legacy chats show nothing.
  for (const quiet of ['seen', 'focused', 'idle', 'eliciting', 'legacy']) {
    assert.equal(byChat[quiet], undefined, quiet);
  }

  assert.deepEqual(countChatAttention(items), { needsYou: 3, running: 1, unread: 1 });
  assert.deepEqual(countChatAttention(items, 'ws-a'), { needsYou: 1, running: 1, unread: 0 });
  assert.deepEqual(
    sortChatAttention(items).map((item) => item.chatId),
    ['approving', 'asking', 'planned', 'running', 'done'],
  );
});

test('the live attention signature ignores token deltas but tracks state flips', () => {
  const store = useChatStreamStore;
  store.getState().resetForTests();
  const key = chatStreamKey('ws-a', 'chat-1');
  const idle = liveAttentionSignature(store.getState());

  store.setState({ workingByChatId: { [key]: true } });
  const working = liveAttentionSignature(store.getState());
  assert.notEqual(working, idle);

  // A streamed token changes message arrays, not the fingerprint.
  store.setState({ streamingMessageIdByChatId: { [key]: 'assistant-1' } });
  assert.equal(liveAttentionSignature(store.getState()), working);

  store.setState({ pendingDeferredByChatId: { [key]: question } });
  assert.notEqual(liveAttentionSignature(store.getState()), working);
  store.getState().resetForTests();
});

test('unread activity keeps a bounded title through the reload merge', () => {
  const migrated = migrateUnreadStateForStorage({
    activities: {
      'chat-1': { workspaceId: 'ws-a', lastCompletedId: 'm1', lastCompletedAt: 1, lastReadId: null, chatTitle: `  ${'x'.repeat(300)} ` },
      'chat-2': { workspaceId: 'ws-a', lastCompletedId: 'm2', lastCompletedAt: 2, lastReadId: null, chatTitle: 42 },
    },
  });
  assert.equal(migrated.activities['chat-1']?.chatTitle?.length, 200);
  assert.equal(migrated.activities['chat-2']?.chatTitle, null);
});

test('Space-scoped attention does not observe a foreign project starting work', () => {
  const store = useChatStreamStore;
  store.getState().resetForTests();
  const owned = new Set(['ws-a']);
  const before = liveAttentionSignature(store.getState(), owned);
  store.setState({ planReviewStateByChatId: { [chatStreamKey('ws-b', 'foreign')]: true } });
  assert.equal(liveAttentionSignature(store.getState(), owned), before);
  store.setState({ workingByChatId: { [chatStreamKey('ws-a', 'mine')]: true } });
  assert.notEqual(liveAttentionSignature(store.getState(), owned), before);
  store.getState().resetForTests();
});
