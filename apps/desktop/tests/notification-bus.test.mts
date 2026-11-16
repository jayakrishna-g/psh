import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EMPTY_STREAM_STATE,
  type ChatStreamState,
  type PendingInteraction,
} from '../../../packages/runtime-bindings/src/streaming-core/stream-manager.ts';
import type { StructuredMessage } from '../../../packages/runtime-bindings/src/chat/structured.ts';
import type { NotificationEvent } from '../src/shared/notification-events.ts';
import { createNotificationBus } from '../src/renderer/src/features/notifications/notification-bus.ts';
import { TurnNotificationProducer } from '../src/renderer/src/features/notifications/turn-notification-producer.ts';
import { registerActivityStoreConsumer } from '../src/renderer/src/features/notifications/consumers/activity-store-consumer.ts';
import { useActiveChatStore } from '../src/renderer/src/state/active-chat-store.ts';
import {
  isChatActivityUnread,
  migrateUnreadStateForStorage,
  pruneChatActivitiesForStorage,
  useUnreadChatsStore,
} from '../src/renderer/src/state/unread-chats-store.ts';

const completedEvent: NotificationEvent = {
  type: 'turn.completed',
  id: 'assistant-1',
  occurredAt: 123,
  workspaceId: 'workspace-1',
  chatId: 'chat-1',
  chatTitle: 'Compile the app',
};

const approvalEvent: NotificationEvent = {
  ...completedEvent,
  type: 'approval.required',
  id: 'approval-1',
};

function state(patch: Partial<ChatStreamState>): ChatStreamState {
  return { ...EMPTY_STREAM_STATE, ...patch };
}

function assistant(id: string, messageId?: string): StructuredMessage {
  return {
    id,
    messageId,
    role: 'assistant',
    content: 'done',
    contentParts: [{ type: 'text', content: 'done' }],
  };
}

function pending(
  kind: PendingInteraction['kind'],
  requestId?: string,
  toolCallId?: string,
): PendingInteraction {
  return {
    kind,
    request_id: requestId,
    tool_calls: toolCallId ? [{ tool_call_id: toolCallId, tool_name: 'test' }] : undefined,
  };
}

test('notification bus multicasts categories and teardown is subscriber-local', () => {
  const bus = createNotificationBus();
  const first: NotificationEvent[] = [];
  const second: NotificationEvent[] = [];
  const firstSubscription = bus.events$.subscribe((event) => first.push(event));
  const secondSubscription = bus.events$.subscribe((event) => second.push(event));

  bus.publish(completedEvent);
  firstSubscription.unsubscribe();
  bus.publish(approvalEvent);
  secondSubscription.unsubscribe();
  bus.publish({ ...approvalEvent, id: 'approval-2' });

  assert.deepEqual(first.map((event) => event.type), ['turn.completed']);
  assert.deepEqual(second.map((event) => event.type), ['turn.completed', 'approval.required']);
});

test('turn producer publishes armed completions but not history, errors, or cancellation', () => {
  const bus = createNotificationBus();
  const published: NotificationEvent[] = [];
  const completions = new Set<string>();
  bus.events$.subscribe((event) => {
    published.push(event);
    if (event.type === 'turn.completed') completions.add(event.id);
  });
  const producer = new TurnNotificationProducer({
    bus,
    hasCompletion: (_chatId, id) => completions.has(id),
    now: () => 456,
  });

  producer.observe('workspace-1', 'historical-done', state({
    status: 'done',
    messages: [assistant('historical-assistant')],
  }));
  producer.observe('workspace-1', 'historical-error', state({ status: 'error', error: 'old failure' }));
  producer.observe('workspace-1', 'cancelled', state({ status: 'streaming', activeStreamId: 'stream-cancel' }));
  producer.observe('workspace-1', 'cancelled', state({ status: 'idle' }));

  producer.observe('workspace-1', 'failed', state({
    status: 'submitted',
    chat: {
      chat_id: 'failed',
      title: 'Broken task',
      workspace_id: 'workspace-1',
    } as ChatStreamState['chat'],
  }));
  producer.observe('workspace-1', 'failed', state({ status: 'streaming', activeStreamId: 'stream-failed' }));
  producer.observe('workspace-1', 'failed', state({ status: 'error', error: 'secret runtime error' }));

  producer.observe('workspace-1', 'chat-1', state({
    status: 'submitted',
    chat: {
      chat_id: 'chat-1',
      title: 'Compile the app',
      workspace_id: 'workspace-1',
    } as ChatStreamState['chat'],
  }));
  producer.observe('workspace-1', 'chat-1', state({ status: 'streaming', activeStreamId: 'stream-1' }));
  producer.observe('workspace-1', 'chat-1', state({
    status: 'done',
    messages: [assistant('structured-1', 'assistant-1')],
  }));

  assert.deepEqual(published, [{ ...completedEvent, occurredAt: 456 }]);

  producer.observe('workspace-1', 'chat-1', state({ status: 'streaming', activeStreamId: 'stream-2' }));
  producer.observe('workspace-1', 'chat-1', state({
    status: 'done',
    messages: [assistant('structured-1', 'assistant-1')],
  }));
  assert.equal(published.length, 1, 'persisted completion identity is deduplicated');
});

test('turn producer emits approval edges and ignores hydration and other interaction kinds', () => {
  const bus = createNotificationBus();
  const published: NotificationEvent[] = [];
  bus.events$.subscribe((event) => published.push(event));
  const producer = new TurnNotificationProducer({
    bus,
    hasCompletion: () => false,
    now: () => 789,
  });

  const hydrated = pending('approval', 'hydrated-request');
  producer.observe('workspace-1', 'hydrated', state({
    status: 'streaming',
    activeStreamId: 'hydrated-stream',
    pendingDeferred: hydrated,
    chat: {
      chat_id: 'hydrated',
      title: null,
      workspace_id: 'workspace-1',
    } as ChatStreamState['chat'],
  }));
  producer.observe('workspace-1', 'hydrated', state({
    status: 'streaming',
    activeStreamId: 'hydrated-stream',
    pendingDeferred: { ...hydrated },
  }));
  producer.observe('workspace-1', 'hydrated', state({
    status: 'streaming',
    activeStreamId: 'hydrated-stream',
    pendingDeferred: null,
  }));
  producer.observe('workspace-1', 'hydrated', state({
    status: 'streaming',
    activeStreamId: 'hydrated-stream',
    pendingDeferred: pending('approval', 'approval-2'),
  }));

  producer.observe('workspace-1', 'chat-input', state({
    status: 'submitted',
    chat: {
      chat_id: 'chat-input',
      title: 'Needs decisions',
      workspace_id: 'workspace-1',
    } as ChatStreamState['chat'],
  }));
  producer.observe('workspace-1', 'chat-input', state({
    status: 'streaming',
    activeStreamId: 'stream-input',
    pendingDeferred: pending('approval', 'approval-1'),
  }));
  producer.observe('workspace-1', 'chat-input', state({
    status: 'streaming',
    activeStreamId: 'stream-input',
    pendingDeferred: pending('approval', 'approval-1'),
  }));
  producer.observe('workspace-1', 'chat-input', state({
    status: 'streaming',
    activeStreamId: 'stream-input',
    pendingDeferred: null,
  }));
  producer.observe('workspace-1', 'chat-input', state({
    status: 'streaming',
    activeStreamId: 'stream-input',
    pendingDeferred: pending('elicitation', 'question-1'),
  }));
  producer.observe('workspace-1', 'chat-input', state({
    status: 'streaming',
    activeStreamId: 'stream-input',
    pendingDeferred: pending('external_call', undefined, 'tool-call-1'),
  }));

  assert.deepEqual(
    published.filter((event) => event.type === 'approval.required'),
    [
      {
        type: 'approval.required',
        id: 'approval-2',
        occurredAt: 789,
        workspaceId: 'workspace-1',
        chatId: 'hydrated',
        chatTitle: null,
      },
      {
        type: 'approval.required',
        id: 'approval-1',
        occurredAt: 789,
        workspaceId: 'workspace-1',
        chatId: 'chat-input',
        chatTitle: 'Needs decisions',
      },
    ],
  );
});

test('turn producer arms a resumed stream from its explicit workspace scope', () => {
  const bus = createNotificationBus();
  const published: NotificationEvent[] = [];
  bus.events$.subscribe((event) => published.push(event));
  const producer = new TurnNotificationProducer({
    bus,
    hasCompletion: () => false,
    now: () => 789,
  });

  producer.observe('workspace-resumed', 'chat-resumed', state({ status: 'idle', activeStreamId: 'stream-resumed' }));
  producer.observe('workspace-resumed', 'chat-resumed', state({ status: 'streaming', activeStreamId: 'stream-resumed' }));
  producer.observe('workspace-resumed', 'chat-resumed', state({
    status: 'streaming',
    activeStreamId: 'stream-resumed',
    chat: {
      chat_id: 'chat-resumed',
      title: 'Resumed task',
      workspace_id: 'workspace-from-stream',
    } as ChatStreamState['chat'],
  }));
  producer.observe('workspace-resumed', 'chat-resumed', state({
    status: 'done',
    messages: [assistant('assistant-resumed')],
  }));

  assert.deepEqual(published, [{
    type: 'turn.completed',
    id: 'assistant-resumed',
    occurredAt: 789,
    workspaceId: 'workspace-from-stream',
    chatId: 'chat-resumed',
    chatTitle: 'Resumed task',
  }]);
});

test('activity state migrates completions, cleans up, and caps entries', () => {
  const legacyFlag = migrateUnreadStateForStorage({ unread: { 'chat-legacy': true } });
  assert.equal(legacyFlag.activities['chat-legacy']?.lastCompletedId, 'legacy:chat-legacy');

  const migratedCompletion = migrateUnreadStateForStorage({
    activities: {
      'chat-old': {
        workspaceId: 'workspace-old',
        lastCompletedId: 'assistant-old',
        lastCompletedAt: 12,
        lastReadId: null,
      },
    },
  });
  assert.equal(migratedCompletion.activities['chat-old']?.lastCompletedId, 'assistant-old');

  const migratedExperimentalCompletion = migrateUnreadStateForStorage({
    activities: {
      'chat-experimental': {
        workspaceId: 'workspace-old',
        lastOutcome: { type: 'turn.completed', id: 'assistant-new', occurredAt: 13 },
        lastReadOutcome: null,
      },
    },
  });
  assert.equal(
    migratedExperimentalCompletion.activities['chat-experimental']?.lastCompletedId,
    'assistant-new',
  );

  useUnreadChatsStore.setState({ activities: migratedCompletion.activities });
  useUnreadChatsStore.getState().removeWorkspace('workspace-old', ['chat-old']);
  assert.equal(useUnreadChatsStore.getState().activities['chat-old'], undefined);

  const entries = Object.fromEntries(
    Array.from({ length: 501 }, (_, index) => [
      `chat-${index}`,
      {
        workspaceId: 'workspace-1',
        lastCompletedId: `event-${index}`,
        lastCompletedAt: index,
        lastReadId: null,
      },
    ]),
  );
  const pruned = pruneChatActivitiesForStorage(entries);
  assert.equal(Object.keys(pruned).length, 500);
  assert.equal(pruned['chat-0'], undefined);

  useUnreadChatsStore.setState({ activities: {} });
  useUnreadChatsStore.getState().recordCompletion(completedEvent, false);
  assert.equal(
    useUnreadChatsStore.getState().activities['chat-1']?.lastCompletedId,
    'assistant-1',
  );
  useUnreadChatsStore.getState().markRead('chat-1', 'workspace-1');
  assert.equal(isChatActivityUnread(useUnreadChatsStore.getState().activities['chat-1']), false);
  useUnreadChatsStore.getState().removeWorkspace('workspace-1');
  assert.equal(useUnreadChatsStore.getState().activities['chat-1'], undefined);
});

test('activity consumer records completions without a mounted sidebar and honors teardown', () => {
  const bus = createNotificationBus();
  useUnreadChatsStore.setState({ activities: {} });
  const subscription = registerActivityStoreConsumer(bus);

  bus.publish(completedEvent);
  assert.equal(
    useUnreadChatsStore.getState().activities['chat-1']?.lastCompletedId,
    'assistant-1',
  );

  subscription.unsubscribe();
  bus.publish({ ...completedEvent, chatId: 'chat-after-teardown' });
  assert.equal(useUnreadChatsStore.getState().activities['chat-after-teardown'], undefined);
});

test('a focused chat in another workspace cannot mark a Pet completion read', () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { hasFocus: () => true } });
  useUnreadChatsStore.setState({ activities: {} });
  useActiveChatStore.getState().setActive('another-workspace', 'chat-1');
  const bus = createNotificationBus();
  const subscription = registerActivityStoreConsumer(bus);
  try {
    bus.publish(completedEvent);
    assert.equal(isChatActivityUnread(useUnreadChatsStore.getState().activities['chat-1']), true);
  } finally {
    subscription.unsubscribe();
    useActiveChatStore.getState().clear();
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else delete (globalThis as any).document;
  }
});
