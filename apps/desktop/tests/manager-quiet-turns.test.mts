import assert from 'node:assert/strict';
import test from 'node:test';

import { EMPTY_STREAM_STATE, type ChatStreamState } from '../../../packages/runtime-bindings/src/streaming-core/stream-manager.ts';
import type { ContentPart, StructuredMessage } from '../../../packages/runtime-bindings/src/chat/structured.ts';
import type { NotificationEvent } from '../src/shared/notification-events.ts';
import { createNotificationBus } from '../src/renderer/src/features/notifications/notification-bus.ts';
import { TurnNotificationProducer } from '../src/renderer/src/features/notifications/turn-notification-producer.ts';
import {
  endsInBackgroundTurn, managerTurnDelivery, quietManagerMessageIds,
} from '../src/renderer/src/features/manager/manager-turns.ts';

const MANAGER = 'manager_test-user';

function published(message: string, urgency?: 'needs_you' | 'fyi', id = 'show-1'): ContentPart {
  return {
    type: 'tool_call', id, name: 'show_user_message', state: 'completed',
    args: JSON.stringify({ message, urgency }),
    output: JSON.stringify({ kind: 'manager_user_message', message, ...(urgency ? { urgency } : {}) }),
  };
}
const user = (id: string, content: string, metadata: Record<string, unknown> = {}): StructuredMessage =>
  ({ id, role: 'user', content, contentParts: [], metadata });
const reply = (id: string, contentParts: ContentPart[] = [], content = 'Internal completion.'): StructuredMessage =>
  ({ id, role: 'assistant', content, contentParts });
const workerUpdate = (id: string, steered = false): StructuredMessage => ({
  id, role: 'status', content: 'Worker completed: API review', contentParts: [],
  metadata: {
    kind: 'runtime_event',
    runtime_event: { kind: 'manager_worker_feedback', event_id: `manager_feedback_${id}`, audience: 'model', summary: 'Worker completed' },
    ...(steered ? { steering: { event_id: id, source: 'manager' } } : {}),
  },
});
const progressCheck = (id: string) => user(id, 'Progress check.', { submission_id: `sub_manager_check_${id}` });

test('background turns stay out of the conversation until they publish, replies to the user always show', () => {
  const messages = [
    user('ask', 'What is in progress?'), reply('answer'),
    workerUpdate('update-1'), reply('quiet-work', [{ type: 'tool_call', id: 'look', name: 'manager_overview', args: '{}', state: 'completed', output: '{}' }]),
    progressCheck('check'), reply('quiet-check'),
    workerUpdate('update-2'), reply('needs-you', [published('API review needs your approval.', 'needs_you')]),
    workerUpdate('update-3'), reply('fyi', [published('The dependency bump finished.')]),
  ];
  const hidden = quietManagerMessageIds(messages);
  assert.deepEqual([...hidden].sort(), ['quiet-check', 'quiet-work', 'update-1', 'update-2', 'update-3'].sort());
  // A legacy reply to the user still shows by its text.
  assert.equal(hidden.has('answer'), false);
});

test('a worker update steered into the user’s own turn does not make it background work', () => {
  const messages = [user('ask', 'Start the API fix'), workerUpdate('steered', true), reply('answer')];
  assert.deepEqual([...quietManagerMessageIds(messages)], ['steered']);
  assert.equal(endsInBackgroundTurn(messages), false);
  assert.deepEqual(managerTurnDelivery(messages), { kind: 'reply' });
});

test('a background turn counts as background before its reply exists', () => {
  assert.equal(endsInBackgroundTurn([user('ask', 'Hi'), reply('answer'), workerUpdate('update')]), true);
  // Its delivery is decided by its own reply, never by the turn before it.
  assert.deepEqual(managerTurnDelivery([user('ask', 'Hi'), reply('answer', [published('Hello')]), workerUpdate('update')]),
    { kind: 'silent' });
});

test('delivery follows the most urgent published message and shows it as plain text', () => {
  const background = (parts: ContentPart[]) => managerTurnDelivery([workerUpdate('update'), reply('work', parts)]);
  assert.deepEqual(background([]), { kind: 'silent' });
  assert.deepEqual(background([published('Bump finished.')]), { kind: 'fyi', body: 'Bump finished.' });
  assert.deepEqual(background([
    published('Bump finished.', 'fyi', 'a'),
    published('**[API review](cairnly://workspace/ws/chat/c)** needs your `approval`.', 'needs_you', 'b'),
  ]), { kind: 'needs_you', body: 'API review needs your approval.' });
  const long = background([published('x'.repeat(500), 'needs_you')]);
  assert.equal(long.kind === 'needs_you' && long.body.length, 240);
});

function streamState(overrides: Partial<ChatStreamState>): ChatStreamState {
  return { ...EMPTY_STREAM_STATE, ...overrides };
}

function finishTurn(chatId: string, messages: StructuredMessage[]): NotificationEvent[] {
  const bus = createNotificationBus();
  const events: NotificationEvent[] = [];
  bus.events$.subscribe(event => events.push(event));
  const producer = new TurnNotificationProducer({ bus, hasCompletion: () => false, now: () => 1 });
  producer.observe('ws', chatId, streamState({ status: 'streaming', activeStreamId: 'stream' }));
  producer.observe('ws', chatId, streamState({ status: 'done', messages }));
  return events;
}

test('Space Assistant’s background turns mark unread or notify only when they publish', () => {
  const background = (parts: ContentPart[]) => finishTurn(MANAGER, [workerUpdate('update'), reply('work', parts)]);
  assert.deepEqual(background([]), [], 'silent background work is not a completion');
  const [fyi] = background([published('Bump finished.')]);
  assert.equal(fyi?.type === 'turn.completed' && fyi.quiet, true);
  assert.equal(fyi?.detail, 'Bump finished.');
  const [needsYou] = background([published('Approve the migration?', 'needs_you')]);
  assert.equal(needsYou?.type === 'turn.completed' && needsYou.quiet, undefined);
  assert.equal(needsYou?.detail, 'Approve the migration?');

  const [answer] = finishTurn(MANAGER, [user('ask', 'Status?'), reply('answer')]);
  assert.deepEqual(answer, { type: 'turn.completed', id: 'answer', occurredAt: 1, workspaceId: 'ws', chatId: MANAGER, chatTitle: null });
  // Ordinary chats are untouched, even with Manager-looking content.
  assert.equal(finishTurn('worker-chat', [workerUpdate('update'), reply('work')]).length, 1);
});
