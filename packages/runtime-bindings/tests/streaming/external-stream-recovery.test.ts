import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatStreamManager, type ChatStreamState } from '../../src/streaming-core/stream-manager.js';
import type { ChatEventHandler, ChatSocket } from '../../src/streaming-core/socket.js';
import type { ChatSummary, ComposerPreferences } from '../../src/core/types.js';

const COMPOSER_PREFS: ComposerPreferences = {
	mode: null,
	llm_id: 'llm-1',
	extra_tool_server_ids: [],
};

function chatSummary(chatId: string, extra: Record<string, unknown>): ChatSummary {
	return {
		chat_id: chatId,
		title: 'Chat',
		status: 'active',
		is_pinned: false,
		metadata: {},
		extra,
		model: 'llm-1',
		composer_preferences: COMPOSER_PREFS,
		tool_count: 0,
		local_tools: [],
		warnings: [],
	};
}

function snapshotManager(options: { promptCommitTimeoutMs?: number } = {}) {
	const manager = new ChatStreamManager(options);
	const handlers = new Set<ChatEventHandler>();
	manager['runtimeUrl'] = 'http://runtime.test';
	manager['socket'] = {
		connected: true,
		joinChat: async () => ({ status: 'joined' }),
		onChatEvent: (_chatId: string, handler: ChatEventHandler) => handlers.add(handler),
		offChatEvent: (_chatId: string, handler: ChatEventHandler) => handlers.delete(handler),
		syncBackgroundTasks: () => {},
		sendPrompt: async () => ({ accepted: true, stream_id: 'late-stream' }),
		leaveChat: () => {},
		cancel: () => {},
		close: () => {},
	} as unknown as ChatSocket;
	return {
		manager,
		handlers,
		emit(eventName: string, data: Record<string, unknown>) {
			for (const handler of [...handlers]) handler(eventName, data);
		},
	};
}

function streamSnapshot(streamId: string, status = 'streaming') {
	return {
		type: 'stream_snapshot', chat_id: 'chat-snapshots', stream_id: streamId,
		seq: 4, status, assistant_content: 'Recovered partial',
		assistant_parts: [{ type: 'text', content: 'Recovered partial' }],
	};
}

for (const terminal of ['done', 'error', 'cancel'] as const) {
	test(`ChatStreamManager rejects a delayed snapshot after ${terminal}`, async (t) => {
		const { manager, emit } = snapshotManager();
		t.after(() => manager.disconnect());
		await manager.openChat('chat-snapshots');
		const snapshot = streamSnapshot('old-stream');
		emit('stream_snapshot', snapshot);
		emit('text_delta', { chat_id: 'chat-snapshots', stream_id: 'old-stream', seq: 5, text: ' final' });
		if (terminal === 'cancel') manager.cancel('chat-snapshots');
		else emit(terminal, { chat_id: 'chat-snapshots', stream_id: 'old-stream', seq: 6, error: terminal === 'error' ? 'Failed' : undefined });
		const completed = manager.getState('chat-snapshots');
		emit('stream_snapshot', snapshot);
		assert.equal(manager.getState('chat-snapshots'), completed);
		assert.equal(completed.messages.filter(message => message.role === 'assistant').at(-1)?.content, 'Recovered partial final');
	});
}

test('ChatStreamManager does not let a foreign snapshot replace the active turn', async (t) => {
	const { manager, emit } = snapshotManager();
	t.after(() => manager.disconnect());
	await manager.openChat('chat-snapshots');
	emit('stream_snapshot', streamSnapshot('current-stream'));
	const active = manager.getState('chat-snapshots');
	emit('stream_snapshot', streamSnapshot('older-stream'));
	assert.equal(manager.getState('chat-snapshots'), active);
});

test('ChatStreamManager can recover an accepted stream after a local commit timeout', async (t) => {
	const { manager, emit } = snapshotManager({ promptCommitTimeoutMs: 5 });
	t.after(() => manager.disconnect());
	const result = await manager.send('chat-snapshots', 'Accepted remotely', COMPOSER_PREFS);
	assert.equal(result, false);
	assert.match(manager.getState('chat-snapshots').error ?? '', /commit timed out/);
	emit('stream_snapshot', streamSnapshot('late-stream'));
	assert.equal(manager.getState('chat-snapshots').status, 'streaming');
	assert.equal(manager.getState('chat-snapshots').activeStreamId, 'late-stream');
});

test('ChatStreamManager applies a completed snapshot once and still adopts a new stream', async (t) => {
	const { manager, emit } = snapshotManager();
	t.after(() => manager.disconnect());
	await manager.openChat('chat-snapshots');
	const completedSnapshot = streamSnapshot('completed-stream', 'done');
	emit('stream_snapshot', completedSnapshot);
	const completed = manager.getState('chat-snapshots');
	emit('stream_snapshot', completedSnapshot);
	assert.equal(manager.getState('chat-snapshots'), completed);
	emit('stream_snapshot', streamSnapshot('new-stream'));
	assert.equal(manager.getState('chat-snapshots').activeStreamId, 'new-stream');
	assert.equal(manager.getState('chat-snapshots').status, 'streaming');
});

test('ChatStreamManager ignores an ambient snapshot from a closed chat subscription', async (t) => {
	const { manager, handlers, emit } = snapshotManager();
	t.after(() => manager.disconnect());
	await manager.openChat('chat-snapshots');
	const oldHandler = [...handlers][0];
	manager.closeChat('chat-snapshots');
	await manager.openChat('chat-snapshots');
	const current = manager.getState('chat-snapshots');
	oldHandler('stream_snapshot', streamSnapshot('old-subscription'));
	assert.equal(manager.getState('chat-snapshots'), current);
	emit('stream_snapshot', streamSnapshot('current-subscription'));
	assert.equal(manager.getState('chat-snapshots').activeStreamId, 'current-subscription');
});

for (const source of ['live', 'reconnected'] as const) {
	test(`ChatStreamManager clears a ${source} question answered on another client`, async (t) => {
		const { manager, emit } = snapshotManager();
		t.after(() => manager.disconnect());
		await manager.openChat('chat-snapshots');
		const pending = {
			kind: 'approval' as const, request_id: 'mobile-question',
			tool_calls: [{ tool_call_id: 'question-call', tool_name: 'ask_user_question', args: { questions: ['Environment?'] } }],
		};
		if (source === 'reconnected') {
			emit('stream_snapshot', { ...streamSnapshot('question-stream'), pending_deferred: pending });
		} else {
			emit('prompt_started', { chat_id: 'chat-snapshots', stream_id: 'question-stream', queue_item: {
				queue_id: 'external:question', chat_id: 'chat-snapshots', prompt: 'Ask me',
				mode: 'append', image_urls: [], created_at: new Date().toISOString(), position: 0, state: 'starting',
			} });
			emit('approval_request', { chat_id: 'chat-snapshots', stream_id: 'question-stream',
				request_id: pending.request_id, tool_calls: pending.tool_calls });
		}
		assert.equal(manager.getState('chat-snapshots').pendingDeferred?.request_id, pending.request_id);
		emit('tool_result', { chat_id: 'chat-snapshots', stream_id: 'question-stream', seq: 5,
			call_id: 'question-call', name: 'ask_user_question', output: '["Local"]' });
		let state = manager.getState('chat-snapshots');
		assert.equal(state.pendingDeferred, null);
		assert.equal(state.status, 'streaming', 'The question resolves before the turn finishes');
		assert.match(JSON.stringify(state.messages), /Local/);
		manager.hydrateFromRecord('chat-snapshots', {
			...chatSummary('chat-snapshots', {}), messages: [], pending_deferred: pending,
		});
		state = manager.getState('chat-snapshots');
		assert.equal(state.pendingDeferred, null, 'A stale history read must not restore an answered question');
	});
}

test('ChatStreamManager does not clear a question for a sibling or obsolete stream result', async (t) => {
	const { manager, emit } = snapshotManager();
	t.after(() => manager.disconnect());
	await manager.openChat('chat-snapshots');
	emit('stream_snapshot', { ...streamSnapshot('question-stream'), pending_deferred: {
		kind: 'approval', request_id: 'question-request',
		tool_calls: [{ tool_call_id: 'question-call', tool_name: 'ask_user_question', args: {} }],
	} });
	const pending = manager.getState('chat-snapshots').pendingDeferred;
	for (const [streamId, callId] of [['question-stream', 'sibling-call'], ['old-stream', 'question-call']]) {
		emit('tool_result', { chat_id: 'chat-snapshots', stream_id: streamId, call_id: callId, name: 'tool', output: 'done' });
		assert.equal(manager.getState('chat-snapshots').pendingDeferred, pending);
	}
});

test('ChatStreamManager promotes an idle chat when an external prompt starts', async () => {
	const manager = new ChatStreamManager();
	const handlers = new Set<ChatEventHandler>();
	manager['runtimeUrl'] = 'http://runtime.test';
	const socket = {
		connected: true,
		joinChat: async () => ({ status: 'joined' }),
		onChatEvent: (_chatId: string, handler: ChatEventHandler) => handlers.add(handler),
		offChatEvent: (_chatId: string, handler: ChatEventHandler) => handlers.delete(handler),
		syncBackgroundTasks: () => {},
	} satisfies Pick<ChatSocket, 'connected' | 'joinChat' | 'onChatEvent' | 'offChatEvent' | 'syncBackgroundTasks'>;
	manager['socket'] = socket as unknown as ChatSocket;
	const emit = (eventName: string, data: Record<string, unknown>) => {
		for (const handler of [...handlers]) handler(eventName, data);
	};

	await manager.openChat('chat-external');
	emit('prompt_started', {
		chat_id: 'chat-external',
		stream_id: 'stream-external-1',
		queue_item: {
			queue_id: 'external:message-1',
			chat_id: 'chat-external',
			prompt: 'Continue from another client',
			mode: 'append',
			image_urls: [],
			created_at: new Date().toISOString(),
			position: 0,
			state: 'starting',
			user_message_id: 'user-external-1',
		},
	});
	await Promise.resolve();

	let state = manager.getState('chat-external');
	assert.equal(state.status, 'submitted');
	assert.equal(state.activeStreamId, 'stream-external-1');
	assert.deepEqual(
		state.messages.filter((message) => message.role === 'user').map((message) => message.content),
		['Continue from another client'],
	);

	emit('text_delta', {
		chat_id: 'chat-external',
		stream_id: 'stream-external-1',
		seq: 2,
		text: 'Live response',
	});
	state = manager.getState('chat-external');
	assert.equal(state.status, 'streaming');
	assert.equal(state.messages.at(-1)?.content, 'Live response');

	emit('done', {
		chat_id: 'chat-external',
		stream_id: 'stream-external-1',
		seq: 3,
	});
	state = manager.getState('chat-external');
	assert.equal(state.status, 'done');
	assert.equal(state.activeStreamId, null);
});

test('ChatStreamManager adopts an external stream snapshot after reconnect', async () => {
	const manager = new ChatStreamManager();
	const handlers = new Set<ChatEventHandler>();
	manager['runtimeUrl'] = 'http://runtime.test';
	const socket = {
		connected: true,
		joinChat: async () => ({ status: 'joined' }),
		onChatEvent: (_chatId: string, handler: ChatEventHandler) => handlers.add(handler),
		offChatEvent: (_chatId: string, handler: ChatEventHandler) => handlers.delete(handler),
		syncBackgroundTasks: () => {},
	} satisfies Pick<ChatSocket, 'connected' | 'joinChat' | 'onChatEvent' | 'offChatEvent' | 'syncBackgroundTasks'>;
	manager['socket'] = socket as unknown as ChatSocket;
	const emit = (eventName: string, data: Record<string, unknown>) => {
		for (const handler of [...handlers]) handler(eventName, data);
	};

	await manager.openChat('chat-reconnected-external');
	emit('stream_snapshot', {
		type: 'stream_snapshot',
		chat_id: 'chat-reconnected-external',
		stream_id: 'stream-external-reconnected',
		seq: 4,
		status: 'streaming',
		assistant_content: 'Recovered partial',
		assistant_parts: [{ type: 'text', content: 'Recovered partial' }],
		active_queue_item: {
			queue_id: 'external:message-reconnected',
			chat_id: 'chat-reconnected-external',
			prompt: 'Started while Desktop was away',
			mode: 'append',
			image_urls: [],
			created_at: new Date().toISOString(),
			position: 0,
			state: 'starting',
			user_message_id: 'user-external-reconnected',
		},
	});

	let state = manager.getState('chat-reconnected-external');
	assert.equal(state.status, 'streaming');
	assert.equal(state.activeStreamId, 'stream-external-reconnected');
	assert.deepEqual(state.messages.map((message) => message.content), [
		'Started while Desktop was away',
		'Recovered partial',
	]);

	emit('text_delta', {
		chat_id: 'chat-reconnected-external',
		stream_id: 'stream-external-reconnected',
		seq: 5,
		text: ' response',
	});
	state = manager.getState('chat-reconnected-external');
	assert.equal(state.messages.at(-1)?.content, 'Recovered partial response');
});

test('ChatStreamManager history hydration reconciles a durably persisted optimistic user', () => {
	const manager = new ChatStreamManager();
	const optimisticUser = {
		id: 'user-optimistic-durable',
		role: 'user' as const,
		content: 'persisted before the commit event',
		contentParts: [{ type: 'text' as const, content: 'persisted before the commit event' }],
	};
	const optimisticAssistant = {
		id: 'assistant-optimistic-durable',
		role: 'assistant' as const,
		content: 'partial response',
		contentParts: [{ type: 'text' as const, content: 'partial response' }],
	};

	manager['patchState']('chat-precommit-durable', {
		status: 'streaming',
		messages: [optimisticUser, optimisticAssistant],
		streamingMessageId: optimisticAssistant.id,
		activeStreamId: 'stream-durable',
		subAgentTasks: {},
	} satisfies Partial<ChatStreamState>);
	manager['pendingPromptCommits'].set('chat-precommit-durable', {
		submissionId: 'sub_1234567890abcdef',
		retryPayloadKey: null,
		streamId: 'stream-durable',
		resolve: () => {},
		rollback: () => {},
		timeout: setTimeout(() => {}, 60_000),
	});

	manager.hydrateFromRecord('chat-precommit-durable', {
		...chatSummary('chat-precommit-durable', {}),
		messages: [
			{
				message_id: 'msg-durable-user',
				chat_id: 'chat-precommit-durable',
				role: 'user',
				content: optimisticUser.content,
				metadata: { submission_id: 'sub_1234567890abcdef' },
				variant_count: 1,
			},
		],
	});

	const state = manager.getState('chat-precommit-durable');
	assert.equal(state.status, 'streaming');
	assert.equal(state.activeStreamId, 'stream-durable');
	assert.equal(state.streamingMessageId, optimisticAssistant.id);
	assert.deepEqual(
		state.messages.map(({ role, content, messageId }) => ({ role, content, messageId })),
		[
			{
				role: 'user',
				content: optimisticUser.content,
				messageId: 'msg-durable-user',
			},
			{
				role: 'assistant',
				content: optimisticAssistant.content,
				messageId: undefined,
			},
		],
	);

	const pending = manager['pendingPromptCommits'].get('chat-precommit-durable');
	assert.ok(pending);
	clearTimeout(pending.timeout);
});

test('ChatStreamManager history hydration preserves an optimistic turn after durable history', () => {
	const manager = new ChatStreamManager();
	const durableUser = {
		id: 'msg-user-existing',
		role: 'user' as const,
		content: 'existing prompt',
		contentParts: [{ type: 'text' as const, content: 'existing prompt' }],
		messageId: 'msg-user-existing',
	};
	const durableAssistant = {
		id: 'msg-assistant-existing',
		role: 'assistant' as const,
		content: 'existing answer',
		contentParts: [{ type: 'text' as const, content: 'existing answer' }],
		messageId: 'msg-assistant-existing',
	};
	const optimisticUser = {
		id: 'user-optimistic-existing-chat',
		role: 'user' as const,
		content: 'new prompt',
		contentParts: [{ type: 'text' as const, content: 'new prompt' }],
	};
	const optimisticAssistant = {
		id: 'assistant-optimistic-existing-chat',
		role: 'assistant' as const,
		content: '',
		contentParts: [],
	};

	manager['patchState']('chat-precommit-existing', {
		status: 'submitted',
		messages: [durableUser, durableAssistant, optimisticUser, optimisticAssistant],
		streamingMessageId: optimisticAssistant.id,
		subAgentTasks: {},
	} satisfies Partial<ChatStreamState>);

	manager.hydrateFromRecord('chat-precommit-existing', {
		...chatSummary('chat-precommit-existing', {}),
		messages: [
			{
				message_id: durableUser.messageId,
				chat_id: 'chat-precommit-existing',
				role: 'user',
				content: durableUser.content,
				metadata: {},
				variant_count: 1,
			},
			{
				message_id: durableAssistant.messageId,
				chat_id: 'chat-precommit-existing',
				role: 'assistant',
				content: durableAssistant.content,
				metadata: {},
				variant_count: 1,
			},
		],
	});

	const state = manager.getState('chat-precommit-existing');
	assert.equal(state.status, 'submitted');
	assert.deepEqual(
		state.messages.map(({ role, content }) => ({ role, content })),
		[
			{ role: 'user', content: 'existing prompt' },
			{ role: 'assistant', content: 'existing answer' },
			{ role: 'user', content: 'new prompt' },
			{ role: 'assistant', content: '' },
		],
	);
	assert.equal(state.streamingMessageId, optimisticAssistant.id);
});
