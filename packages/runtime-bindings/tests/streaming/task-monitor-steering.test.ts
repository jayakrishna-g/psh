import test from 'node:test';
import assert from 'node:assert/strict';

import {
	ChatStreamManager,
	type ChatStreamState,
} from '../../src/streaming-core/stream-manager.js';
import type { ChatEventHandler } from '../../src/streaming-core/socket.js';
import type { ChatRecord, ComposerPreferences, PromptAck, QueuedPrompt, StreamSnapshotPayload, StreamStatus } from '../../src/core/types.js';

const COMPOSER_PREFS: ComposerPreferences = {
	mode: null,
	llm_id: 'llm-1',
	extra_tool_server_ids: [],
};

for (const delivery of ['live', 'snapshot'] as const) {
  test(`Coordinator progress submissions retain their identity after ${delivery} queue admission`, async () => {
    const manager = new ChatStreamManager();
    const handlers = attachFakeSocket(manager);
    await manager.send('progress-check', 'hello', COMPOSER_PREFS);
    const item = {
      queue_id: 'queue-check', chat_id: 'progress-check', prompt: 'Internal progress check', mode: 'append' as const,
      submission_id: 'sub_manager_check_1234567890123456', user_message_id: 'user-check',
      extra_tool_server_ids: [], image_urls: [], scratch_refs: [], created_at: '', position: 1,
    };
    if (delivery === 'live') {
      handlers.get('progress-check')!('prompt_started', { chat_id: 'progress-check', stream_id: 'stream-2', queue_item: item });
    } else {
      manager['applySnapshot']('progress-check', {
        type: 'stream_snapshot', chat_id: 'progress-check', stream_id: 'stream-2', seq: 1,
        status: 'streaming', assistant_content: '', assistant_parts: [], active_queue_item: item,
      });
    }
    const message = manager.getState('progress-check').messages.find(message => message.messageId === 'user-check');
    assert.equal(message?.metadata?.submission_id, 'sub_manager_check_1234567890123456');
    manager.disconnect();
  });
}

test('a detached child approval is delivered and answered while the parent stays done', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  await manager.send('child-approval-chat', 'Delegate', COMPOSER_PREFS);
  const dispatch = handlers.get('child-approval-chat')!;
  dispatch('done', { chat_id: 'child-approval-chat', stream_id: 'stream-1' });
  const responses: unknown[][] = [];
  (manager as any).socket.respondToElicitation = (...args: unknown[]) => responses.push(args);
  const request = { elicitation_id: 'child-approval', server_alias: 'subagents', runtime_source: 'subagent', mode: 'form', message: 'Allow the command?', requested_schema: {
    properties: { approved: { type: 'boolean' } },
    'x-cairnly-subagent-approval': { task_id: 'child', tool_call_id: 'child-exec', tool_name: 'execute', args: { command: 'npm test' } },
  } };
  dispatch('background_tasks', { chat_id: 'child-approval-chat', tasks: [], subagent_tasks: [{
    task_id: 'child', status: 'running', running: true, pending_elicitation: request,
  }] });
  assert.equal(manager.getState('child-approval-chat').pendingDeferred?.request_id, 'child-approval');
  assert.equal(manager.getState('child-approval-chat').status, 'done');
  manager.respondToApproval('child-approval-chat', 'child-approval', { 'child-exec': { approved: true } });
  assert.deepEqual(responses, [['child-approval', 'accept', { approved: true }]]);
  assert.equal(manager.getState('child-approval-chat').pendingDeferred, null);
  assert.equal(manager.getState('child-approval-chat').status, 'done');
  dispatch('background_tasks', { chat_id: 'child-approval-chat', tasks: [], subagent_tasks: [{
    task_id: 'child', status: 'running', running: true, pending_elicitation: request,
  }] });
  assert.equal(manager.getState('child-approval-chat').pendingDeferred, null, 'An answered request cannot be replayed by an older snapshot');
});

test('concurrent child approvals keep the current request and expose the next after a reply', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  await manager.send('parallel-approvals', 'Delegate', COMPOSER_PREFS);
  const dispatch = handlers.get('parallel-approvals')!;
  dispatch('done', { chat_id: 'parallel-approvals', stream_id: 'stream-1' });
  const request = (id: string) => ({ chat_id: 'parallel-approvals', elicitation_id: id, runtime_source: 'subagent', server_alias: 'subagents', requested_schema: {
    properties: { approved: { type: 'boolean' } },
    'x-cairnly-subagent-approval': { tool_call_id: id, tool_name: 'execute', args: { command: 'npm test' } },
  } });
  const responses: unknown[][] = [];
  (manager as any).socket.respondToElicitation = (...args: unknown[]) => responses.push(args);
  dispatch('elicitation_request', request('first'));
  dispatch('elicitation_request', request('second'));
  assert.equal(manager.getState('parallel-approvals').pendingDeferred?.request_id, 'first');
  manager.respondToApproval('parallel-approvals', 'first', { first: { approved: true } });
  assert.equal(manager.getState('parallel-approvals').pendingDeferred?.request_id, 'second');
  manager.respondToApproval('parallel-approvals', 'second', { second: { approved: false } });
  assert.deepEqual(responses, [['first', 'accept', { approved: true }], ['second', 'accept', { approved: false }]]);
  assert.equal(manager.getState('parallel-approvals').pendingDeferred, null);
  assert.equal(manager.getState('parallel-approvals').status, 'done');
});

test('a detached child approval stays visible across a wake-up turn starting and ending', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  await manager.send('child-across-turns', 'Delegate', COMPOSER_PREFS);
  const dispatch = handlers.get('child-across-turns')!;
  dispatch('done', { chat_id: 'child-across-turns', stream_id: 'stream-1' });
  dispatch('background_tasks', { chat_id: 'child-across-turns', tasks: [], task_elicitations: [{
    chat_id: 'child-across-turns', elicitation_id: 'child-approval', runtime_source: 'subagent', server_alias: 'subagents',
    requested_schema: {
      properties: { approved: { type: 'boolean' } },
      'x-cairnly-subagent-approval': { tool_call_id: 'child-exec', tool_name: 'execute', args: { command: 'npm test' } },
    },
  }] });
  assert.equal(manager.getState('child-across-turns').pendingDeferred?.request_id, 'child-approval');
  // Another monitored task exits; the poll's task state is unchanged, so
  // nothing re-sends the request while the wake-up turn runs or after it.
  dispatch('prompt_started', {
    chat_id: 'child-across-turns', stream_id: 'wakeup-stream',
    queue_item: {
      queue_id: 'task-notification', chat_id: 'child-across-turns', position: 1,
      prompt: 'Task bg_1 completed', mode: 'append', submission_id: 'sub_childacrossturns1',
      user_message_id: 'notification-user', image_urls: [], scratch_refs: [], created_at: new Date().toISOString(),
    },
  });
  assert.equal(manager.getState('child-across-turns').status, 'submitted');
  assert.equal(manager.getState('child-across-turns').pendingDeferred?.request_id, 'child-approval');
  dispatch('done', { chat_id: 'child-across-turns', stream_id: 'wakeup-stream' });
  assert.equal(manager.getState('child-across-turns').pendingDeferred?.request_id, 'child-approval');
});

test('execution and background snapshots retain the human description alongside the command', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('described', 'work', COMPOSER_PREFS);
	const dispatch = handlers.get('described')!;
	dispatch('execute_output', {
		chat_id: 'described', stream_id: 'stream-1', exec_id: 'exec-described', tool_call_id: 'tool-described',
		command: 'npm test', description: 'Run the regression tests', running: true, exit_code: null, output: '',
	});
	assert.equal(manager.getState('described').foregroundExecs[0]?.description, 'Run the regression tests');
	assert.equal(manager.getState('described').foregroundExecs[0]?.command, 'npm test');
	dispatch('background_tasks', { chat_id: 'described', tasks: [{
		shell_id: 'bg_1', command: 'npm test', description: 'Run the regression tests',
		running: true, exit_code: null, started_at: null, output: '',
	}] });
	assert.equal(manager.getState('described').backgroundTasks[0]?.description, 'Run the regression tests');
});

function attachFakeSocket(manager: ChatStreamManager): Map<string, ChatEventHandler> {
	const handlers = new Map<string, ChatEventHandler>();
	const subscribers = new Map<string, Set<ChatEventHandler>>();
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = {
		connected: true,
		close() {},
		joinChat: async () => ({ status: 'joined' }),
		sendPrompt: async (chatId: string, _prompt: string, opts?: { submission_id?: string }) => {
			queueMicrotask(() => handlers.get(chatId)?.('prompt_committed', {
				chat_id: chatId,
				stream_id: 'stream-1',
				submission_id: opts?.submission_id,
				user_message_id: `user-${chatId}`,
			}));
			return { accepted: true, stream_id: 'stream-1', submission_id: opts?.submission_id };
		},
		onChatEvent: (chatId: string, handler: ChatEventHandler) => {
			const set = subscribers.get(chatId) ?? new Set<ChatEventHandler>();
			set.add(handler);
			subscribers.set(chatId, set);
			handlers.set(chatId, (event, data) => {
				for (const subscriber of [...set]) subscriber(event, data);
			});
		},
		offChatEvent: (chatId: string, handler: ChatEventHandler) => {
			const set = subscribers.get(chatId);
			set?.delete(handler);
			if (!set?.size) handlers.delete(chatId);
		},
	};
	return handlers;
}

for (const resumed of [false, true]) {
  test(`queue admission is idempotent with ${resumed ? 'a resumed' : 'an active'} handler`, async () => {
    const manager = new ChatStreamManager();
    const handlers = attachFakeSocket(manager);
    await manager.send('queue-dedupe', 'work', COMPOSER_PREFS);
    const dispatch = handlers.get('queue-dedupe')!;
    if (resumed) dispatch('done', { chat_id: 'queue-dedupe', stream_id: 'stream-1' });
    const event = { chat_id: 'queue-dedupe', stream_id: 'stream-2', queue_item: {
      queue_id: 'queue-2', chat_id: 'queue-dedupe', prompt: 'Next work', mode: 'append',
      submission_id: 'submission-2', user_message_id: 'user-2', extra_tool_server_ids: [],
      image_urls: [], scratch_refs: [], created_at: '', position: 1,
    } };
    dispatch('prompt_started', event);
    dispatch('text_delta', { chat_id: 'queue-dedupe', stream_id: 'stream-2', text: 'First ' });
    const identity = manager.getState('queue-dedupe').streamingMessageId;
    dispatch('prompt_started', event);
    dispatch('text_delta', { chat_id: 'queue-dedupe', stream_id: 'stream-2', text: 'second' });
    assert.equal(manager.getState('queue-dedupe').streamingMessageId, identity);
    assert.equal(manager.getState('queue-dedupe').messages.at(-1)?.content, 'First second');
    dispatch('text_delta', { chat_id: 'queue-dedupe', stream_id: 'stream-1', text: 'stale turn' });
    assert.equal(manager.getState('queue-dedupe').messages.at(-1)?.content, 'First second');
    const published: QueuedPrompt[][] = [];
    const unsubscribe = manager.subscribe('queue-dedupe', () => published.push(manager.getState('queue-dedupe').queuedPrompts));
    dispatch('prompt_queue_updated', { chat_id: 'queue-dedupe', queued_prompts: [] });
    dispatch('prompt_queue_updated', { chat_id: 'queue-dedupe', queued_prompts: [event.queue_item] });
    unsubscribe();
    assert.equal(published.filter(queue => queue.length === 1).length, 1);
  });
}

test('an idle chat displays a Runtime-initiated queued turn once', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('task-wakeup', 'Launch and listen', COMPOSER_PREFS);
	const dispatch = handlers.get('task-wakeup')!;
	dispatch('done', {});
	assert.equal(manager.getState('task-wakeup').status, 'done');
	const priorAssistants = manager.getState('task-wakeup').messages.filter(message => message.role === 'assistant').length;
	const started = {
		chat_id: 'task-wakeup', stream_id: 'wakeup-stream',
		queue_item: {
			queue_id: 'task-notification', chat_id: 'task-wakeup', position: 1,
			prompt: '[Runtime task notification] bg_1 completed', mode: 'append',
			submission_id: 'sub_taskwakeup12345678', user_message_id: 'notification-user',
			image_urls: [], scratch_refs: [], created_at: new Date().toISOString(),
		},
	};
	dispatch('prompt_started', started);
	assert.equal(manager.getState('task-wakeup').status, 'submitted');
	dispatch('text_delta', { chat_id: 'task-wakeup', stream_id: 'wakeup-stream', text: 'Woken up.' });
	dispatch('done', { chat_id: 'task-wakeup', stream_id: 'wakeup-stream' });
	const state = manager.getState('task-wakeup');
	assert.equal(state.status, 'done');
	assert.equal(state.messages.filter(message => message.content.includes('[Runtime task notification]')).length, 1);
	assert.equal(state.messages.filter(message => message.content === 'Woken up.').length, 1);
	assert.equal(state.messages.filter(message => message.role === 'assistant').length, priorAssistants + 1);
});


test('ChatStreamManager queues a second prompt without replacing the active stream', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.submitPrompt('chat-queue', 'first', COMPOSER_PREFS);

	const queueItem = {
		queue_id: 'queue-1',
		chat_id: 'chat-queue',
		submission_id: 'submission-queued-1',
		prompt: 'second',
		mode: 'append',
		parent_message_id: null,
		extra_tool_server_ids: [],
		image_urls: [],
		created_at: new Date().toISOString(),
		position: 1,
	};
	(manager as any).socket.sendPrompt = async () => ({
		accepted: true,
		disposition: 'queued',
		queue_item: queueItem,
	});

	const queuedResult = await manager.submitPrompt('chat-queue', 'second', COMPOSER_PREFS);
	assert.deepEqual(queuedResult, { accepted: true, disposition: 'queued' });
	let state = manager.getState('chat-queue');
	assert.equal(state.queuedPrompts.length, 1);
	assert.equal(state.messages.filter((message) => message.role === 'user').length, 1);

	const handler = handlers.get('chat-queue');
	assert.ok(handler);
	handler('text_delta', {
		chat_id: 'chat-queue',
		stream_id: 'stream-1',
		text: 'First response continues after enqueue.',
	});
	state = manager.getState('chat-queue');
	assert.equal(
		state.messages.filter((message) => message.role === 'assistant').at(-1)?.content,
		'First response continues after enqueue.',
	);
	handler('done', { chat_id: 'chat-queue', stream_id: 'stream-1' });
	handler('prompt_queue_updated', { chat_id: 'chat-queue', queued_prompts: [] });
	handler('prompt_started', {
		chat_id: 'chat-queue',
		stream_id: 'stream-2',
		queue_item: { ...queueItem, user_message_id: 'msg-queued-1' },
	});
	// A reconnect or duplicate event must not insert the same queued turn twice.
	handler('prompt_started', {
		chat_id: 'chat-queue',
		stream_id: 'stream-2',
		queue_item: { ...queueItem, user_message_id: 'msg-queued-1' },
	});
	handler('text_delta', {
		chat_id: 'chat-queue',
		stream_id: 'stream-1',
		text: 'Late stale output.',
	});
	assert.equal(
		manager.getState('chat-queue').messages.some(
			(message) => message.role === 'assistant' && message.content.includes('Late stale output.'),
		),
		false,
	);
	handler('prompt_committed', {
		chat_id: 'chat-queue',
		stream_id: 'stream-2',
		submission_id: queueItem.submission_id,
		user_message_id: 'msg-queued-1',
	});
	handler('text_delta', {
		chat_id: 'chat-queue',
		stream_id: 'stream-2',
		submission_id: queueItem.submission_id,
		text: 'Queued response is visible.',
	});
	handler('done', {
		chat_id: 'chat-queue',
		stream_id: 'stream-2',
		submission_id: queueItem.submission_id,
	});

	state = manager.getState('chat-queue');
	assert.equal(state.status, 'done');
	assert.equal(state.activeStreamId, null);
	assert.equal(state.queuedPrompts.length, 0);
	assert.deepEqual(
		state.messages.filter((message) => message.role === 'user').map((message) => message.content),
		['first', 'second'],
	);
	assert.equal(
		state.messages.filter((message) => message.role === 'assistant').at(-1)?.content,
		'Queued response is visible.',
	);
});


test('a queued prompt starts with the attachment chips it was written with', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.submitPrompt('chat-attached', 'first', COMPOSER_PREFS);
	const part = {
		type: 'scratch_ref' as const, scratchType: 'file' as const, refId: 'ref_queuedchip01',
		token: 'scratch:file:ref_queuedchip01' as const, providerId: 'local', displayName: 'trace.png',
		target: { kind: 'local_content' as const, contentId: 'c1', mediaType: 'image/png', sizeBytes: 10, sha256: 'x' },
	};
	const queueItem = {
		queue_id: 'queue-attached', chat_id: 'chat-attached', submission_id: 'submission-attached',
		prompt: 'scratch:file:ref_queuedchip01 Why?', mode: 'append', parent_message_id: null,
		extra_tool_server_ids: [], image_urls: [], scratch_draft_id: 'draft_queuedchip1',
		scratch_refs: [{ scratch_type: 'file' as const, ref_id: 'ref_queuedchip01' }],
		created_at: new Date().toISOString(), position: 1,
	};
	(manager as any).socket.sendPrompt = async () => ({ accepted: true, disposition: 'queued', queue_item: queueItem });
	await manager.submitPrompt('chat-attached', queueItem.prompt, COMPOSER_PREFS, {
		scratchDraftId: 'draft_queuedchip1', scratchRefs: [part],
	});
	const handler = handlers.get('chat-attached')!;
	handler('done', { chat_id: 'chat-attached', stream_id: 'stream-1' });
	handler('prompt_started', {
		chat_id: 'chat-attached', stream_id: 'stream-2',
		queue_item: { ...queueItem, user_message_id: 'msg-attached-1' },
	});
	const started = manager.getState('chat-attached').messages.filter((message) => message.role === 'user').at(-1);
	// The bubble shows a chip, not the raw token the queue item carries.
	assert.deepEqual(started?.contentParts?.filter((item: any) => item.type === 'scratch_ref'), [part]);
});

test('ChatStreamManager does not resurrect a queue item when start precedes its enqueue ack', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.submitPrompt('chat-queue-ack-race', 'first', COMPOSER_PREFS);

	const queueItem = {
		queue_id: 'queue-race-1',
		chat_id: 'chat-queue-ack-race',
		prompt: 'second',
		mode: 'append',
		parent_message_id: null,
		extra_tool_server_ids: [],
		image_urls: [],
		created_at: new Date().toISOString(),
		position: 1,
	};
	let resolveAck!: (ack: PromptAck) => void;
	let markSendCalled!: () => void;
	const sendCalled = new Promise<void>((resolve) => {
		markSendCalled = resolve;
	});
	(manager as any).socket.sendPrompt = () => new Promise<PromptAck>((resolve) => {
		resolveAck = resolve;
		markSendCalled();
	});

	const pendingSend = manager.submitPrompt('chat-queue-ack-race', 'second', COMPOSER_PREFS);
	await sendCalled;
	const handler = handlers.get('chat-queue-ack-race');
	assert.ok(handler);
	handler('prompt_queue_updated', {
		chat_id: 'chat-queue-ack-race',
		queued_prompts: [],
	});
	handler('prompt_started', {
		chat_id: 'chat-queue-ack-race',
		stream_id: 'stream-race-2',
		queue_item: { ...queueItem, user_message_id: 'msg-queue-race-1' },
	});
	resolveAck({
		accepted: true,
		disposition: 'queued',
		queue_item: queueItem,
	});

	assert.deepEqual(await pendingSend, { accepted: true, disposition: 'queued' });
	const state = manager.getState('chat-queue-ack-race');
	assert.equal(state.queuedPrompts.length, 0);
	assert.deepEqual(
		state.messages.filter((message) => message.role === 'user').map((message) => message.content),
		['first', 'second'],
	);
});


test('ChatStreamManager surfaces a queue rejection without stopping the active stream', async () => {
	const manager = new ChatStreamManager();
	attachFakeSocket(manager);
	await manager.submitPrompt('chat-queue-error', 'first', COMPOSER_PREFS);

	(manager as any).socket.sendPrompt = async () => ({
		accepted: false,
		error: 'Prompt queue is full (20 items)',
	});

	const result = await manager.submitPrompt('chat-queue-error', 'second', COMPOSER_PREFS);
	assert.deepEqual(result, {
		accepted: false,
		error: 'Prompt queue is full (20 items)',
	});
	const state = manager.getState('chat-queue-error');
	assert.equal(state.status, 'streaming');
	assert.equal(state.error, 'Prompt queue is full (20 items)');
	assert.equal(state.activeStreamId, 'stream-1');
	assert.equal(state.messages.filter((message) => message.role === 'user').length, 1);
});


test('ChatStreamManager returns a rejected start and rolls back its optimistic turn', async () => {
	const manager = new ChatStreamManager();
	attachFakeSocket(manager);
	(manager as any).socket.sendPrompt = async () => ({
		accepted: false,
		error: 'Runtime is unavailable',
	});

	const result = await manager.submitPrompt('chat-start-error', 'keep this draft', COMPOSER_PREFS);
	assert.deepEqual(result, { accepted: false, error: 'Runtime is unavailable' });
	assert.equal(manager.getState('chat-start-error').messages.length, 0);
});


test('ChatStreamManager contains queue action transport failures', async () => {
	const errors: string[] = [];
	const manager = new ChatStreamManager({
		onStreamError: (_chatId, error) => errors.push(error),
	});
	attachFakeSocket(manager);
	(manager as any).socket.removeQueuedPrompt = async () => {
		throw new Error('remove timed out');
	};
	(manager as any).socket.resumePromptQueue = async () => {
		throw new Error('resume timed out');
	};

	assert.equal(await manager.removeQueuedPrompt('chat-actions', 'queue-1'), false);
	assert.equal(await manager.resumePromptQueue('chat-actions'), false);
	assert.deepEqual(errors, ['remove timed out', 'resume timed out']);
	assert.equal(manager.getState('chat-actions').error, 'resume timed out');
});


test('ChatStreamManager history hydration preserves the optimistic turn before prompt commit', () => {
	const manager = new ChatStreamManager();
	const optimisticUser = {
		id: 'user-optimistic',
		role: 'user' as const,
		content: 'visible immediately',
		contentParts: [{ type: 'text' as const, content: 'visible immediately' }],
	};
	const optimisticAssistant = {
		id: 'assistant-optimistic',
		role: 'assistant' as const,
		content: '',
		contentParts: [],
	};

	(manager as any).patchState('chat-precommit', {
		status: 'submitted',
		messages: [optimisticUser, optimisticAssistant],
		streamingMessageId: optimisticAssistant.id,
		subAgentTasks: {},
	} satisfies Partial<ChatStreamState>);

	manager.hydrateFromRecord('chat-precommit', {
		chat_id: 'chat-precommit',
		title: 'New chat',
		status: 'active',
		is_pinned: false,
		metadata: {},
		extra: {},
		model: 'llm-1',
		composer_preferences: { mode: null, llm_id: 'llm-1', extra_tool_server_ids: [] },
		tool_count: 0,
		local_tools: [],
		warnings: [],
		messages: [],
	});

	const state = manager.getState('chat-precommit');
	assert.equal(state.status, 'submitted');
	assert.deepEqual(state.messages, [optimisticUser, optimisticAssistant]);
	assert.equal(state.streamingMessageId, optimisticAssistant.id);
});


test('steering adds readable messages without resetting the active assistant or stream', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  await manager.send('steering', 'original task', COMPOSER_PREFS);
  const dispatch = handlers.get('steering')!;
  dispatch('text_delta', { chat_id: 'steering', stream_id: 'stream-1', text: 'Before tool. ' });
  const assistantId = manager.getState('steering').streamingMessageId;
  const record = { message_id: 'steer-1', chat_id: 'steering', role: 'user', content: 'Use the smaller scope',
    metadata: { kind: 'steered', steering: { source: 'user', event_id: 'steer-1' } }, content_parts: null };
  dispatch('steering_applied', { chat_id: 'steering', stream_id: 'stream-1', message: record });
  dispatch('steering_applied', { chat_id: 'steering', stream_id: 'stream-1', message: record });
  dispatch('text_delta', { chat_id: 'steering', stream_id: 'stream-1', text: 'After steering.' });
  const state = manager.getState('steering');
  assert.equal(state.activeStreamId, 'stream-1');
  assert.equal(state.streamingMessageId, assistantId);
  assert.equal(state.messages.filter(m => m.messageId === 'steer-1').length, 1);
  assert.equal(state.messages.find(m => m.messageId === 'steer-1')?.content, 'Use the smaller scope');
  assert.equal(state.messages.find(m => m.id === assistantId)?.content, 'Before tool. After steering.');
});


test('steering queue keeps the wakeup marker separate from user prompts without exposing XML', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  await manager.send('queues', 'work', COMPOSER_PREFS);
  const dispatch = handlers.get('queues')!;
  dispatch('prompt_queue_updated', { chat_id: 'queues', queued_prompts: [{ queue_id: 'queued-1', prompt: 'later' }] });
  dispatch('steering_queue_updated', { chat_id: 'queues', steering_prompts: [{ steering_id: 'steer-1', source: 'user', state: 'pending', prompt: 'now' }] });
  assert.equal(manager.getState('queues').queuedPrompts.length, 1);
  assert.equal((manager.getState('queues') as any).steeringPrompts[0].prompt, 'now');
  dispatch('done', { chat_id: 'queues', stream_id: 'stream-1' });
  dispatch('prompt_started', { chat_id: 'queues', stream_id: 'wake-1', queue_item: {
    queue_id: 'wake-1', chat_id: 'queues', prompt: 'internal XML',
    runtime_event: { kind: 'steering_wakeup', event_id: 'wake-1', audience: 'model', summary: 'Resumed automatically after a task update.' },
  }});
  const markers = manager.getState('queues').messages.filter(m =>
    (m.metadata?.runtime_event as { kind?: string } | undefined)?.kind === 'steering_wakeup');
  assert.equal(markers.length, 1);
  assert.equal(markers[0].role, 'status');
  assert.equal(markers[0].content, 'Resumed automatically after a task update.');
  assert.ok(!manager.getState('queues').messages.some(m => m.content === 'internal XML'));
});


test('synthetic queued prompts become readable activity and preserve literal user XML', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  const xml = '<runtime_context kind="task_notification"><output>internal</output></runtime_context>';
  await manager.send('monitor', xml, COMPOSER_PREFS);
  const dispatch = handlers.get('monitor')!;
  dispatch('done', { chat_id: 'monitor', stream_id: 'stream-1' });
  dispatch('prompt_started', { chat_id: 'monitor', stream_id: 'wake-1', queue_item: {
    queue_id: 'q-wake', chat_id: 'monitor', prompt: xml, mode: 'append',
    extra_tool_server_ids: [], image_urls: [], created_at: '', position: 1, user_message_id: 'wake-user',
    runtime_event: { kind: 'task_notification', event_id: 'event-1', audience: 'model', summary: 'Build completed.' },
  }});
  const state = manager.getState('monitor');
  assert.equal(state.messages.filter(message => message.role === 'user').length, 1);
  assert.equal(state.messages.find(message => message.role === 'user')?.content, xml);
  assert.equal(state.messages.find(message => message.role === 'status')?.content, 'Build completed.');
  const monitors = [{ task_id: 'bg_1', label: 'npm run build', kind: 'shell', listening: true, status: 'running', on: ['exit'] }];
  dispatch('background_tasks', { chat_id: 'monitor', tasks: [], monitors });
  assert.deepEqual((manager.getState('monitor') as any).taskMonitors, monitors);
});

test('interrupted work arrives with the chat record and stays when a later task update omits it', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  const lost = { task_id: 'bg_1', kind: 'shell' as const, tool_call_id: 'call-1', label: 'npm run build',
    reason: 'crash' as const, pid: 4242, still_running: true, started_at: 1, ended_at: 2 };
  manager.hydrateFromRecord('restarted', {
    chat_id: 'restarted', title: 'Build', status: 'active', is_pinned: false, metadata: {}, extra: {},
    model: 'llm-1', composer_preferences: COMPOSER_PREFS, tool_count: 0, local_tools: [], warnings: [],
    messages: [], interrupted_tasks: [lost],
  } as ChatRecord);
  assert.deepEqual(manager.getState('restarted').interruptedTasks, [lost]);
  await manager.send('restarted', 'Check on it', COMPOSER_PREFS);
  const dispatch = handlers.get('restarted')!;
  dispatch('background_tasks', { chat_id: 'restarted', tasks: [] });
  assert.deepEqual(manager.getState('restarted').interruptedTasks, [lost], 'an older Runtime sends no field');
  dispatch('background_tasks', { chat_id: 'restarted', tasks: [], interrupted_tasks: [] });
  assert.deepEqual(manager.getState('restarted').interruptedTasks, []);
});


function childApproval(id: string) {
  return { elicitation_id: id, runtime_source: 'subagent', server_alias: 'subagents', requested_schema: {
    properties: { approved: { type: 'boolean' } },
    'x-cairnly-subagent-approval': { tool_call_id: id, tool_name: 'execute', args: { command: 'npm test' } },
  } };
}

function parentSnapshot(status: StreamStatus = 'streaming'): StreamSnapshotPayload {
  return { type: 'stream_snapshot', chat_id: 'recover', stream_id: 'stream-1', seq: 10, status,
    assistant_content: 'Working', assistant_parts: [], pending_deferred: null };
}

for (const status of ['streaming', 'done', 'error'] as const) {
  for (const order of ['tasks-first', 'snapshot-first']) {
    test(`child approval survives ${status} parent snapshot with ${order}`, async () => {
      const manager = new ChatStreamManager();
      const handlers = attachFakeSocket(manager);
      await manager.send('recover', 'work', COMPOSER_PREFS);
      const dispatch = handlers.get('recover')!;
      const tasks = () => dispatch('background_tasks', { chat_id: 'recover', tasks: [],
        task_elicitations: [childApproval('child-approval')] });
      if (order === 'tasks-first') tasks();
      (manager as any).applySnapshot('recover', parentSnapshot(status));
      if (order === 'snapshot-first') tasks();
      assert.equal(manager.getState('recover').pendingDeferred?.request_id, 'child-approval');
      assert.equal(manager.getState('recover').status, status);
    });
  }
}

for (const freshRequests of [['waiting-child'], ['new-child'], []]) {
  test(`active reconnect reconciles child approvals: ${freshRequests.join() || 'answered elsewhere'}`, async () => {
    const manager = new ChatStreamManager();
    const handlers = attachFakeSocket(manager);
    await manager.send('recover', 'work', COMPOSER_PREFS);
    const dispatch = handlers.get('recover')!;
    dispatch('text_delta', { chat_id: 'recover', stream_id: 'stream-1', text: 'Working' });
    dispatch('background_tasks', { chat_id: 'recover', tasks: [], task_elicitations: [childApproval('waiting-child')] });
    const socket = (manager as any).socket;
    let syncs = 0;
    socket.joinChat = async () => ({ status: 'joined', active_stream_id: 'stream-1' });
    socket.resumeStream = async () => ({ status: 'snapshot', snapshot: parentSnapshot() });
    socket.syncBackgroundTasks = () => {
      syncs++;
      dispatch('background_tasks', { chat_id: 'recover', tasks: [], task_elicitations: freshRequests.map(childApproval) });
    };
    (manager as any).joinedChats.clear();
    await (manager as any).handleReconnect();
    assert.equal(syncs, 1);
    assert.equal(manager.getState('recover').pendingDeferred?.request_id ?? null, freshRequests[0] ?? null);
    assert.equal(manager.getState('recover').status, 'streaming');
  });
}

test('parent approval keeps priority and child approvals drain once after snapshot recovery', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  await manager.send('recover', 'work', COMPOSER_PREFS);
  const dispatch = handlers.get('recover')!;
  const socket = (manager as any).socket;
  socket.respondToApproval = () => {};
  socket.respondToElicitation = () => {};
  dispatch('background_tasks', { chat_id: 'recover', tasks: [], task_elicitations: [childApproval('first'), childApproval('second')] });
  (manager as any).applySnapshot('recover', { ...parentSnapshot(), pending_deferred: {
    kind: 'approval', request_id: 'parent', tool_calls: [], questions: [],
  } });
  assert.equal(manager.getState('recover').pendingDeferred?.request_id, 'parent');
  manager.respondToApproval('recover', 'parent', {});
  assert.equal(manager.getState('recover').pendingDeferred?.request_id, 'first');
  manager.respondToApproval('recover', 'first', { first: { approved: true } });
  (manager as any).applySnapshot('recover', parentSnapshot('done'));
  assert.equal(manager.getState('recover').pendingDeferred?.request_id, 'second');
  manager.respondToApproval('recover', 'second', { second: { approved: false } });
  dispatch('background_tasks', { chat_id: 'recover', tasks: [], task_elicitations: [childApproval('first'), childApproval('second')] });
  assert.equal(manager.getState('recover').pendingDeferred, null);
});

for (const reset of ['clear chat', 'disconnect']) {
  test(`discarding chat state via ${reset} cannot restore an old child approval`, async () => {
    const manager = new ChatStreamManager();
    const handlers = attachFakeSocket(manager);
    await manager.send('recover', 'work', COMPOSER_PREFS);
    handlers.get('recover')!('background_tasks', { chat_id: 'recover', tasks: [],
      task_elicitations: [childApproval('old-child')] });
    if (reset === 'clear chat') manager.clearChat('recover');
    else {
      (manager as any).socket.close = () => {};
      manager.disconnect();
    }
    (manager as any).applySnapshot('recover', parentSnapshot());
    assert.equal(manager.getState('recover').pendingDeferred, null);
  });
}

test('a stream-owned child approval survives a snapshot before any task state is received', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  await manager.send('recover', 'work', COMPOSER_PREFS);
  handlers.get('recover')!('elicitation_request', { chat_id: 'recover', stream_id: 'stream-1',
    ...childApproval('stream-child') });
  const pending = manager.getState('recover').pendingDeferred;
  assert.equal(pending?.request_id, 'stream-child');
  (manager as any).applySnapshot('recover', { ...parentSnapshot(), pending_deferred: pending });
  assert.equal(manager.getState('recover').pendingDeferred?.request_id, 'stream-child');
});

const queuedAttachmentPart = {
  type: 'scratch_ref' as const, scratchType: 'file' as const, refId: 'ref_queuedchip01',
  token: 'scratch:file:ref_queuedchip01' as const, providerId: 'local', displayName: 'trace.png',
  target: { kind: 'local_content' as const, contentId: 'content_queuedchip01', mediaType: 'image/png', sizeBytes: 10, sha256: 'a'.repeat(64) },
};
const queuedAttachmentWire = {
  type: 'scratch_ref', scratch_type: 'file', ref_id: queuedAttachmentPart.refId,
  token: queuedAttachmentPart.token, provider_id: 'local', display_name: 'trace.png',
  target: { kind: 'local_content', content_id: 'content_queuedchip01', media_type: 'image/png', size_bytes: 10, sha256: 'a'.repeat(64) },
};
function queuedAttachment(): QueuedPrompt {
  return { queue_id: 'queue-attachment', chat_id: 'recover', prompt: `${queuedAttachmentPart.token} Explain`,
    mode: 'append', image_urls: [], extra_tool_server_ids: [], created_at: '', position: 1,
    scratch_draft_id: 'draft_queuedchip01', scratch_refs: [{ scratch_type: 'file', ref_id: queuedAttachmentPart.refId }],
    user_message_id: 'attachment-user', user_content_parts: [queuedAttachmentWire],
  } as QueuedPrompt;
}

for (const transport of ['start event', 'resume snapshot']) {
  test(`a client without an enqueue cache restores queued attachments from ${transport}`, async () => {
    const manager = new ChatStreamManager();
    const handlers = attachFakeSocket(manager);
    await manager.send('recover', 'work', COMPOSER_PREFS);
    const dispatch = handlers.get('recover')!;
    const apply = () => transport === 'start event'
      ? dispatch('prompt_started', { chat_id: 'recover', stream_id: 'stream-2', queue_item: queuedAttachment() })
      : (manager as any).applySnapshot('recover', { ...parentSnapshot(), stream_id: 'stream-2', active_queue_item: queuedAttachment() });
    apply();
    const assistantId = manager.getState('recover').streamingMessageId;
    apply();
    const messages = manager.getState('recover').messages.filter(m => m.metadata?.queueId === 'queue-attachment');
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0].contentParts.filter(p => p.type === 'scratch_ref'), [queuedAttachmentPart]);
    if (transport === 'start event') assert.equal(manager.getState('recover').streamingMessageId, assistantId);
  });
}

test('queued attachment start before enqueue ACK shows chips immediately and never adds another bubble', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  await manager.send('recover', 'work', COMPOSER_PREFS);
  let resolveAck!: (ack: PromptAck) => void;
  let markSent!: () => void;
  const sent = new Promise<void>(resolve => { markSent = resolve; });
  (manager as any).socket.sendPrompt = () => new Promise<PromptAck>(resolve => { resolveAck = resolve; markSent(); });
  const item = queuedAttachment();
  const pending = manager.submitPrompt('recover', item.prompt, COMPOSER_PREFS, {
    scratchDraftId: item.scratch_draft_id!, scratchRefs: [queuedAttachmentPart],
  });
  await sent;
  handlers.get('recover')!('prompt_started', { chat_id: 'recover', stream_id: 'stream-2', queue_item: item });
  const beforeAck = manager.getState('recover').messages.find(m => m.metadata?.queueId === item.queue_id);
  resolveAck({ accepted: true, disposition: 'queued', queue_item: item });
  await pending;
  assert.deepEqual(beforeAck?.contentParts.filter(p => p.type === 'scratch_ref'), [queuedAttachmentPart]);
  assert.equal(manager.getState('recover').messages.filter(m => m.metadata?.queueId === item.queue_id).length, 1);
  assert.deepEqual(manager.getState('recover').queuedPrompts, []);
});

test('a later canonical queue-start event enriches an existing bubble without resetting its response', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  await manager.send('recover', 'work', COMPOSER_PREFS);
  const dispatch = handlers.get('recover')!;
  const item = queuedAttachment();
  dispatch('prompt_started', { chat_id: 'recover', stream_id: 'stream-2', queue_item: { ...item, user_content_parts: undefined } });
  dispatch('text_delta', { chat_id: 'recover', stream_id: 'stream-2', text: 'Already responding' });
  const assistantId = manager.getState('recover').streamingMessageId;
  dispatch('prompt_started', { chat_id: 'recover', stream_id: 'stream-2', queue_item: item });
  const state = manager.getState('recover');
  const users = state.messages.filter(m => m.metadata?.queueId === item.queue_id);
  assert.equal(users.length, 1);
  assert.deepEqual(users[0].contentParts.filter(p => p.type === 'scratch_ref'), [queuedAttachmentPart]);
  assert.equal(state.streamingMessageId, assistantId);
  assert.equal(state.messages.find(m => m.id === assistantId)?.content, 'Already responding');
});

test('accepting a plan between turns closes its review', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  await manager.send('plan-chat', 'Plan it', COMPOSER_PREFS);
  const dispatch = handlers.get('plan-chat')!;
  const plan = { chat_id: 'plan-chat', workspace_id: 'ws', plan_slug: 'ship', plan_name: 'Ship', content: 'Do it.' };
  dispatch('plan_saved', { ...plan, stream_id: 'stream-1', is_active: true });
  dispatch('done', { chat_id: 'plan-chat', stream_id: 'stream-1' });
  const review = () => manager.getState('plan-chat').messages.filter(m => m.role === 'plan').map(m => m.plan?.isActive);
  assert.deepEqual(review(), [true]);
  // The accept route's event comes with no turn running.
  dispatch('plan_saved', { ...plan, is_active: false });
  assert.deepEqual(review(), [false]);
});
