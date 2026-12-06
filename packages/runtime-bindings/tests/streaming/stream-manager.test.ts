import test from 'node:test';
import assert from 'node:assert/strict';

import {
	ChatStreamManager,
	EMPTY_STREAM_STATE,
	rateLimitsFromEvent,
	type ChatStreamState,
} from '../../src/streaming-core/stream-manager.js';
import type { ChatEventHandler, ChatSocket, WorkspaceConfigChangedPayload } from '../../src/streaming-core/socket.js';
import type { ChatRecord, ChatSummary, ComposerPreferences, JoinChatAck, StreamSnapshotPayload } from '../../src/core/types.js';

const COMPOSER_PREFS: ComposerPreferences = {
	mode: null,
	llm_id: 'llm-1',
	extra_tool_server_ids: [],
};

function attachFakeSocket(manager: ChatStreamManager): Map<string, ChatEventHandler> {
	const handlers = new Map<string, ChatEventHandler>();
	const subscribers = new Map<string, Set<ChatEventHandler>>();
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = {
		connected: true,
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

test('terminal frames update once and completed executions cannot restart', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('terminal-probe', 'run command', COMPOSER_PREFS);
	const dispatch = handlers.get('terminal-probe')!;
	let updates = 0;
	const unsubscribe = manager.subscribe('terminal-probe', () => { updates += 1; });
	updates = 0;
	const frame = {
		chat_id: 'terminal-probe', stream_id: 'stream-1', exec_id: 'exec-1',
		tool_call_id: 'call-1', command: 'echo hello', running: true,
		exit_code: null, output: 'hello',
	};
	dispatch('execute_output', frame);
	assert.equal(updates, 1);
	dispatch('execute_output', { ...frame, running: false, exit_code: 0 });
	updates = 0;
	dispatch('execute_output', frame);
	assert.equal(updates, 0);
	assert.equal(manager.getState('terminal-probe').foregroundExecs[0].running, false);
	updates = 0;
	dispatch('background_tasks', { chat_id: 'terminal-probe', tasks: [] });
	assert.equal(updates, 1);
	(manager as any).patchState('terminal-probe', { activeStreamId: null });
	updates = 0;
	dispatch('execute_output', { ...frame, exec_id: 'exec-2' });
	assert.equal(updates, 1);
	assert.equal(manager.getState('terminal-probe').activeStreamId, null);
	unsubscribe();
});

test('foreground handoff retains its capability and background shell identity', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('handoff', 'run command', COMPOSER_PREFS);
	const dispatch = handlers.get('handoff')!;
	const frame = {
		chat_id: 'handoff', stream_id: 'stream-1', exec_id: 'exec-1',
		tool_call_id: 'call-1', command: 'sleep 60', running: true,
		exit_code: null, output: 'started', can_background: true,
	};
	dispatch('execute_output', frame);
	assert.equal(manager.getState('handoff').foregroundExecs[0].can_background, true);
	dispatch('execute_output', { ...frame, running: false, can_background: false, shell_id: 'bg_1' });
	dispatch('execute_output', frame);
	const execution = manager.getState('handoff').foregroundExecs[0];
	assert.equal(execution.running, false);
	assert.equal(execution.can_background, false);
	assert.equal(execution.shell_id, 'bg_1');
	assert.equal(execution.exit_code, null);
});

test('a live foreground exec carries its automatic handoff time until it stops running', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('countdown', 'run command', COMPOSER_PREFS);
	const dispatch = handlers.get('countdown')!;
	const frame = {
		chat_id: 'countdown', stream_id: 'stream-1', exec_id: 'exec-1',
		tool_call_id: 'call-1', command: 'npm test', running: true,
		exit_code: null, output: '', can_background: true, background_at: 1_900_000_060,
	};
	dispatch('execute_output', frame);
	assert.equal(manager.getState('countdown').foregroundExecs[0].background_at, 1_900_000_060);
	// Malformed values never become a countdown.
	dispatch('execute_output', { ...frame, exec_id: 'exec-2', background_at: '60' });
	assert.equal(manager.getState('countdown').foregroundExecs[1].background_at, null);
	// A finished or handed-off command has no pending handoff.
	dispatch('execute_output', { ...frame, running: false, shell_id: 'bg_1' });
	assert.equal(manager.getState('countdown').foregroundExecs.find(e => e.exec_id === 'exec-1')?.background_at, null);
});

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

test('ChatStreamManager forwards workspace config changed notifications', () => {
	const optionPayloads: WorkspaceConfigChangedPayload[] = [];
	const listenerPayloads: WorkspaceConfigChangedPayload[] = [];
	const manager = new ChatStreamManager({
		onWorkspaceConfigChanged: (payload) => optionPayloads.push(payload),
	});
	const unsubscribe = manager.onWorkspaceConfigChanged((payload) => listenerPayloads.push(payload));
	const payload: WorkspaceConfigChangedPayload = { workspace_id: 'ws_123', tools: [] };

	(manager as any).handleWorkspaceConfigChanged(payload);

	assert.deepEqual(optionPayloads, [payload]);
	assert.deepEqual(listenerPayloads, [payload]);

	unsubscribe();
	(manager as any).handleWorkspaceConfigChanged({ workspace_id: 'ws_456' });

	assert.deepEqual(optionPayloads, [payload, { workspace_id: 'ws_456' }]);
	assert.deepEqual(listenerPayloads, [payload]);
});

test('a prompt admission stops thinking when its desired join never settles', { timeout: 5_000 }, async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let resolveJoin!: (ack: { status: string }) => void;
	let joinStarted!: () => void;
	const joining = new Promise<void>((resolve) => { joinStarted = resolve; });
	let promptEmitted = false;
	const manager = new ChatStreamManager({ promptAdmissionTimeoutMs: 5 });
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = {
		connected: true,
		joinChat: () => new Promise<{ status: string }>((resolve) => {
			resolveJoin = resolve;
			joinStarted();
		}),
		sendPrompt: async () => {
			promptEmitted = true;
			return { accepted: true };
		},
		onChatEvent: () => {},
		offChatEvent: () => {},
	};

	const submission = manager.send('chat-stuck-join', 'hello', COMPOSER_PREFS);
	await joining;
	t.mock.timers.tick(5);
	const outcome = await submission;

	assert.equal(outcome, false);
	assert.equal(promptEmitted, false, 'a prompt must not be emitted before joining its room');
	assert.equal(manager.getState('chat-stuck-join').status, 'error');
	assert.match(
		manager.getState('chat-stuck-join').error ?? '',
		/Runtime connection did not recover before prompt admission/,
	);
	assert.equal(manager.getState('chat-stuck-join').messages.length, 0);

	resolveJoin({ status: 'joined' });
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(
		(manager as any).joinedChats.has('chat-stuck-join'),
		true,
		'background desired-room recovery must continue after the foreground send stops waiting',
	);
});

test('ChatStreamManager exposes numbered LLM retries as live-only state', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-llm-retry', 'hello', COMPOSER_PREFS);
	const handler = handlers.get('chat-llm-retry');
	assert.ok(handler);

	handler('status', {
		status: 'llm_retrying',
		message: 'Model temporarily unavailable — retrying 1/4…',
		retry_attempt: 1,
		max_retries: 4,
		wait_seconds: 0.5,
	});
	let state = manager.getState('chat-llm-retry');
	assert.deepEqual(state.llmRetryStatus, {
		message: 'Model temporarily unavailable — retrying 1/4…',
		messages: ['Model temporarily unavailable — retrying 1/4…'],
		exhausted: false,
		retryAttempt: 1,
		maxRetries: 4,
		waitSeconds: 0.5,
	});
	assert.equal(
		state.messages.some((message) => message.role === 'status'),
		false,
		'retry status must not become transcript history',
	);

	for (const retryAttempt of [2, 3, 4]) {
		handler('status', {
			status: 'llm_retrying',
			message: `Model temporarily unavailable — retrying ${retryAttempt}/4…`,
			retry_attempt: retryAttempt,
			max_retries: 4,
			wait_seconds: 1,
		});
	}
	state = manager.getState('chat-llm-retry');
	assert.equal(state.llmRetryStatus?.retryAttempt, 4);
	assert.deepEqual(state.llmRetryStatus?.messages, [
		'Model temporarily unavailable — retrying 1/4…',
		'Model temporarily unavailable — retrying 2/4…',
		'Model temporarily unavailable — retrying 3/4…',
		'Model temporarily unavailable — retrying 4/4…',
	]);

	// A duplicate live event updates the current line without adding another row.
	handler('status', {
		status: 'llm_retrying',
		message: 'Model temporarily unavailable — retrying 4/4…',
		retry_attempt: 4,
		max_retries: 4,
		wait_seconds: 1,
	});
	assert.equal(manager.getState('chat-llm-retry').llmRetryStatus?.messages.length, 4);

	handler('text_delta', { text: 'Recovered.' });
	state = manager.getState('chat-llm-retry');
	assert.equal(state.llmRetryStatus, null);
	assert.equal(
		state.messages.find((message) => message.role === 'assistant')?.content,
		'Recovered.',
	);
});

test('ChatStreamManager exposes runtime progress without persisting it into the transcript', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-runtime-progress', 'hello', COMPOSER_PREFS);
	const handler = handlers.get('chat-runtime-progress');
	assert.ok(handler);

	handler('status', {
		status: 'requesting_completion',
		message: 'Requesting completion from llm-1.',
	});
	let state = manager.getState('chat-runtime-progress') as ChatStreamState & {
		runtimeStatusMessage?: string | null;
	};
	assert.equal(state.runtimeStatusMessage, 'Requesting completion from llm-1.');
	assert.equal(state.messages.some((message) => message.role === 'status'), false);

	handler('done', {});
	state = manager.getState('chat-runtime-progress');
	assert.equal(state.runtimeStatusMessage, null, 'terminal state clears live progress');
});

test('ChatStreamManager retains exhausted LLM retries as terminal live-only state', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-llm-exhausted', 'hello', COMPOSER_PREFS);
	const handler = handlers.get('chat-llm-exhausted');
	assert.ok(handler);

	for (const retryAttempt of [1, 2, 3, 4]) {
		handler('status', {
			status: 'llm_retrying',
			message: `Model temporarily unavailable — retrying ${retryAttempt}/4…`,
			retry_attempt: retryAttempt,
			max_retries: 4,
			wait_seconds: 1,
		});
	}
	handler('status', {
		status: 'llm_retry_exhausted',
		message: 'Unable to reach the model after 5 attempts.',
		retry_attempt: 4,
		max_retries: 4,
		wait_seconds: 0,
	});
	handler('error', { error: 'The model service is temporarily unavailable.' });

	const state = manager.getState('chat-llm-exhausted');
	assert.equal(state.status, 'error');
	assert.equal(state.streamingMessageId, null);
	assert.equal(
		state.messages.find((message) => message.role === 'user')?.messageId,
		'user-chat-llm-exhausted',
		'failed turns retain the durable user id required by regenerate',
	);
	assert.equal(state.llmRetryStatus?.exhausted, true);
	assert.equal(state.llmRetryStatus?.message, 'Unable to reach the model after 5 attempts.');
	assert.deepEqual(state.llmRetryStatus?.messages, [
		'Model temporarily unavailable — retrying 1/4…',
		'Model temporarily unavailable — retrying 2/4…',
		'Model temporarily unavailable — retrying 3/4…',
		'Model temporarily unavailable — retrying 4/4…',
		'Unable to reach the model after 5 attempts.',
	]);
	assert.equal(
		state.messages.some((message) => (
			message.content.includes('retrying')
			|| message.content.includes('Unable to reach the model after')
		)),
		false,
	);
});

test('ChatStreamManager does not infer exhaustion from an unrelated terminal error', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-llm-changed-error', 'hello', COMPOSER_PREFS);
	const handler = handlers.get('chat-llm-changed-error');
	assert.ok(handler);

	for (const retryAttempt of [1, 2, 3, 4]) {
		handler('status', {
			status: 'llm_retrying',
			message: `Model temporarily unavailable — retrying ${retryAttempt}/4…`,
			retry_attempt: retryAttempt,
			max_retries: 4,
			wait_seconds: 1,
		});
	}
	handler('error', { error: 'The model service rejected the request as unauthorized.' });

	const state = manager.getState('chat-llm-changed-error');
	assert.equal(state.llmRetryStatus, null);
	assert.equal(state.error, 'The model service rejected the request as unauthorized.');
});

test('ChatStreamManager clears post-resume retry state when provider activity resumes', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-resumed-llm-retry', 'hello', COMPOSER_PREFS);
	(manager as any).attachPostResumeHandler('chat-resumed-llm-retry');
	const handler = handlers.get('chat-resumed-llm-retry');
	assert.ok(handler);

	handler('status', {
		status: 'llm_retrying',
		retry_attempt: 1,
		max_retries: 4,
		wait_seconds: 0.25,
	});
	assert.equal(
		manager.getState('chat-resumed-llm-retry').llmRetryStatus?.message,
		'Model temporarily unavailable — retrying 1/4…',
	);

	handler('usage', { input_tokens: 2, output_tokens: 1, total_tokens: 3 });
	const state = manager.getState('chat-resumed-llm-retry');
	assert.equal(state.llmRetryStatus, null);
	assert.equal(state.lastUsage?.total_tokens, 3);
});

test('ordinary prompt retries keep one id for an exact ambiguous payload and retire it definitively', async () => {
	const manager = new ChatStreamManager({ promptCommitTimeoutMs: 5 });
	const handlers = new Map<string, ChatEventHandler>();
	const submissionIds: string[] = [];
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = {
		connected: true,
		joinChat: async () => ({ status: 'joined' }),
		sendPrompt: async (chatId: string, _prompt: string, opts?: { submission_id?: string }) => {
			const submissionId = opts?.submission_id ?? '';
			submissionIds.push(submissionId);
			if (submissionIds.length === 1) throw new Error('transport ack was lost');
			if (submissionIds.length === 3) {
				queueMicrotask(() => handlers.get(chatId)?.('prompt_committed', {
					chat_id: chatId,
					stream_id: 'stream-3',
					submission_id: submissionId,
					user_message_id: 'user-3',
				}));
				return { accepted: true, stream_id: 'stream-3', submission_id: submissionId };
			}
			return { accepted: false, error: 'definitive rejection' };
		},
		onChatEvent: (chatId: string, handler: ChatEventHandler) => handlers.set(chatId, handler),
		offChatEvent: (chatId: string, handler: ChatEventHandler) => {
			if (handlers.get(chatId) === handler) handlers.delete(chatId);
		},
	};

	assert.equal(await manager.send('chat-retry', 'payload A', COMPOSER_PREFS), false);
	assert.equal(await manager.send('chat-retry', 'payload B', COMPOSER_PREFS), false);
	assert.equal(await manager.send('chat-retry', 'payload A', COMPOSER_PREFS), true);
	assert.equal(await manager.send('chat-retry', 'payload A', COMPOSER_PREFS), false);
	assert.equal(await manager.send('chat-retry', 'payload C', COMPOSER_PREFS), false);
	assert.equal(await manager.send('chat-retry', 'payload C', COMPOSER_PREFS), false);

	assert.match(submissionIds[0] ?? '', /^sub_[a-f0-9]{48}$/);
	assert.notEqual(submissionIds[1], submissionIds[0], 'changed payload must get a new id');
	assert.equal(submissionIds[2], submissionIds[0], 'exact retry must reuse the ambiguous id');
	assert.notEqual(submissionIds[3], submissionIds[0], 'correlated commit retires the retry id');
	assert.notEqual(submissionIds[5], submissionIds[4], 'definitive rejection retires the retry id');
});

test('durable event or snapshot wins over a delayed failed transport ack', async (t) => {
	for (const confirmation of ['event', 'snapshot'] as const) {
		await t.test(confirmation, async () => {
			const manager = new ChatStreamManager({ promptCommitTimeoutMs: 1_000 });
			const handlers = new Set<ChatEventHandler>();
			const submissionIds: string[] = [];
			let rejectAck: ((error: Error) => void) | undefined;
			(manager as any).runtimeUrl = 'http://runtime.test';
			(manager as any).socket = {
				connected: true,
				joinChat: async () => ({ status: 'joined' }),
				sendPrompt: async (_chatId: string, _prompt: string, opts?: { submission_id?: string }) => {
					submissionIds.push(opts?.submission_id ?? '');
					if (submissionIds.length > 1) return { accepted: false, error: 'done' };
					return new Promise<never>((_resolve, reject) => {
						rejectAck = reject;
					});
				},
				onChatEvent: (_chatId: string, handler: ChatEventHandler) => handlers.add(handler),
				offChatEvent: (_chatId: string, handler: ChatEventHandler) => handlers.delete(handler),
			};

			const chatId = `chat-durable-${confirmation}`;
			const first = manager.send(chatId, 'same payload', COMPOSER_PREFS);
			for (let attempt = 0; attempt < 50 && !rejectAck; attempt += 1) {
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
			}
			assert.ok(rejectAck);
			const submissionId = submissionIds[0];
			assert.ok(submissionId);
			if (confirmation === 'event') {
				for (const handler of handlers) {
					handler('prompt_committed', {
						chat_id: chatId,
						stream_id: 'stream-durable',
						submission_id: submissionId,
						user_message_id: 'user-durable',
					});
				}
			} else {
				(manager as any).applySnapshot(chatId, {
					type: 'stream_snapshot',
					chat_id: chatId,
					stream_id: 'stream-durable',
					submission_id: submissionId,
					seq: 1,
					status: 'streaming',
					assistant_content: '',
					assistant_parts: [],
					prompt_committed: true,
					user_message_id: 'user-durable',
				});
			}

			assert.equal(await first, true);
			assert.equal(
				manager.getState(chatId).messages.find((message) => message.role === 'user')?.messageId,
				'user-durable',
			);
			rejectAck(new Error('late ack timeout'));
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal((manager as any).retrySubmissionIds.has(chatId), false);

			assert.equal(await manager.send(chatId, 'same payload', COMPOSER_PREFS), false);
			assert.notEqual(submissionIds[1], submissionIds[0]);
		});
	}
});

test('post-resume prompt_committed settles a submission whose snapshot was still pre-commit', async () => {
	const manager = new ChatStreamManager({ promptCommitTimeoutMs: 1_000 });
	const handlers = new Map<string, ChatEventHandler>();
	const chatId = 'chat-pre-commit-resume';
	let submissionId = '';
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = {
		connected: true,
		joinChat: async () => ({ status: 'joined' }),
		sendPrompt: async (_chatId: string, _prompt: string, opts?: { submission_id?: string }) => {
			submissionId = opts?.submission_id ?? '';
			return {
				accepted: true,
				stream_id: 'stream-pre-commit',
				submission_id: submissionId,
			};
		},
		resumeStream: async () => ({
			status: 'snapshot',
			snapshot: {
				type: 'stream_snapshot',
				chat_id: chatId,
				stream_id: 'stream-pre-commit',
				submission_id: submissionId,
				seq: 0,
				status: 'streaming',
				assistant_content: '',
				assistant_parts: [],
				prompt_committed: false,
			},
		}),
		onChatEvent: (id: string, handler: ChatEventHandler) => handlers.set(id, handler),
		offChatEvent: (id: string, handler: ChatEventHandler) => {
			if (handlers.get(id) === handler) handlers.delete(id);
		},
	};

	const send = manager.send(chatId, 'survive reconnect', COMPOSER_PREFS);
	for (let attempt = 0; attempt < 50 && !manager.getState(chatId).activeStreamId; attempt += 1) {
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	}
	assert.ok(submissionId);
	assert.equal(manager.getState(chatId).activeStreamId, 'stream-pre-commit');

	await manager.resumeStream(chatId);
	const resumedHandler = handlers.get(chatId);
	assert.ok(resumedHandler);
	resumedHandler('prompt_committed', {
		chat_id: chatId,
		stream_id: 'stream-other',
		submission_id: 'sub_other1234567890',
		user_message_id: 'user-other',
	});
	assert.equal((manager as any).pendingPromptCommits.has(chatId), true);
	assert.equal(manager.getState(chatId).activeStreamId, 'stream-pre-commit');
	resumedHandler('prompt_committed', {
		chat_id: chatId,
		stream_id: 'stream-pre-commit',
		submission_id: submissionId,
		user_message_id: 'user-pre-commit',
	});

	assert.equal(await send, true);
	assert.equal(manager.getState(chatId).error, null);
	assert.equal(
		manager.getState(chatId).messages.some((message) => message.role === 'user'),
		true,
	);
});

test('late accepted acks cannot resurrect closed, cleared, or disconnected chats', async (t) => {
	for (const action of ['close', 'clear', 'disconnect'] as const) {
		await t.test(action, async () => {
			const manager = new ChatStreamManager({ promptCommitTimeoutMs: 1_000 });
			let resolveAck: ((ack: Record<string, unknown>) => void) | undefined;
			let submissionId = '';
			(manager as any).runtimeUrl = 'http://runtime.test';
			(manager as any).socket = {
				connected: true,
				joinChat: async () => ({ status: 'joined' }),
				sendPrompt: async (_chatId: string, _prompt: string, opts?: { submission_id?: string }) => {
					submissionId = opts?.submission_id ?? '';
					return new Promise<Record<string, unknown>>((resolve) => {
						resolveAck = resolve;
					});
				},
				onChatEvent: () => {},
				offChatEvent: () => {},
				leaveChat: () => {},
				close: () => {},
			};

			const chatId = `chat-late-${action}`;
			const send = manager.send(chatId, 'ordinary prompt', COMPOSER_PREFS);
			for (let attempt = 0; attempt < 50 && !resolveAck; attempt += 1) {
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
			}
			assert.ok(resolveAck);
			if (action === 'close') manager.closeChat(chatId);
			else if (action === 'clear') manager.clearChat(chatId);
			else manager.disconnect();

			assert.equal(await send, false);
			assert.equal((manager as any).sendAdmissions.has(chatId), false);
			assert.equal((manager as any).retrySubmissionIds.has(chatId), true);
			resolveAck({
				accepted: true,
				stream_id: 'stream-late',
				submission_id: submissionId,
				prompt_committed: true,
				snapshot: {
					type: 'stream_snapshot',
					chat_id: chatId,
					stream_id: 'stream-late',
					submission_id: submissionId,
					seq: 2,
					status: 'streaming',
					assistant_content: 'must not appear',
					assistant_parts: [{ type: 'text', content: 'must not appear' }],
					prompt_committed: true,
					user_message_id: 'user-late',
				},
			});
			await new Promise<void>((resolve) => setImmediate(resolve));

			const state = manager.getState(chatId);
			assert.equal(state.activeStreamId, null);
			assert.deepEqual(state.messages, []);
			assert.equal(state.status, action === 'close' ? 'error' : 'idle');
		});
	}
});

test('disconnect aborts an ordinary submission while its payload identity is hashing', async () => {
	const manager = new ChatStreamManager();
	let releaseIdentity: (() => void) | undefined;
	let identityStarted: (() => void) | undefined;
	const started = new Promise<void>((resolve) => {
		identityStarted = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		releaseIdentity = resolve;
	});
	const chatId = 'chat-disconnect-hash';
	const payloadKey = 'delayed-payload-key';
	const submissionId = 'sub_1234567890abcdef';
	(manager as any).resolveSubmissionIdentity = async () => {
		identityStarted?.();
		await gate;
		(manager as any).retrySubmissionIds.set(
			chatId,
			new Map([[payloadKey, submissionId]]),
		);
		return { submissionId, retryPayloadKey: payloadKey };
	};
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = { connected: true, close: () => {} };

	const send = manager.send(chatId, 'ordinary prompt', COMPOSER_PREFS);
	await started;
	manager.disconnect();
	releaseIdentity?.();

	assert.equal(await send, false);
	assert.equal((manager as any).sendAdmissions.has(chatId), false);
	assert.equal((manager as any).retrySubmissionIds.has(chatId), false);
	assert.deepEqual(manager.getState(chatId), EMPTY_STREAM_STATE);
});

test('ordinary submission publishes its optimistic turn before payload identity hashing completes', async () => {
	const manager = new ChatStreamManager();
	let releaseIdentity: (() => void) | undefined;
	let identityStarted: (() => void) | undefined;
	const started = new Promise<void>((resolve) => {
		identityStarted = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		releaseIdentity = resolve;
	});
	const chatId = 'chat-optimistic-before-hash';
	(manager as any).resolveSubmissionIdentity = async () => {
		identityStarted?.();
		await gate;
		return {
			submissionId: 'sub_optimistic_before_hash',
			retryPayloadKey: 'optimistic-before-hash-key',
		};
	};
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = { connected: true, close: () => {} };

	const send = manager.send(chatId, 'visible immediately', COMPOSER_PREFS);
	await started;
	const state = manager.getState(chatId);
	assert.equal(state.status, 'submitted');
	assert.equal(state.messages[0]?.role, 'user');
	assert.equal(state.messages[0]?.content, 'visible immediately');
	assert.equal(state.messages[1]?.role, 'assistant');
	assert.equal(state.messages[1]?.content, '');
	assert.ok(state.streamingMessageId);

	manager.disconnect();
	releaseIdentity?.();
	assert.equal(await send, false);
});

test('same-runtime reconnect refreshes auth and terminal errors unwind prompt admission', async () => {
	const manager = new ChatStreamManager();
	const reconnectAuth: Array<Record<string, string> | undefined> = [];
	const updatedAuth: Array<Record<string, string> | undefined> = [];
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socketAuth = { token: 'old-token' };
	(manager as any).socket = {
		connected: false,
		updateAuth: (auth?: Record<string, string>) => updatedAuth.push(auth),
		reconnect: (auth?: Record<string, string>) => reconnectAuth.push(auth),
		waitUntilConnected: (_timeoutMs: number, signal: AbortSignal) =>
			new Promise<void>((_resolve, reject) => {
				signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			}),
		joinChat: async () => {
			throw new Error('join must wait for reconnect');
		},
	};

	const send = manager.send('chat-auth', 'ordinary prompt', COMPOSER_PREFS);
	for (let attempt = 0; attempt < 50 && !(manager as any).connectAbortController; attempt += 1) {
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	}
	assert.ok((manager as any).connectAbortController);

	const reconnect = manager.connect('http://runtime.test', { token: 'fresh-token' });
	assert.deepEqual(updatedAuth.at(-1), { token: 'fresh-token' });
	assert.deepEqual(reconnectAuth, [{ token: 'old-token' }]);

	const terminal = Object.assign(new Error('authentication rejected'), {
		code: 'unauthorized',
		terminal: true,
	});
	(manager as any).handleConnectionError(terminal);

	await assert.rejects(reconnect, /authentication rejected/);
	assert.equal(await send, false);
	assert.equal((manager as any).sendAdmissions.has('chat-auth'), false);
	assert.equal((manager as any).retrySubmissionIds.has('chat-auth'), false);
	assert.deepEqual(manager.getState('chat-auth').messages, []);
});

test('close and clear abort a reconnecting admission before join', async (t) => {
	for (const action of ['close', 'clear'] as const) {
		await t.test(action, async () => {
			const manager = new ChatStreamManager();
			let joinCount = 0;
			(manager as any).runtimeUrl = 'http://runtime.test';
			(manager as any).socket = {
				connected: false,
				updateAuth: () => {},
				reconnect: () => {},
				waitUntilConnected: (_timeoutMs: number, signal: AbortSignal) =>
					new Promise<void>((_resolve, reject) => {
						signal.addEventListener('abort', () => reject(signal.reason), { once: true });
					}),
				joinChat: async () => {
					joinCount += 1;
					return { status: 'joined' };
				},
				leaveChat: () => {},
				onChatEvent: () => {},
				offChatEvent: () => {},
				close: () => {},
			};

			const chatId = `chat-${action}`;
			const send = manager.send(chatId, 'ordinary prompt', COMPOSER_PREFS);
			for (let attempt = 0; attempt < 50 && !(manager as any).connectAbortController; attempt += 1) {
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
			}
			assert.ok((manager as any).connectAbortController);
			if (action === 'close') manager.closeChat(chatId);
			else manager.clearChat(chatId);

			assert.equal(await send, false);
			assert.equal(joinCount, 0);
			assert.equal((manager as any).sendAdmissions.has(chatId), false);
			assert.equal((manager as any).retrySubmissionIds.has(chatId), false);
			assert.deepEqual(manager.getState(chatId).messages, []);
			manager.disconnect({ preserveState: true });
		});
	}
});

test('ChatStreamManager history hydration preserves in-flight assistant stream', () => {
	const manager = new ChatStreamManager();
	const activeAssistant = {
		id: 'assistant-live',
		role: 'assistant' as const,
		content: 'partial',
		contentParts: [{ type: 'text' as const, content: 'partial' }],
	};

		(manager as any).patchState('chat-1', {
			status: 'streaming',
			messages: [activeAssistant],
			activeStreamId: 'stream-1',
			subAgentTasks: {},
		} satisfies Partial<ChatStreamState>);

	const record: ChatRecord = {
		chat_id: 'chat-1',
		title: 'Chat',
		status: 'active',
		is_pinned: false,
		metadata: {},
		extra: {},
		model: 'llm-1',
		composer_preferences: { mode: null, llm_id: 'llm-1', extra_tool_server_ids: [] },
		tool_count: 0,
		local_tools: [],
		warnings: [],
		messages: [
			{
				message_id: 'msg-user-1',
				chat_id: 'chat-1',
				role: 'user',
				content: 'hello',
				metadata: {},
				variant_count: 1,
			},
		],
	};

	manager.hydrateFromRecord('chat-1', record);
	const state = manager.getState('chat-1');

	assert.equal(state.status, 'streaming');
	assert.equal(state.activeStreamId, 'stream-1');
	assert.equal(state.streamingMessageId, 'assistant-live');
	assert.equal(state.messages.length, 2);
	assert.equal(state.messages[0]?.messageId, 'msg-user-1');
	assert.equal(state.messages[1]?.id, 'assistant-live');
	assert.equal(state.messages[1]?.content, 'partial');

	const builder = (manager as any).builders.get('chat-1');
	builder.applyEvent({ type: 'text_delta', text: ' response' });
	assert.equal(builder.getMessages()[1]?.content, 'partial response');
});

test('ChatStreamManager hydrates context from segment estimate only', () => {
	const manager = new ChatStreamManager();
	const baseRecord: ChatRecord = {
		chat_id: 'chat-ctx',
		title: 'Chat',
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
		cumulative_usage: {
			input_tokens: 127000,
			output_tokens: 3000,
			total_tokens: 130000,
		},
	};

	manager.hydrateFromRecord('chat-ctx', baseRecord);
	assert.equal(manager.getState('chat-ctx').lastUsage, null);

	manager.hydrateFromRecord('chat-ctx', {
		...baseRecord,
		context_tokens_estimate: 0,
	});
	assert.deepEqual(manager.getState('chat-ctx').lastUsage, {
		input_tokens: 0,
		output_tokens: 0,
		total_tokens: 0,
		context_tokens: 0,
	});

	manager.hydrateFromRecord('chat-ctx', {
		...baseRecord,
		context_tokens_estimate: 2048,
	});
	assert.deepEqual(manager.getState('chat-ctx').lastUsage, {
		input_tokens: 0,
		output_tokens: 0,
		total_tokens: 0,
		context_tokens: 2048,
	});
});

test('ChatStreamManager hydrates and replaces chat todos from todo_state events', async () => {
	const manager = new ChatStreamManager();
	const record: ChatRecord = {
		chat_id: 'chat-todos',
		title: 'Chat',
		status: 'active',
		is_pinned: false,
		metadata: {},
		extra: {
			todos: [
				{
					id: 't1',
					content: 'Run tests',
					status: 'pending',
					active_form: 'Running tests',
					depends_on: [],
				},
				{ id: 'bad', content: 'Missing fields' },
			],
		},
		model: 'llm-1',
		composer_preferences: { mode: null, llm_id: 'llm-1', extra_tool_server_ids: [] },
		tool_count: 0,
		local_tools: [],
		warnings: [],
		messages: [],
	};

	manager.hydrateFromRecord('chat-todos', record);
	assert.deepEqual(manager.getState('chat-todos').todos, [
		{
			id: 't1',
			content: 'Run tests',
			status: 'pending',
			active_form: 'Running tests',
			parent_id: undefined,
			depends_on: [],
		},
	]);

	const handlers = attachFakeSocket(manager);
	await manager.send('chat-todos', 'Continue', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-todos');
	assert.ok(handler);
	handler('todo_state', {
		chat_id: 'chat-todos',
		todos: [
			{
				id: 't1',
				content: 'Run tests',
				status: 'completed',
				active_form: 'Running tests',
				parent_id: null,
				depends_on: [],
			},
			{ id: 'bad', content: 'Still missing fields' },
		],
	});

	assert.deepEqual(manager.getState('chat-todos').todos, [
		{
			id: 't1',
			content: 'Run tests',
			status: 'completed',
			active_form: 'Running tests',
			parent_id: null,
			depends_on: [],
		},
	]);
	assert.deepEqual(manager.getState('chat-todos').chat?.extra.todos, manager.getState('chat-todos').todos);
});

test('ChatStreamManager accumulates delegated task stream events', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);

	await manager.send('chat-tasks', 'Continue', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-tasks');
	assert.ok(handler);

	handler('sub_agent_event', {
		chat_id: 'chat-tasks',
		task_id: 'task-1',
		parent_tool_call_id: 'tc-parent',
		kind: 'task_started',
		description: 'Inspect auth flow',
		subagent_type: 'debugger',
	});
	handler('sub_agent_event', {
		chat_id: 'chat-tasks',
		task_id: 'task-1',
		kind: 'task_completed',
		output: 'Patch auth guard.',
	});

	const task = manager.getState('chat-tasks').subAgentTasks['task-1'];
	assert.ok(task);
	assert.equal(task.parentToolCallId, 'tc-parent');
	assert.equal(task.subagentType, 'debugger');
	assert.equal(task.status, 'completed');
	assert.equal(task.output, 'Patch auth guard.');
});

test('ChatStreamManager preserves live todos over stale chat summary updates', () => {
	const manager = new ChatStreamManager();
	const liveTodos = [
		{
			id: 't1',
			content: 'Run tests',
			status: 'completed' as const,
			active_form: 'Running tests',
			parent_id: null,
			depends_on: [],
		},
	];
	const staleTodos = [
		{
			id: 't1',
			content: 'Run tests',
			status: 'pending' as const,
			active_form: 'Running tests',
			parent_id: null,
			depends_on: [],
		},
	];

	(manager as any).patchState('chat-live-todos', {
		status: 'streaming',
		activeStreamId: 'stream-1',
		chat: chatSummary('chat-live-todos', { todos: liveTodos }),
		todos: liveTodos,
		subAgentTasks: {},
	} satisfies Partial<ChatStreamState>);

	manager.updateChat('chat-live-todos', chatSummary('chat-live-todos', { todos: staleTodos }));

	const state = manager.getState('chat-live-todos');
	assert.deepEqual(state.todos, liveTodos);
	assert.deepEqual(state.chat?.extra.todos, liveTodos);
});

test('ChatStreamManager shows persisted todos while preserving an active stream', () => {
	const manager = new ChatStreamManager();

	(manager as any).patchState('chat-active-todos', {
		status: 'streaming',
		activeStreamId: 'stream-1',
		todos: [],
		subAgentTasks: {},
	} satisfies Partial<ChatStreamState>);

	manager.hydrateFromRecord('chat-active-todos', {
		chat_id: 'chat-active-todos',
		title: 'Chat',
		status: 'active',
		is_pinned: false,
		metadata: {},
		extra: {
			todos: [
				{
					id: 't1',
					content: 'Review current todos',
					status: 'in_progress',
					active_form: 'Reviewing current todos',
					depends_on: [],
				},
			],
		},
		model: 'llm-1',
		composer_preferences: { mode: null, llm_id: 'llm-1', extra_tool_server_ids: [] },
		tool_count: 0,
		local_tools: [],
		warnings: [],
		messages: [],
	});

	const state = manager.getState('chat-active-todos');
	assert.equal(state.status, 'streaming');
	assert.equal(state.activeStreamId, 'stream-1');
	assert.deepEqual(state.todos, [
		{
			id: 't1',
			content: 'Review current todos',
			status: 'in_progress',
			active_form: 'Reviewing current todos',
			parent_id: undefined,
			depends_on: [],
		},
	]);
});

test('ChatStreamManager does not infer todos from message tool parts', () => {
	const manager = new ChatStreamManager();
	const record: ChatRecord = {
		chat_id: 'chat-tool-parts-todos',
		title: 'Chat',
		status: 'active',
		is_pinned: false,
		metadata: {},
		extra: {},
		model: 'llm-1',
		composer_preferences: { mode: null, llm_id: 'llm-1', extra_tool_server_ids: [] },
		tool_count: 0,
		local_tools: [],
		warnings: [],
		messages: [
			{
				message_id: 'msg-assistant-1',
				chat_id: 'chat-tool-parts-todos',
				role: 'assistant',
				content: 'Working on it',
				metadata: {},
				variant_count: 1,
				content_parts: [
					{
						type: 'tool-call',
						toolName: 'add_todo',
						toolCallId: 'tc-add',
						args: JSON.stringify({
							content: 'Old todo',
							active_form: 'Adding old todo',
						}),
						state: 'completed',
					},
					{
						type: 'tool-result',
						toolCallId: 'tc-add',
						result: "Added todo 'Old todo' with ID: old12345",
					},
				],
			},
		],
	};

	manager.hydrateFromRecord('chat-tool-parts-todos', record);
	assert.deepEqual(manager.getState('chat-tool-parts-todos').todos, []);
});

test('ChatStreamManager keeps earlier turns\' sub-agent tasks across a snapshot', () => {
	const manager = new ChatStreamManager();
	(manager as any).applySubAgentEvent('chat', { task_id: 'earlier', kind: 'task_started', description: 'Turn one' });
	(manager as any).applySubAgentEvent('chat', { task_id: 'earlier', kind: 'task_completed', output: 'done' });
	(manager as any).applySubAgentEvent('chat', { task_id: 'current', kind: 'task_started', description: 'Turn three' });
	(manager as any).applySnapshot('chat', { type: 'stream_snapshot', chat_id: 'chat', stream_id: 'stream', seq: 4,
		status: 'streaming', assistant_content: '', assistant_parts: [],
		sub_agent_tasks: { current: { ...manager.getState('chat').subAgentTasks.current, status: 'waiting_for_connection' } } });
	const tasks = manager.getState('chat').subAgentTasks;
	assert.equal(tasks.earlier?.status, 'completed');
	assert.equal(tasks.current?.status, 'waiting_for_connection');
	// The client misses that turn's end and reconnects into the next turn.
	(manager as any).applySnapshot('chat', { type: 'stream_snapshot', chat_id: 'chat', stream_id: 'stream-2', seq: 1,
		status: 'streaming', assistant_content: '', assistant_parts: [], sub_agent_tasks: {} });
	const next = manager.getState('chat').subAgentTasks;
	assert.deepEqual(Object.keys(next).sort(), ['current', 'earlier']);
	assert.equal(next.earlier?.status, 'completed');
	assert.equal(next.current?.status, 'aborted');
});

test('ChatStreamManager restores usage from stream snapshots', () => {
	const manager = new ChatStreamManager();

	(manager as any).applySnapshot('chat-snapshot', {
		type: 'stream_snapshot',
		chat_id: 'chat-snapshot',
		stream_id: 'stream-1',
		seq: 3,
		status: 'streaming',
		assistant_content: 'partial',
		assistant_parts: [{ type: 'text', content: 'partial' }],
		last_usage: {
			input_tokens: 12000,
			output_tokens: 100,
			total_tokens: 12100,
			cache_read_tokens: 6000,
			cache_write_tokens: 1000,
		},
		last_context_usage: {
			context_tokens_estimate: 2048,
			context_window: 32000,
			context_fraction: 0.064,
			compact_threshold: 0.85,
			will_compact: false,
		},
	});

	assert.deepEqual(manager.getState('chat-snapshot').lastUsage, {
		input_tokens: 12000,
		output_tokens: 100,
		total_tokens: 12100,
		cache_read_tokens: 6000,
		cache_write_tokens: 1000,
		context_tokens: 2048,
		context_window: 32000,
		context_fraction: 0.064,
		compact_threshold: 0.85,
		will_compact: false,
	});
});

test('ChatStreamManager preserves active context when legacy snapshots only include provider usage', () => {
	const manager = new ChatStreamManager();

	(manager as any).patchState('chat-legacy-snapshot', {
		lastUsage: {
			input_tokens: 0,
			output_tokens: 0,
			total_tokens: 0,
			context_tokens: 4096,
			context_window: 32000,
		},
	});
	(manager as any).applySnapshot('chat-legacy-snapshot', {
		type: 'stream_snapshot',
		chat_id: 'chat-legacy-snapshot',
		stream_id: 'stream-1',
		seq: 3,
		status: 'streaming',
		assistant_content: 'partial',
		assistant_parts: [{ type: 'text', content: 'partial' }],
		last_usage: {
			input_tokens: 12000,
			output_tokens: 100,
			total_tokens: 12100,
		},
	});

	assert.deepEqual(manager.getState('chat-legacy-snapshot').lastUsage, {
		input_tokens: 12000,
		output_tokens: 100,
		total_tokens: 12100,
		cache_read_tokens: 0,
		cache_write_tokens: 0,
		context_tokens: 4096,
		context_window: 32000,
	});
});

test('ChatStreamManager keeps provider total tokens when context usage updates', () => {
	const manager = new ChatStreamManager();
	let handler = null as ((eventName: string, data: Record<string, unknown>) => void) | null;
	(manager as any).socket = {
		onChatEvent: (_chatId: string, next: typeof handler) => {
			handler = next;
		},
		offChatEvent: () => {},
	};

	(manager as any).attachPostResumeHandler('chat-usage');
	assert.ok(handler);

	handler('usage', {
		input_tokens: 12000,
		output_tokens: 5600,
		total_tokens: 17600,
	});
	assert.deepEqual(manager.getState('chat-usage').lastUsage, {
		input_tokens: 12000,
		output_tokens: 5600,
		total_tokens: 17600,
		cache_read_tokens: 0,
		cache_write_tokens: 0,
	});

	handler('context_usage', {
		context_tokens_estimate: 2048,
		context_window: 32000,
		context_fraction: 0.064,
		compact_threshold: 0.85,
		will_compact: false,
	});
	assert.deepEqual(manager.getState('chat-usage').lastUsage, {
		input_tokens: 12000,
		output_tokens: 5600,
		total_tokens: 17600,
		cache_read_tokens: 0,
		cache_write_tokens: 0,
		context_tokens: 2048,
		context_window: 32000,
		context_fraction: 0.064,
		compact_threshold: 0.85,
		will_compact: false,
	});

	handler('usage', {
		input_tokens: 13000,
		output_tokens: 1000,
		total_tokens: 14000,
	});
	assert.deepEqual(manager.getState('chat-usage').lastUsage, {
		input_tokens: 13000,
		output_tokens: 1000,
		total_tokens: 14000,
		cache_read_tokens: 0,
		cache_write_tokens: 0,
		context_tokens: 2048,
		context_window: 32000,
		context_fraction: 0.064,
		compact_threshold: 0.85,
		will_compact: false,
	});
});

test('ChatStreamManager adds provider usage to chat cumulative totals separately from context', () => {
	const manager = new ChatStreamManager();
	const record: ChatRecord = {
		chat_id: 'chat-cumulative',
		title: 'Chat',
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
		cumulative_usage: {
			input_tokens: 100,
			output_tokens: 20,
			total_tokens: 120,
			cache_read_tokens: 60,
			cache_write_tokens: 10,
		},
		context_tokens_estimate: 48,
	};
	let handler = null as ((eventName: string, data: Record<string, unknown>) => void) | null;
	(manager as any).socket = {
		onChatEvent: (_chatId: string, next: typeof handler) => {
			handler = next;
		},
		offChatEvent: () => {},
	};

	manager.hydrateFromRecord('chat-cumulative', record);
	(manager as any).attachPostResumeHandler('chat-cumulative');
	assert.ok(handler);

	handler('usage', {
		input_tokens: 12,
		output_tokens: 5,
		total_tokens: 17,
		cache_read_tokens: 6,
		cache_write_tokens: 2,
	});

	const state = manager.getState('chat-cumulative');
	assert.deepEqual(state.chat?.cumulative_usage, {
		input_tokens: 112,
		output_tokens: 25,
		total_tokens: 137,
		cache_read_tokens: 66,
		cache_write_tokens: 12,
	});
	assert.deepEqual(state.lastUsage, {
		input_tokens: 12,
		output_tokens: 5,
		total_tokens: 17,
		cache_read_tokens: 6,
		cache_write_tokens: 2,
		context_tokens: 48,
	});

	// Context updates must neither clear nor charge the cached subset again.
	handler('context_usage', { context_tokens_estimate: 50 });
	assert.equal(manager.getState('chat-cumulative').lastUsage?.cache_read_tokens, 6);
	assert.equal(manager.getState('chat-cumulative').chat?.cumulative_usage?.cache_read_tokens, 66);
	// A completed chat hydrates from the authoritative cumulative summary.
	const reloaded = new ChatStreamManager();
	reloaded.hydrateFromRecord('chat-cumulative', { ...record, cumulative_usage: state.chat!.cumulative_usage });
	assert.deepEqual(reloaded.getState('chat-cumulative').chat?.cumulative_usage, state.chat?.cumulative_usage);
});

test('ChatStreamManager applies compaction context as active context, not provider usage', () => {
	const manager = new ChatStreamManager();
	let handler = null as ((eventName: string, data: Record<string, unknown>) => void) | null;
	(manager as any).socket = {
		onChatEvent: (_chatId: string, next: typeof handler) => {
			handler = next;
		},
		offChatEvent: () => {},
	};

	(manager as any).attachPostResumeHandler('chat-compaction-context');
	assert.ok(handler);

	handler('usage', {
		input_tokens: 127000,
		output_tokens: 100,
		total_tokens: 127100,
	});
	handler('compaction_finished', {
		context_tokens_estimate: 622,
		context_window: 32000,
		status: 'completed',
	});

	assert.deepEqual(manager.getState('chat-compaction-context').lastUsage, {
		input_tokens: 127000,
		output_tokens: 100,
		total_tokens: 127100,
		cache_read_tokens: 0,
		cache_write_tokens: 0,
		context_tokens: 622,
		context_window: 32000,
	});
});

test('ChatStreamManager ignores zero context from compaction events', () => {
	const manager = new ChatStreamManager();
	let handler = null as ((eventName: string, data: Record<string, unknown>) => void) | null;
	(manager as any).socket = {
		onChatEvent: (_chatId: string, next: typeof handler) => {
			handler = next;
		},
		offChatEvent: () => {},
	};

	(manager as any).attachPostResumeHandler('chat-zero-compaction-context');
	assert.ok(handler);

	handler('context_usage', {
		context_tokens_estimate: 1255,
		context_window: 32000,
	});
	handler('compaction_finished', {
		context_tokens_estimate: 0,
		context_window: 32000,
		status: 'completed',
	});

	assert.deepEqual(manager.getState('chat-zero-compaction-context').lastUsage, {
		input_tokens: 0,
		output_tokens: 0,
		total_tokens: 0,
		context_tokens: 1255,
		context_window: 32000,
	});
});

test('ChatStreamManager ignores zero live context usage over active context', () => {
	const manager = new ChatStreamManager();
	let handler = null as ((eventName: string, data: Record<string, unknown>) => void) | null;
	(manager as any).socket = {
		onChatEvent: (_chatId: string, next: typeof handler) => {
			handler = next;
		},
		offChatEvent: () => {},
	};

	(manager as any).attachPostResumeHandler('chat-zero-live-context');
	assert.ok(handler);

	handler('context_usage', {
		context_tokens_estimate: 1255,
		context_window: 32000,
		context_fraction: 0.039,
	});
	handler('context_usage', {
		context_tokens_estimate: 0,
		context_window: 32000,
		context_fraction: 0,
		source: 'pydantic_summarization',
	});

	assert.deepEqual(manager.getState('chat-zero-live-context').lastUsage, {
		input_tokens: 0,
		output_tokens: 0,
		total_tokens: 0,
		context_tokens: 1255,
		context_window: 32000,
		context_fraction: 0.039,
	});
});

test('ChatStreamManager terminal snapshots clear resumable stream state', () => {
	const manager = new ChatStreamManager();

	(manager as any).applySnapshot('chat-error', {
		type: 'stream_snapshot',
		chat_id: 'chat-error',
		stream_id: 'stream-error',
		seq: 9,
		status: 'error',
		assistant_content: 'partial output',
		assistant_parts: [{ type: 'text', content: 'partial output' }],
		error: 'runtime restarted',
	});

	const errorState = manager.getState('chat-error');
	assert.equal(errorState.status, 'error');
	assert.equal(errorState.activeStreamId, null);
	assert.equal(errorState.streamingMessageId, null);
	assert.equal(errorState.error, 'runtime restarted');
	assert.equal(errorState.messages[0]?.content, 'partial output');

	(manager as any).applySnapshot('chat-done', {
		type: 'stream_snapshot',
		chat_id: 'chat-done',
		stream_id: 'stream-done',
		seq: 11,
		status: 'done',
		assistant_content: 'final output',
		assistant_parts: [{ type: 'text', content: 'final output' }],
		last_usage: {
			input_tokens: 3000,
			output_tokens: 20,
			total_tokens: 3020,
		},
	});

	const doneState = manager.getState('chat-done');
	assert.equal(doneState.status, 'done');
	assert.equal(doneState.activeStreamId, null);
	assert.equal(doneState.streamingMessageId, null);
	assert.deepEqual(doneState.lastUsage, {
		input_tokens: 3000,
		output_tokens: 20,
		total_tokens: 3020,
		cache_read_tokens: 0,
		cache_write_tokens: 0,
	});
});

test('ChatStreamManager resume preserves terminal error snapshots', async () => {
	const manager = new ChatStreamManager();
	(manager as any).patchState('chat-resume', {
		status: 'streaming',
		activeStreamId: 'stream-error',
		subAgentTasks: {},
	} satisfies Partial<ChatStreamState>);
	(manager as any).socket = {
		connected: true,
		onChatEvent: () => {},
		offChatEvent: () => {},
		resumeStream: async () => ({
			status: 'completed',
			snapshot: {
				type: 'stream_snapshot',
				chat_id: 'chat-resume',
				stream_id: 'stream-error',
				seq: 5,
				status: 'error',
				assistant_content: 'partial before crash',
				assistant_parts: [{ type: 'text', content: 'partial before crash' }],
				error: 'agent crashed',
			},
		}),
	};

	await manager.resumeStream('chat-resume');
	const state = manager.getState('chat-resume');

	assert.equal(state.status, 'error');
	assert.equal(state.error, 'agent crashed');
	assert.equal(state.activeStreamId, null);
	assert.equal(state.streamingMessageId, null);
	assert.equal(state.messages[0]?.content, 'partial before crash');
});

test('terminal precommit join errors survive either history hydration order and reopen', async (t) => {
	for (const order of ['record-first', 'join-first'] as const) {
		await t.test(order, async () => {
			const chatId = `worker-startup-${order}`;
			const manager = new ChatStreamManager();
			attachFakeSocket(manager);
			const snapshot: StreamSnapshotPayload = {
				type: 'stream_snapshot', chat_id: chatId, stream_id: 'failed-worker-start',
				submission_id: 'sub_worker_failed_startup', seq: 1, status: 'error',
				prompt_committed: false, user_message_id: null,
				assistant_content: '', assistant_parts: [],
				error: 'Worker could not load its model configuration', error_code: 'worker_startup_failed',
			};
			const queued = [{
				queue_id: 'follow-up', chat_id: chatId, prompt: 'Keep the queued follow-up', mode: 'append',
				extra_tool_server_ids: [], image_urls: [], created_at: '2026-10-06T00:00:00Z', position: 0,
			}];
			const record: ChatRecord = {
				...chatSummary(chatId, {}),
				messages: [{
					chat_id: chatId, message_id: 'prior-user', role: 'user',
					content: 'Previous assignment', metadata: {}, variant_count: 1,
				}, {
					chat_id: chatId, message_id: 'prior-assistant', role: 'assistant',
					content: 'Previously committed worker result', metadata: {}, variant_count: 1,
				}],
			};
			let resumes = 0;
			let prompts = 0;
			Object.assign(manager['socket']!, {
				joinChat: async () => ({ status: 'joined', active_stream_id: null, queued_prompts: queued, snapshot }),
				leaveChat: () => {}, syncBackgroundTasks: () => {},
				resumeStream: async () => { resumes += 1; throw new Error('Terminal work must not resume'); },
				resumePromptQueue: async () => { resumes += 1; return false; },
				sendPrompt: async () => { prompts += 1; return { accepted: false }; },
			} satisfies Partial<ChatSocket>);
			if (order === 'record-first') manager.hydrateFromRecord(chatId, record);
			await manager.openChat(chatId);
			if (order === 'join-first') manager.hydrateFromRecord(chatId, record);
			const assertRecovered = () => {
				const state = manager.getState(chatId);
				assert.equal(state.status, 'error');
				assert.equal(state.error, snapshot.error);
				assert.equal(state.activeStreamId, null);
				assert.equal(state.streamingMessageId, null);
				assert.equal(state.messages.find(message => message.messageId === 'prior-assistant')?.content,
					'Previously committed worker result');
				assert.deepEqual(state.messages.map(message => message.messageId), ['prior-user', 'prior-assistant'],
					'An uncommitted admission must not create a failed assistant turn after the previous prompt');
				assert.deepEqual(state.errorInfo, { code: 'worker_startup_failed', detail: null });
			};
			assertRecovered();
			manager.closeChat(chatId);
			await manager.openChat(chatId);
			manager.hydrateFromRecord(chatId, record);
			assertRecovered();
			assert.equal(resumes, 0);
			assert.equal(prompts, 0);
		});
	}
});

test('ensureConnectedAndJoined exposes a terminal precommit error without an active stream', async () => {
	const manager = new ChatStreamManager();
	attachFakeSocket(manager);
	const snapshot: StreamSnapshotPayload = {
		type: 'stream_snapshot', chat_id: 'worker-error', stream_id: 'startup-error', seq: 2,
		status: 'error', prompt_committed: false, assistant_content: '', assistant_parts: [],
		error: 'Worker startup failed',
	};
	manager['socket']!.joinChat = async () => ({ status: 'joined', active_stream_id: null, snapshot });
	const ack = await manager.ensureConnectedAndJoined('worker-error');
	assert.equal(ack?.snapshot, snapshot);
	assert.equal(manager.getState('worker-error').error, 'Worker startup failed');
	assert.equal(manager.getState('worker-error').status, 'error');
	assert.equal(manager.getState('worker-error').activeStreamId, null);
});

test('a cleared precommit error stays cleared when a rejoin replays its snapshot', async () => {
	const manager = new ChatStreamManager();
	attachFakeSocket(manager);
	const chatId = 'worker-cleared-error';
	const failure: StreamSnapshotPayload = {
		type: 'stream_snapshot', chat_id: chatId, stream_id: 'startup-error', seq: 2,
		submission_id: 'sub_failed', status: 'error', prompt_committed: false,
		assistant_content: '', assistant_parts: [], error: 'Worker startup failed',
	};
	let snapshot = failure;
	const queueItem = (queueId: string, position: number) => ({
		queue_id: queueId, chat_id: chatId, prompt: queueId, mode: 'append',
		extra_tool_server_ids: [], image_urls: [], created_at: '2026-10-16T00:00:00Z', position,
	});
	Object.assign(manager['socket']!, {
		joinChat: async () => ({
			status: 'joined', active_stream_id: null, snapshot,
			queued_prompts: [queueItem('waiting', 0)], queue_held: false,
		}),
		leaveChat: () => {}, syncBackgroundTasks: () => {},
		sendPrompt: async () => ({ accepted: true, disposition: 'queued', queue_item: queueItem('Follow up', 1) }),
	} satisfies Partial<ChatSocket>);
	await manager.ensureConnectedAndJoined(chatId);
	assert.equal(manager.getState(chatId).error, 'Worker startup failed');

	// Queueing a message clears the banner without starting a turn.
	assert.deepEqual(await manager.submitPrompt(chatId, 'Follow up', COMPOSER_PREFS), { accepted: true, disposition: 'queued' });
	assert.equal(manager.getState(chatId).error, null);
	for (const rejoin of ['reconnect', 'reopen']) {
		if (rejoin === 'reopen') manager.closeChat(chatId);
		manager['joinedChats'].delete(chatId);
		await manager.ensureConnectedAndJoined(chatId);
		manager.hydrateFromRecord(chatId, { ...chatSummary(chatId, {}), messages: [] });
		assert.equal(manager.getState(chatId).error, null, `${rejoin} must not restore a cleared error`);
	}

	snapshot = { ...failure, stream_id: 'next-startup-error', submission_id: 'sub_next', error: 'Next start failed' };
	manager['joinedChats'].delete(chatId);
	await manager.ensureConnectedAndJoined(chatId);
	assert.equal(manager.getState(chatId).error, 'Next start failed', 'A newer failure is still shown');
});

test('a terminal precommit join snapshot cannot replace a newer local prompt admission', async () => {
	const manager = new ChatStreamManager({ promptCommitTimeoutMs: 50 });
	const handlers = attachFakeSocket(manager);
	const socket = manager['socket']!;
	const send = socket.sendPrompt;
	socket.joinChat = async () => ({ status: 'joined', snapshot: {
		type: 'stream_snapshot', chat_id: 'fresh-worker', stream_id: 'old-startup-error', seq: 1,
		status: 'error', prompt_committed: false, assistant_content: '', assistant_parts: [],
		error: 'Old startup failure',
	} });
	socket.sendPrompt = async (...args: Parameters<typeof send>) => {
		assert.equal(manager.getState('fresh-worker').status, 'submitted');
		assert.equal(manager.getState('fresh-worker').error, null);
		assert.ok(manager.getState('fresh-worker').streamingMessageId);
		assert.equal(manager.getState('fresh-worker').messages.some(message => message.content === 'Old startup failure'), false);
		return send(...args);
	};
	await manager.send('fresh-worker', 'Explicit new user prompt', COMPOSER_PREFS);
	handlers.get('fresh-worker')?.('done', { chat_id: 'fresh-worker', stream_id: 'stream-1' });
	manager.hydrateFromRecord('fresh-worker', { ...chatSummary('fresh-worker', {}), messages: [] });
	assert.equal(manager.getState('fresh-worker').error, null);
});

test('terminal precommit join snapshots do not replace a newer live stream during join', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	const chatId = 'worker-delayed-join';
	let resolveJoin!: (ack: JoinChatAck) => void;
	Object.assign(manager['socket']!, {
		joinChat: () => new Promise<JoinChatAck>(resolve => { resolveJoin = resolve; }),
		syncBackgroundTasks: () => {},
	} satisfies Partial<ChatSocket>);
	manager['attachPostResumeHandler'](chatId);
	const opening = manager.openChat(chatId);
	handlers.get(chatId)?.('text_delta', {
		chat_id: chatId, stream_id: 'new-live-stream', seq: 2, text: 'Current worker progress',
	});
	resolveJoin({ status: 'joined', active_stream_id: null, snapshot: {
		type: 'stream_snapshot', chat_id: chatId, stream_id: 'old-failed-start', seq: 1,
		status: 'error', prompt_committed: false, assistant_content: '', assistant_parts: [],
		error: 'Older worker startup failure',
	} });
	await opening;
	const state = manager.getState(chatId);
	assert.equal(state.status, 'streaming');
	assert.equal(state.activeStreamId, 'new-live-stream');
	assert.equal(state.error, null);
	assert.equal(state.messages.at(-1)?.content, 'Current worker progress');
});

test('ChatStreamManager openChat clears active stream when resume fails', async () => {
	const streamErrors: Array<{ chatId: string; error: string }> = [];
	const manager = new ChatStreamManager({
		onStreamError: (chatId, error) => {
			streamErrors.push({ chatId, error });
		},
	});
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = {
		connected: true,
		joinChat: async () => ({ status: 'joined', active_stream_id: 'stream-stale' }),
		resumeStream: async () => {
			throw new Error('resumeStream timed out');
		},
		onChatEvent: () => {},
		offChatEvent: () => {},
		syncBackgroundTasks: () => {},
	};

	await manager.openChat('chat-resume-fail');
	const state = manager.getState('chat-resume-fail');

	assert.equal(state.status, 'error');
	assert.equal(state.error, 'resumeStream timed out');
	assert.equal(state.activeStreamId, null);
	assert.equal(state.streamingMessageId, null);
	assert.deepEqual(streamErrors, [
		{ chatId: 'chat-resume-fail', error: 'resumeStream timed out' },
	]);
});

test('ChatStreamManager reconnect clears active stream when resume fails', async () => {
	const streamErrors: Array<{ chatId: string; error: string }> = [];
	const manager = new ChatStreamManager({
		onStreamError: (chatId, error) => {
			streamErrors.push({ chatId, error });
		},
	});
	(manager as any).patchState('chat-reconnect-fail', {
		status: 'streaming',
		activeStreamId: 'stream-stale',
		streamingMessageId: 'assistant-live',
		subAgentTasks: {},
	} satisfies Partial<ChatStreamState>);
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = {
		connected: true,
		joinChat: async () => ({ status: 'joined', active_stream_id: 'stream-stale' }),
		resumeStream: async () => {
			throw new Error('resume ack missing');
		},
		onChatEvent: () => {},
		offChatEvent: () => {},
		syncBackgroundTasks: () => {},
	};

	await (manager as any).handleReconnect();
	const state = manager.getState('chat-reconnect-fail');

	assert.equal(state.status, 'error');
	assert.equal(state.error, 'resume ack missing');
	assert.equal(state.activeStreamId, null);
	assert.equal(state.streamingMessageId, null);
	assert.deepEqual(streamErrors, [
		{ chatId: 'chat-reconnect-fail', error: 'resume ack missing' },
	]);
});

test('ChatStreamManager reconnect recovers an idle chat\'s work finished while disconnected', async () => {
	const record = (messages: ChatRecord['messages'], running: boolean) => ({
		chat_id: 'idle-chat', title: 'Idle', status: 'active', is_pinned: false, metadata: {}, extra: {},
		composer_preferences: { mode: 'edit', llm_id: 'mock-llm', extra_tool_server_ids: [] },
		messages,
		background_tasks: [{ shell_id: 'bg_1', command: 'npm test', running, exit_code: running ? null : 0, output: '' }],
	}) as unknown as ChatRecord;
	const before = [{ message_id: 'u1', chat_id: 'idle-chat', role: 'user', content: 'Run the tests', metadata: {}, variant_count: 1 },
		{ message_id: 'a1', chat_id: 'idle-chat', role: 'assistant', content: 'Started; I will report back.', metadata: {}, variant_count: 1 }];
	const after = [...before,
		{ message_id: 'w1', chat_id: 'idle-chat', role: 'assistant', content: 'The tests passed.', metadata: {}, variant_count: 1 }];
	const loads: string[] = [];
	const syncs: string[] = [];
	const manager = new ChatStreamManager({
		loadChatRecord: async (chatId) => { loads.push(chatId); return record(after, false); },
	});
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = {
		connected: true,
		joinChat: async () => ({ status: 'joined' }),
		onChatEvent: () => {},
		offChatEvent: () => {},
		syncBackgroundTasks: (chatId: string) => syncs.push(chatId),
	};
	await manager.openChat('idle-chat');
	manager.hydrateFromRecord('idle-chat', record(before, true));
	assert.equal(manager.getState('idle-chat').backgroundTasks[0].running, true);

	// The socket dropped; meanwhile the shell exited and a wakeup turn replied.
	(manager as any).handleSocketDisconnect('transport close');
	await (manager as any).handleReconnect();

	const state = manager.getState('idle-chat');
	assert.deepEqual(loads, ['idle-chat']);
	assert.equal(state.messages.at(-1)?.content, 'The tests passed.');
	assert.equal(state.backgroundTasks[0].running, false);
	assert.deepEqual(syncs, ['idle-chat', 'idle-chat'], 'Task state is fetched again after the reconnect');
});

test('ChatStreamManager history refresh ignores stale terminal active state', () => {
	const manager = new ChatStreamManager();
	const staleAssistant = {
		id: 'assistant-stale',
		role: 'assistant' as const,
		content: 'stale partial',
		contentParts: [{ type: 'text' as const, content: 'stale partial' }],
	};
	(manager as any).patchState('chat-refresh', {
		status: 'done',
		messages: [staleAssistant],
		activeStreamId: 'stream-stale',
		streamingMessageId: 'assistant-stale',
		lastUsage: {
			input_tokens: 127000,
			output_tokens: 3000,
			total_tokens: 130000,
		},
		subAgentTasks: {},
	} satisfies Partial<ChatStreamState>);

	const record: ChatRecord = {
		chat_id: 'chat-refresh',
		title: 'Chat',
		status: 'active',
		is_pinned: false,
		metadata: {},
		extra: {},
		model: 'llm-1',
		composer_preferences: { mode: null, llm_id: 'llm-1', extra_tool_server_ids: [] },
		tool_count: 0,
		local_tools: [],
		warnings: [],
		context_tokens_estimate: 2048,
		messages: [
			{
				message_id: 'msg-user-1',
				chat_id: 'chat-refresh',
				role: 'user',
				content: 'hello',
				metadata: {},
				variant_count: 1,
			},
			{
				message_id: 'msg-assistant-1',
				chat_id: 'chat-refresh',
				role: 'assistant',
				content: 'answer',
				metadata: {},
				variant_count: 1,
			},
			{
				message_id: 'cmp-1',
				chat_id: 'chat-refresh',
				role: 'system',
				content: '[compacted] summary',
				metadata: { kind: 'compaction' },
				variant_count: 1,
			},
		],
	};

	manager.hydrateFromRecord('chat-refresh', record);
	const state = manager.getState('chat-refresh');

	assert.equal(state.status, 'idle');
	assert.equal(state.activeStreamId, null);
	assert.equal(state.streamingMessageId, null);
	assert.deepEqual(
		state.messages.map((message) => message.content),
		['hello', 'answer', '[compacted] summary'],
	);
	assert.deepEqual(state.lastUsage, {
		input_tokens: 0,
		output_tokens: 0,
		total_tokens: 0,
		context_tokens: 2048,
	});
});

test('ChatStreamManager surfaces a suspended approval from a loaded record', () => {
	const manager = new ChatStreamManager();
	const record: ChatRecord = { ...chatSummary('chat-appr', {}), messages: [] };

	// No sidecar → no pending deferred interaction.
	manager.hydrateFromRecord('chat-appr', record);
	assert.equal(manager.getState('chat-appr').pendingDeferred, null);

	// A reload carrying pending_deferred re-surfaces the approval card.
	manager.hydrateFromRecord('chat-appr', {
		...record,
		pending_deferred: {
			kind: 'approval',
			request_id: 'req-1',
			tool_calls: [{ tool_call_id: 'call-1', tool_name: 'write_file' }],
		},
	});
	const pending = manager.getState('chat-appr').pendingDeferred;
	assert.equal(pending?.kind, 'approval');
	assert.equal(pending?.request_id, 'req-1');
	assert.equal(pending?.tool_calls?.[0]?.tool_call_id, 'call-1');
});

test('respondToApproval attaches a live handler so resumed events reach the UI', () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	(manager as any).socket.respondToApproval = () => {};

	// Reopened after a restart: approval hydrated, no active stream/handler yet.
	manager.hydrateFromRecord('chat-r', {
		...chatSummary('chat-r', {}),
		messages: [],
		pending_deferred: {
			kind: 'approval',
			request_id: 'req-1',
			tool_calls: [{ tool_call_id: 'c1', tool_name: 'x' }],
		},
	});
	assert.equal(handlers.has('chat-r'), false);

	manager.respondToApproval('chat-r', 'req-1', { c1: { approved: true } });

	// A handler is now registered so the resumed turn's events are not dropped.
	assert.equal(handlers.has('chat-r'), true);
	assert.equal(manager.getState('chat-r').pendingDeferred, null);
	assert.equal(manager.getState('chat-r').status, 'streaming');
});

test('applySnapshot restores pendingDeferred (reconnect while runtime alive)', () => {
	const manager = new ChatStreamManager();
	const base = {
		type: 'stream_snapshot' as const,
		chat_id: 'chat-s',
		stream_id: 'st1',
		seq: 1,
		status: 'awaiting_client' as const,
		assistant_content: '',
		assistant_parts: [],
	};
	// A resume snapshot carrying a pending approval re-renders the card.
	(manager as any).applySnapshot('chat-s', {
		...base,
		pending_deferred: {
			kind: 'approval',
			request_id: 'req-1',
			tool_calls: [{ tool_call_id: 'c1', tool_name: 'write_file' }],
		},
	});
	const pending = manager.getState('chat-s').pendingDeferred;
	assert.equal(pending?.kind, 'approval');
	assert.equal(pending?.request_id, 'req-1');

	// A terminal snapshot clears it.
	(manager as any).applySnapshot('chat-s', { ...base, status: 'done', pending_deferred: null });
	assert.equal(manager.getState('chat-s').pendingDeferred, null);
});

test('live elicitation_request sets pendingDeferred AND still reaches the builder', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-el', 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-el');
	assert.ok(handler);

	handler('elicitation_request', {
		chat_id: 'chat-el',
		elicitation_id: 'e1',
		server_alias: 'srv',
		mode: 'form',
		message: 'Pick one',
		requested_schema: {},
	});

	const state = manager.getState('chat-el');
	// Unified pending state is set…
	assert.equal(state.pendingDeferred?.kind, 'elicitation');
	assert.equal(state.pendingDeferred?.request_id, 'e1');
	// …AND the event still flowed to the structured builder (the transcript's
	// inline elicitation part) — regression: interception must not swallow it.
	const assistant = state.messages.filter((m) => m.role === 'assistant').pop();
	const part = assistant?.contentParts.find((p) => (p as { type?: string }).type === 'elicitation');
	assert.ok(part, 'elicitation content part missing — event was swallowed before the builder');

	// respondToElicitation clears the pending state (symmetric with approvals).
	(manager as any).socket.respondToElicitation = () => {};
	manager.respondToElicitation('e1', 'accept', {});
	assert.equal(manager.getState('chat-el').pendingDeferred, null);
});

test('answered deferred ids are not resurrected by stale record/snapshot restores', () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	(manager as any).socket.respondToApproval = () => {};

	manager.hydrateFromRecord('chat-st', {
		...chatSummary('chat-st', {}),
		messages: [],
		pending_deferred: {
			kind: 'approval',
			request_id: 'req-9',
			tool_calls: [{ tool_call_id: 'c1', tool_name: 'execute' }],
		},
	});
	assert.equal(manager.getState('chat-st').pendingDeferred?.request_id, 'req-9');

	manager.respondToApproval('chat-st', 'req-9', { c1: { approved: true } });
	assert.equal(manager.getState('chat-st').pendingDeferred, null);

	// A stale record fetched before the response must NOT resurrect the card.
	manager.hydrateFromRecord('chat-st', {
		...chatSummary('chat-st', {}),
		messages: [],
		pending_deferred: {
			kind: 'approval',
			request_id: 'req-9',
			tool_calls: [{ tool_call_id: 'c1', tool_name: 'execute' }],
		},
	});
	assert.equal(manager.getState('chat-st').pendingDeferred, null);
	void handlers;
});

/** The manager's private resume and snapshot state the tests below drive. */
type ResumeInternals = {
	socket: Record<string, unknown>;
	joinedChats: Set<string>;
	ambientHandlers: Map<string, ChatEventHandler>;
	resumeHolds: Map<string, unknown[]>;
	applySnapshot(chatId: string, snapshot: Record<string, unknown>): void;
	attachPostResumeHandler(chatId: string): void;
	releaseResumeHold(chatId: string): void;
	ensureConnectedAndJoined(chatId: string): Promise<unknown>;
};
const resumeInternals = (manager: ChatStreamManager) => manager as unknown as ResumeInternals;

function recordWithPending(chatId: string, pending: ChatRecord['pending_deferred']): ChatRecord {
	return { ...chatSummary(chatId, {}), messages: [], pending_deferred: pending };
}

test('an approval answered elsewhere is not restored by a record read before the turn ended', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-ae', 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-ae');
	assert.ok(handler);
	const approval = {
		kind: 'approval' as const,
		request_id: 'req-a',
		tool_calls: [{ tool_call_id: 'c1', tool_name: 'execute' }],
	};

	// The record read captures A while the turn is parked on it.
	handler('approval_request', { chat_id: 'chat-ae', request_id: 'req-a', tool_calls: approval.tool_calls });
	assert.equal(manager.getState('chat-ae').pendingDeferred?.request_id, 'req-a');
	const staleRecord = recordWithPending('chat-ae', approval);

	// Another client answers A; the resumed turn finishes before the read lands.
	handler('text_delta', { delta: 'done now' });
	handler('done', {});
	assert.equal(manager.getState('chat-ae').status, 'done');

	manager.hydrateFromRecord('chat-ae', staleRecord);
	const state = manager.getState('chat-ae');
	assert.equal(state.pendingDeferred, null, 'stale record resurrected an answered approval');
	assert.equal(state.status, 'idle');

	// A later, genuinely new approval in a record still surfaces.
	manager.hydrateFromRecord('chat-ae', recordWithPending('chat-ae', { ...approval, request_id: 'req-b' }));
	assert.equal(manager.getState('chat-ae').pendingDeferred?.request_id, 'req-b');
});

test('an elicitation answered elsewhere is not restored by a record read before the turn ended', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-ee', 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-ee');
	assert.ok(handler);
	const payload = {
		chat_id: 'chat-ee',
		elicitation_id: 'el-a',
		server_alias: 'srv',
		mode: 'form',
		message: 'Pick one',
		requested_schema: {},
	};

	handler('elicitation_request', payload);
	assert.equal(manager.getState('chat-ee').pendingDeferred?.request_id, 'el-a');
	const staleRecord = recordWithPending('chat-ee', { kind: 'elicitation', request_id: 'el-a', payload });

	// Answered by another client; the turn then completes.
	handler('done', {});
	assert.equal(manager.getState('chat-ee').pendingDeferred, null);

	manager.hydrateFromRecord('chat-ee', staleRecord);
	assert.equal(manager.getState('chat-ee').pendingDeferred, null, 'stale record resurrected an answered elicitation');
});

test('a snapshot alone never retires an interaction', () => {
	const manager = new ChatStreamManager();
	const approval = {
		kind: 'elicitation' as const,
		request_id: 'req-s',
		payload: { elicitation_id: 'req-s', message: 'Pick one' },
	};
	const base = {
		type: 'stream_snapshot' as const,
		chat_id: 'chat-sr',
		stream_id: 'st1',
		seq: 1,
		status: 'awaiting_client' as const,
		assistant_content: '',
		assistant_parts: [],
	};
	resumeInternals(manager).applySnapshot('chat-sr', { ...base, pending_deferred: approval });
	const staleRecord = recordWithPending('chat-sr', approval);

	// A live snapshot naming nothing is no proof: interactions run
	// concurrently and a snapshot carries one at most.
	resumeInternals(manager).applySnapshot('chat-sr', { ...base, seq: 5, status: 'streaming', pending_deferred: null });
	manager.hydrateFromRecord('chat-sr', staleRecord);
	assert.equal(manager.getState('chat-sr').pendingDeferred?.request_id, 'req-s');

	// Nor is a terminal one (the runtime can keep the interaction resumable).
	resumeInternals(manager).applySnapshot('chat-sr', { ...base, seq: 8, status: 'done', pending_deferred: null });
	manager.hydrateFromRecord('chat-sr', staleRecord);
	assert.equal(manager.getState('chat-sr').pendingDeferred?.request_id, 'req-s');
});

test('a reopened chat retires what its new stream delivered despite a missed terminal', () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	const approval = (id: string) => ({
		kind: 'elicitation' as const,
		request_id: id,
		payload: { elicitation_id: id, message: 'Pick one' },
	});
	const base = {
		type: 'stream_snapshot' as const,
		chat_id: 'chat-ro',
		status: 'awaiting_client' as const,
		assistant_content: '',
		assistant_parts: [],
	};
	// Stream 1 delivers A, then ends while the chat is closed (no terminal seen).
	resumeInternals(manager).applySnapshot('chat-ro', { ...base, stream_id: 'st1', seq: 2, pending_deferred: approval('req-1') });
	// Reopened onto stream 2, which delivers B and then ends.
	resumeInternals(manager).applySnapshot('chat-ro', { ...base, stream_id: 'st2', seq: 3, pending_deferred: approval('req-2') });
	resumeInternals(manager).attachPostResumeHandler('chat-ro');
	handlers.get('chat-ro')!('done', { chat_id: 'chat-ro', stream_id: 'st2', seq: 7 });

	manager.hydrateFromRecord('chat-ro', recordWithPending('chat-ro', approval('req-2')));
	assert.equal(manager.getState('chat-ro').pendingDeferred, null);
	// Stream 1 gave no evidence about A: a record still carrying it surfaces.
	manager.hydrateFromRecord('chat-ro', recordWithPending('chat-ro', approval('req-1')));
	assert.equal(manager.getState('chat-ro').pendingDeferred?.request_id, 'req-1');
});

test('concurrent parent elicitations stay pending until their stream ends', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	resumeInternals(manager).socket.respondToElicitation = () => {};
	await manager.send('chat-ce', 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-ce');
	assert.ok(handler);
	const request = (id: string) => ({
		chat_id: 'chat-ce',
		elicitation_id: id,
		server_alias: 'srv',
		mode: 'form',
		message: 'Pick one',
		requested_schema: {},
	});
	const recordA = recordWithPending('chat-ce', { kind: 'elicitation', request_id: 'el-a', payload: request('el-a') });

	// Two tools ask at once; answering B leaves A pending.
	handler('elicitation_request', request('el-a'));
	handler('elicitation_request', request('el-b'));
	manager.respondToElicitation('el-b', 'accept', {});
	manager.hydrateFromRecord('chat-ce', recordA);
	assert.equal(manager.getState('chat-ce').pendingDeferred?.request_id, 'el-a');

	// Another client answers A and the turn ends: a stale record stays cleared.
	handler('done', {});
	manager.hydrateFromRecord('chat-ce', recordA);
	assert.equal(manager.getState('chat-ce').pendingDeferred, null);
});

test('a turn terminal does not retire an interaction it never delivered', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-x', 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-x');
	assert.ok(handler);
	const next = recordWithPending('chat-x', {
		kind: 'approval',
		request_id: 'req-next',
		tool_calls: [{ tool_call_id: 'c1', tool_name: 'execute' }],
	});

	// A record read already shows the next turn's approval when this turn's
	// delayed `done` lands; the terminal must not tombstone it.
	manager.hydrateFromRecord('chat-x', next);
	handler('done', {});
	manager.hydrateFromRecord('chat-x', next);
	assert.equal(manager.getState('chat-x').pendingDeferred?.request_id, 'req-next');
});

test('an older snapshot does not retire an interaction a newer one delivered', () => {
	const manager = new ChatStreamManager();
	const approval = {
		kind: 'approval' as const,
		request_id: 'req-o',
		tool_calls: [{ tool_call_id: 'c1', tool_name: 'execute' }],
	};
	const base = {
		type: 'stream_snapshot' as const,
		chat_id: 'chat-o',
		stream_id: 'st1',
		status: 'awaiting_client' as const,
		assistant_content: '',
		assistant_parts: [],
	};
	// A record-only interaction has no owning stream: a snapshot never retires it.
	manager.hydrateFromRecord('chat-o', recordWithPending('chat-o', approval));
	resumeInternals(manager).applySnapshot('chat-o', { ...base, seq: 2, status: 'streaming', pending_deferred: null });
	resumeInternals(manager).applySnapshot('chat-o', { ...base, seq: 9, pending_deferred: approval });
	assert.equal(manager.getState('chat-o').pendingDeferred?.request_id, 'req-o');

	// An out-of-order snapshot from before seq 9 cannot retire it either.
	resumeInternals(manager).applySnapshot('chat-o', { ...base, seq: 4, status: 'streaming', pending_deferred: null });
	manager.hydrateFromRecord('chat-o', recordWithPending('chat-o', approval));
	assert.equal(manager.getState('chat-o').pendingDeferred?.request_id, 'req-o');
});

test('a snapshot carrying a child approval does not retire the parent approval', () => {
	const manager = new ChatStreamManager();
	resumeInternals(manager).socket = { respondToElicitation: () => {} };
	const parent = {
		kind: 'approval' as const,
		request_id: 'req-p',
		tool_calls: [{ tool_call_id: 'c1', tool_name: 'execute' }],
	};
	const childPayload = {
		chat_id: 'chat-pc', elicitation_id: 'child-e', runtime_source: 'subagent', server_alias: 'subagents',
		requested_schema: {
			properties: { approved: { type: 'boolean' } },
			'x-cairnly-subagent-approval': { tool_call_id: 'child-exec', tool_name: 'execute', args: { command: 'npm test' } },
		},
	};
	const base = {
		type: 'stream_snapshot' as const,
		chat_id: 'chat-pc',
		stream_id: 'st1',
		status: 'awaiting_client' as const,
		assistant_content: '',
		assistant_parts: [],
	};
	resumeInternals(manager).applySnapshot('chat-pc', { ...base, seq: 2, pending_deferred: parent });
	resumeInternals(manager).applySnapshot('chat-pc', {
		...base,
		seq: 5,
		pending_deferred: { kind: 'elicitation', request_id: 'child-e', payload: childPayload },
	});
	manager.respondToElicitation('child-e', 'accept', { approved: true });

	manager.hydrateFromRecord('chat-pc', recordWithPending('chat-pc', parent));
	assert.equal(manager.getState('chat-pc').pendingDeferred?.request_id, 'req-p');
});

test('hydrating a never-hydrated chat keeps a still-pending record interaction', () => {
	const manager = new ChatStreamManager();
	manager.hydrateFromRecord('chat-new', recordWithPending('chat-new', {
		kind: 'approval',
		request_id: 'req-n',
		tool_calls: [{ tool_call_id: 'c1', tool_name: 'execute' }],
	}));
	// A second, older read with no interaction does not retire it…
	manager.hydrateFromRecord('chat-new', recordWithPending('chat-new', null));
	// …so the newer read restores it again.
	manager.hydrateFromRecord('chat-new', recordWithPending('chat-new', {
		kind: 'approval',
		request_id: 'req-n',
		tool_calls: [{ tool_call_id: 'c1', tool_name: 'execute' }],
	}));
	assert.equal(manager.getState('chat-new').pendingDeferred?.request_id, 'req-n');
});

test('a parent terminal does not retire a detached child approval', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-child', 'Delegate', COMPOSER_PREFS);
	const dispatch = handlers.get('chat-child');
	assert.ok(dispatch);
	const childRequest = {
		chat_id: 'chat-child', elicitation_id: 'child-a', runtime_source: 'subagent', server_alias: 'subagents',
		requested_schema: {
			properties: { approved: { type: 'boolean' } },
			'x-cairnly-subagent-approval': { tool_call_id: 'child-exec', tool_name: 'execute', args: { command: 'npm test' } },
		},
	};
	dispatch('background_tasks', { chat_id: 'chat-child', tasks: [], task_elicitations: [childRequest] });
	assert.equal(manager.getState('chat-child').pendingDeferred?.request_id, 'child-a');

	dispatch('done', { chat_id: 'chat-child', stream_id: 'stream-1' });
	// The child's task state is re-sent later; it must still surface.
	dispatch('background_tasks', { chat_id: 'chat-child', tasks: [], task_elicitations: [childRequest] });
	assert.equal(manager.getState('chat-child').pendingDeferred?.request_id, 'child-a');
});

test('an elicitation held during a resume is retired by the done that follows', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-ha', 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-ha');
	assert.ok(handler);
	const staleRecord = recordWithPending('chat-ha', { kind: 'elicitation', request_id: 'req-h', payload: { elicitation_id: 'req-h', message: 'Pick one' } });

	// Reconnecting: the live elicitation is parked and dropped; the turn then completes.
	resumeInternals(manager).resumeHolds.set('chat-ha', []);
	handler('elicitation_request', { chat_id: 'chat-ha', stream_id: 'stream-1', seq: 3, elicitation_id: 'req-h', message: 'Pick one' });
	resumeInternals(manager).resumeHolds.delete('chat-ha');
	handler('done', { chat_id: 'chat-ha', stream_id: 'stream-1', seq: 9 });

	manager.hydrateFromRecord('chat-ha', staleRecord);
	assert.equal(manager.getState('chat-ha').pendingDeferred, null);
});

test('an elicitation dropped as covered by a resume snapshot is retired by the live done', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-he', 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-he');
	assert.ok(handler);
	const payload = {
		chat_id: 'chat-he', stream_id: 'stream-1', seq: 3, elicitation_id: 'el-h',
		server_alias: 'srv', mode: 'form', message: 'Pick one', requested_schema: {},
	};
	const staleRecord = recordWithPending('chat-he', { kind: 'elicitation', request_id: 'el-h', payload });

	resumeInternals(manager).resumeHolds.set('chat-he', []);
	handler('elicitation_request', payload);
	// A live snapshot past seq 3 (answered elsewhere) covers the held event.
	resumeInternals(manager).applySnapshot('chat-he', {
		type: 'stream_snapshot', chat_id: 'chat-he', stream_id: 'stream-1', seq: 5, status: 'streaming',
		assistant_content: '', assistant_parts: [], pending_deferred: null,
	});
	resumeInternals(manager).releaseResumeHold('chat-he');
	handler('done', { chat_id: 'chat-he', stream_id: 'stream-1', seq: 6 });
	assert.equal(manager.getState('chat-he').status, 'done');

	manager.hydrateFromRecord('chat-he', staleRecord);
	assert.equal(manager.getState('chat-he').pendingDeferred, null);
});

test('a terminal snapshot that still names its approval keeps it pending (restart at approval)', () => {
	const manager = new ChatStreamManager();
	const approval = {
		kind: 'approval' as const,
		request_id: 'req-durable',
		tool_calls: [{ tool_call_id: 'c1', tool_name: 'execute' }],
	};
	const base = {
		type: 'stream_snapshot' as const,
		chat_id: 'chat-rs',
		stream_id: 'st1',
		assistant_content: '',
		assistant_parts: [],
	};
	resumeInternals(manager).applySnapshot('chat-rs', { ...base, seq: 2, status: 'awaiting_client', pending_deferred: approval });
	// Shutdown cancels the turn but keeps its checkpoint: the stream is
	// terminal while the approval is still suspended.
	resumeInternals(manager).applySnapshot('chat-rs', { ...base, seq: 4, status: 'done', pending_deferred: approval });

	manager.hydrateFromRecord('chat-rs', recordWithPending('chat-rs', approval));
	assert.equal(manager.getState('chat-rs').pendingDeferred?.request_id, 'req-durable');
	// The restarted runtime's stream re-surfaces the same request id.
	resumeInternals(manager).applySnapshot('chat-rs', { ...base, stream_id: 'st2', seq: 1, status: 'awaiting_client', pending_deferred: approval });
	assert.equal(manager.getState('chat-rs').pendingDeferred?.request_id, 'req-durable');
});

test('a late event from an older stream does not take over a reused request id', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-rid', 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-rid');
	assert.ok(handler);
	const toolCalls = [{ tool_call_id: 'c1', tool_name: 'execute' }];
	const staleRecord = recordWithPending('chat-rid', { kind: 'approval', request_id: 'req-r', tool_calls: toolCalls });

	handler('approval_request', { chat_id: 'chat-rid', stream_id: 'stream-1', request_id: 'req-r', tool_calls: toolCalls });
	// The previous turn's stream re-delivers the same id late; the handler rejects it.
	handler('approval_request', { chat_id: 'chat-rid', stream_id: 'stream-old', request_id: 'req-r', tool_calls: toolCalls });
	handler('done', { chat_id: 'chat-rid', stream_id: 'stream-1' });

	manager.hydrateFromRecord('chat-rid', staleRecord);
	assert.equal(manager.getState('chat-rid').pendingDeferred, null);
});

test('a terminal snapshot naming a child approval keeps the parent approval pending', () => {
	const manager = new ChatStreamManager();
	const parent = {
		kind: 'approval' as const,
		request_id: 'req-pp',
		tool_calls: [{ tool_call_id: 'c1', tool_name: 'execute' }],
	};
	const childPayload = {
		chat_id: 'chat-tc', elicitation_id: 'child-t', runtime_source: 'subagent', server_alias: 'subagents',
		requested_schema: {
			properties: { approved: { type: 'boolean' } },
			'x-cairnly-subagent-approval': { tool_call_id: 'child-exec', tool_name: 'execute', args: { command: 'npm test' } },
		},
	};
	const base = {
		type: 'stream_snapshot' as const,
		chat_id: 'chat-tc',
		stream_id: 'st1',
		assistant_content: '',
		assistant_parts: [],
	};
	resumeInternals(manager).applySnapshot('chat-tc', { ...base, seq: 2, status: 'awaiting_client', pending_deferred: parent });
	// Shutdown ends the stream while a child approval holds the snapshot's slot.
	resumeInternals(manager).applySnapshot('chat-tc', {
		...base,
		seq: 6,
		status: 'done',
		pending_deferred: { kind: 'elicitation', request_id: 'child-t', payload: childPayload },
	});

	manager.hydrateFromRecord('chat-tc', recordWithPending('chat-tc', parent));
	assert.equal(manager.getState('chat-tc').pendingDeferred?.request_id, 'req-pp');
});

test('an interaction a queued stream delivers during a resume hold is retired by its terminal', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-qs', 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-qs');
	assert.ok(handler);
	const staleRecord = recordWithPending('chat-qs', { kind: 'elicitation', request_id: 'req-q', payload: { elicitation_id: 'req-q', message: 'Pick one' } });

	// Reconnecting from stream 1; the queued stream 2 asks before the join
	// snapshot moves the active stream.
	resumeInternals(manager).resumeHolds.set('chat-qs', []);
	handler('elicitation_request', { chat_id: 'chat-qs', stream_id: 'stream-2', seq: 2, elicitation_id: 'req-q', message: 'Pick one' });
	resumeInternals(manager).resumeHolds.delete('chat-qs');
	resumeInternals(manager).applySnapshot('chat-qs', {
		type: 'stream_snapshot', chat_id: 'chat-qs', stream_id: 'stream-2', seq: 7, status: 'streaming',
		assistant_content: '', assistant_parts: [], pending_deferred: null,
	});
	resumeInternals(manager).attachPostResumeHandler('chat-qs');
	handlers.get('chat-qs')!('done', { chat_id: 'chat-qs', stream_id: 'stream-2', seq: 8 });

	manager.hydrateFromRecord('chat-qs', staleRecord);
	assert.equal(manager.getState('chat-qs').pendingDeferred, null);
});

test('a late older-stream terminal on an unbound resume handler does not retire the active approval', () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	const toolCalls = [{ tool_call_id: 'c1', tool_name: 'execute' }];
	const record = recordWithPending('chat-ub', { kind: 'approval', request_id: 'req-u', tool_calls: toolCalls });
	resumeInternals(manager).attachPostResumeHandler('chat-ub');
	const handler = handlers.get('chat-ub');
	assert.ok(handler);

	handler('approval_request', { chat_id: 'chat-ub', stream_id: 'st2', request_id: 'req-u', tool_calls: toolCalls });
	assert.equal(manager.getState('chat-ub').activeStreamId, 'st2');
	// The older stream re-delivers the id and then ends, late.
	handler('approval_request', { chat_id: 'chat-ub', stream_id: 'st1', request_id: 'req-u', tool_calls: toolCalls });
	handler('done', { chat_id: 'chat-ub', stream_id: 'st1' });

	manager.hydrateFromRecord('chat-ub', record);
	assert.equal(manager.getState('chat-ub').pendingDeferred?.request_id, 'req-u');
});

test('a reused request id delivered by a new stream during a resume hold is retired by that stream', () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	const approval = {
		kind: 'elicitation' as const,
		request_id: 'req-reuse',
		payload: { elicitation_id: 'req-reuse', message: 'Pick one' },
	};
	const base = {
		type: 'stream_snapshot' as const,
		chat_id: 'chat-rh',
		assistant_content: '',
		assistant_parts: [],
	};
	// Stream 1 delivered the id; its terminal is never seen.
	resumeInternals(manager).applySnapshot('chat-rh', { ...base, stream_id: 'st1', seq: 2, status: 'awaiting_client', pending_deferred: approval });
	resumeInternals(manager).attachPostResumeHandler('chat-rh');
	const handler = handlers.get('chat-rh');
	assert.ok(handler);

	// Reconnecting: stream 2 re-delivers the same id, parked, then completes.
	resumeInternals(manager).resumeHolds.set('chat-rh', []);
	handler('elicitation_request', { chat_id: 'chat-rh', stream_id: 'st2', seq: 1, elicitation_id: 'req-reuse', message: 'Pick one' });
	resumeInternals(manager).resumeHolds.delete('chat-rh');
	resumeInternals(manager).applySnapshot('chat-rh', { ...base, stream_id: 'st2', seq: 4, status: 'streaming', pending_deferred: null });
	resumeInternals(manager).attachPostResumeHandler('chat-rh');
	handlers.get('chat-rh')!('done', { chat_id: 'chat-rh', stream_id: 'st2', seq: 5 });

	manager.hydrateFromRecord('chat-rh', recordWithPending('chat-rh', approval));
	assert.equal(manager.getState('chat-rh').pendingDeferred, null);
});

test('an interaction named by a join snapshot of the known stream is retired by its terminal', () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	const approval = {
		kind: 'elicitation' as const,
		request_id: 'req-join',
		payload: { elicitation_id: 'req-join', message: 'Pick one' },
	};
	const base = {
		type: 'stream_snapshot' as const,
		chat_id: 'chat-js',
		stream_id: 'st1',
		assistant_content: '',
		assistant_parts: [],
	};
	resumeInternals(manager).applySnapshot('chat-js', { ...base, seq: 1, status: 'streaming', pending_deferred: null });
	resumeInternals(manager).attachPostResumeHandler('chat-js');
	const live = handlers.get('chat-js');
	assert.ok(live);
	const ambient = resumeInternals(manager).ambientHandlers.get('chat-js');
	assert.ok(ambient);

	// Rejoining: the runtime's join snapshot names A, but the known stream's
	// snapshot is left to the explicit resume. It is answered elsewhere and completes.
	resumeInternals(manager).resumeHolds.set('chat-js', []);
	const joinSnapshot = { ...base, seq: 3, status: 'awaiting_client', pending_deferred: approval };
	ambient('stream_snapshot', joinSnapshot);
	live('stream_snapshot', joinSnapshot);
	resumeInternals(manager).resumeHolds.delete('chat-js');
	live('done', { chat_id: 'chat-js', stream_id: 'st1', seq: 6 });

	manager.hydrateFromRecord('chat-js', recordWithPending('chat-js', approval));
	assert.equal(manager.getState('chat-js').pendingDeferred, null);
});

test('a cancelled or failed turn does not retire its durable approval', async () => {
	for (const [eventName, data] of [['done', { cancelled: true }], ['done', { finish_reason: 'interrupted' }], ['error', { error: 'boom' }]] as const) {
		const manager = new ChatStreamManager();
		const handlers = attachFakeSocket(manager);
		await manager.send('chat-cx', 'go', COMPOSER_PREFS, { skipUserMessage: true });
		const handler = handlers.get('chat-cx');
		assert.ok(handler);
		const toolCalls = [{ tool_call_id: 'c1', tool_name: 'execute' }];
		handler('approval_request', { chat_id: 'chat-cx', stream_id: 'stream-1', request_id: 'req-c', tool_calls: toolCalls });
		// Shutdown cancels the turn but keeps the approval checkpoint.
		handler(eventName, { chat_id: 'chat-cx', stream_id: 'stream-1', ...data });

		manager.hydrateFromRecord('chat-cx', recordWithPending('chat-cx', { kind: 'approval', request_id: 'req-c', tool_calls: toolCalls }));
		assert.equal(manager.getState('chat-cx').pendingDeferred?.request_id, 'req-c', `${eventName} ${JSON.stringify(data)}`);
	}
});

test('a missed cancelled done followed by its terminal snapshot keeps the approval pending', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-mc', 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-mc');
	assert.ok(handler);
	const toolCalls = [{ tool_call_id: 'c1', tool_name: 'execute' }];
	const approval = { kind: 'approval' as const, request_id: 'req-mc', tool_calls: toolCalls };
	handler('approval_request', { chat_id: 'chat-mc', stream_id: 'stream-1', seq: 2, request_id: 'req-mc', tool_calls: toolCalls });

	// Disconnected through the cancellation; the resume falls back to the
	// snapshot, which still names the approval the checkpoint keeps.
	resumeInternals(manager).applySnapshot('chat-mc', {
		type: 'stream_snapshot', chat_id: 'chat-mc', stream_id: 'stream-1', seq: 4, status: 'done',
		assistant_content: '', assistant_parts: [], pending_deferred: approval,
	});

	manager.hydrateFromRecord('chat-mc', recordWithPending('chat-mc', approval));
	assert.equal(manager.getState('chat-mc').pendingDeferred?.request_id, 'req-mc');
});

test('the first join ack snapshot records the interaction it names', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	const approval = {
		kind: 'elicitation' as const,
		request_id: 'req-fj',
		payload: { elicitation_id: 'req-fj', message: 'Pick one' },
	};
	const base = {
		type: 'stream_snapshot' as const,
		chat_id: 'chat-fj',
		stream_id: 'st1',
		assistant_content: '',
		assistant_parts: [],
	};
	resumeInternals(manager).socket.joinChat = async () => ({
		status: 'joined',
		active_stream_id: 'st1',
		snapshot: { ...base, seq: 2, status: 'awaiting_client', pending_deferred: approval },
	});
	await resumeInternals(manager).ensureConnectedAndJoined('chat-fj');
	// Answered elsewhere; the resumed stream then completes.
	resumeInternals(manager).attachPostResumeHandler('chat-fj');
	handlers.get('chat-fj')!('done', { chat_id: 'chat-fj', stream_id: 'st1', seq: 5 });

	manager.hydrateFromRecord('chat-fj', recordWithPending('chat-fj', approval));
	assert.equal(manager.getState('chat-fj').pendingDeferred, null);
});

test('a terminal snapshot never retires an approval its stream delivered', () => {
	const manager = new ChatStreamManager();
	const approval = {
		kind: 'approval' as const,
		request_id: 'req-ts',
		tool_calls: [{ tool_call_id: 'c1', tool_name: 'execute' }],
	};
	const childPayload = {
		chat_id: 'chat-ts', elicitation_id: 'child-ts', runtime_source: 'subagent', server_alias: 'subagents',
		requested_schema: {
			properties: { approved: { type: 'boolean' } },
			'x-cairnly-subagent-approval': { tool_call_id: 'child-exec', tool_name: 'execute', args: { command: 'npm test' } },
		},
	};
	const base = {
		type: 'stream_snapshot' as const,
		chat_id: 'chat-ts',
		stream_id: 'st1',
		assistant_content: '',
		assistant_parts: [],
	};
	resumeInternals(manager).applySnapshot('chat-ts', { ...base, seq: 2, status: 'awaiting_client', pending_deferred: approval });
	// A child question takes the snapshot's single slot, then a cancellation
	// (missed live) ends the stream and clears the slot.
	resumeInternals(manager).applySnapshot('chat-ts', {
		...base, seq: 4, status: 'awaiting_client',
		pending_deferred: { kind: 'elicitation', request_id: 'child-ts', payload: childPayload },
	});
	resumeInternals(manager).applySnapshot('chat-ts', { ...base, seq: 6, status: 'done', pending_deferred: null });

	manager.hydrateFromRecord('chat-ts', recordWithPending('chat-ts', approval));
	assert.equal(manager.getState('chat-ts').pendingDeferred?.request_id, 'req-ts');
});

test('a cancelled, interrupted or failed turn keeps an elicitation the runtime may resume', async () => {
	for (const [eventName, data] of [['done', { cancelled: true }], ['done', { finish_reason: 'interrupted' }], ['error', { error: 'boom' }]] as const) {
		const manager = new ChatStreamManager();
		const handlers = attachFakeSocket(manager);
		await manager.send('chat-ce2', 'go', COMPOSER_PREFS, { skipUserMessage: true });
		const handler = handlers.get('chat-ce2');
		assert.ok(handler);
		const payload = { chat_id: 'chat-ce2', stream_id: 'stream-1', elicitation_id: 'el-c', message: 'Pick one', requested_schema: {} };
		handler('elicitation_request', payload);
		handler(eventName, { chat_id: 'chat-ce2', stream_id: 'stream-1', ...data });
		// Nor does the stream's terminal snapshot: the runtime can resume it.
		resumeInternals(manager).applySnapshot('chat-ce2', {
			type: 'stream_snapshot', chat_id: 'chat-ce2', stream_id: 'stream-1', seq: 9, status: 'done',
			assistant_content: '', assistant_parts: [], pending_deferred: null,
		});

		manager.hydrateFromRecord('chat-ce2', recordWithPending('chat-ce2', { kind: 'elicitation', request_id: 'el-c', payload }));
		assert.equal(manager.getState('chat-ce2').pendingDeferred?.request_id, 'el-c', JSON.stringify(data));
	}
});

test('a terminal snapshot in a reopen join ack retires nothing', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-ja', 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-ja');
	assert.ok(handler);
	const payload = { chat_id: 'chat-ja', stream_id: 'stream-1', elicitation_id: 'el-j', message: 'Pick one', requested_schema: {} };
	handler('elicitation_request', payload);

	// Cancelled locally (the closing `done` is not heard), then reopened after
	// the turn ended: the join ack carries the terminal snapshot and no stream.
	resumeInternals(manager).socket.cancel = () => {};
	manager.cancel('chat-ja');
	resumeInternals(manager).joinedChats.delete('chat-ja');
	resumeInternals(manager).socket.joinChat = async () => ({
		status: 'joined',
		active_stream_id: null,
		snapshot: {
			type: 'stream_snapshot', chat_id: 'chat-ja', stream_id: 'stream-1', seq: 7, status: 'done',
			assistant_content: '', assistant_parts: [], pending_deferred: null,
		},
	});
	await resumeInternals(manager).ensureConnectedAndJoined('chat-ja');

	manager.hydrateFromRecord('chat-ja', recordWithPending('chat-ja', { kind: 'elicitation', request_id: 'el-j', payload }));
	// A terminal snapshot proves nothing resolved: the card keeps showing.
	assert.equal(manager.getState('chat-ja').pendingDeferred?.request_id, 'el-j');
});

test('every interaction a long turn delivered is retired by its done', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-many', 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-many');
	assert.ok(handler);
	const payload = (i: number) => ({ chat_id: 'chat-many', stream_id: 'stream-1', elicitation_id: `el-${i}`, message: '?', requested_schema: {} });
	for (let i = 0; i < 300; i += 1) handler('elicitation_request', payload(i));
	handler('done', { chat_id: 'chat-many', stream_id: 'stream-1' });

	manager.hydrateFromRecord('chat-many', recordWithPending('chat-many', { kind: 'elicitation', request_id: 'el-0', payload: payload(0) }));
	assert.equal(manager.getState('chat-many').pendingDeferred, null);
});

test('a done held during a resume still retires what its stream delivered', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-hd', 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const handler = handlers.get('chat-hd');
	assert.ok(handler);
	const payload = { chat_id: 'chat-hd', stream_id: 'stream-1', seq: 2, elicitation_id: 'el-hd', message: '?', requested_schema: {} };
	handler('elicitation_request', payload);

	// Reconnecting: the completing done is parked, then the resume reports the
	// stream completed and discards the hold.
	resumeInternals(manager).resumeHolds.set('chat-hd', []);
	handler('done', { chat_id: 'chat-hd', stream_id: 'stream-1', seq: 3 });
	resumeInternals(manager).resumeHolds.delete('chat-hd');
	resumeInternals(manager).applySnapshot('chat-hd', {
		type: 'stream_snapshot', chat_id: 'chat-hd', stream_id: 'stream-1', seq: 3, status: 'done',
		assistant_content: '', assistant_parts: [], pending_deferred: null,
	});

	manager.hydrateFromRecord('chat-hd', recordWithPending('chat-hd', { kind: 'elicitation', request_id: 'el-hd', payload }));
	assert.equal(manager.getState('chat-hd').pendingDeferred, null);
});

test('disconnect can preserve chat state for endpoint replacement', () => {
	const manager = new ChatStreamManager();
	manager.hydrateFromRecord('chat-preserved', {
		...chatSummary('chat-preserved', {}),
		messages: [],
	});
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = { close: () => {} };

	manager.disconnect({ preserveState: true });

	assert.equal(manager.getState('chat-preserved').chat?.chat_id, 'chat-preserved');
	assert.equal((manager as any).runtimeUrl, null);
});

test('connect waits for the existing socket reconnect loop on the same endpoint', async () => {
	const manager = new ChatStreamManager();
	let waits = 0;
	let closes = 0;
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = {
		connected: false,
		waitUntilConnected: async () => {
			waits += 1;
		},
		close: () => {
			closes += 1;
		},
	};

	await manager.connect('http://runtime.test');

	assert.equal(waits, 1);
	assert.equal(closes, 0);
});

test('endpoint replacement cancels a stale socket reconnect waiter', async () => {
	const manager = new ChatStreamManager();
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = {
		connected: false,
		waitUntilConnected: (_timeoutMs: number, signal: AbortSignal) =>
			new Promise<void>((_resolve, reject) => {
				signal.addEventListener(
					'abort',
					() => reject(new Error('Socket connection was superseded')),
					{ once: true },
				);
			}),
		close: () => {},
	};

	const pending = manager.connect('http://runtime.test');
	manager.disconnect({ preserveState: true });

	await assert.rejects(pending, /superseded/);
});

test('execute_output events upsert foregroundExecs by exec_id', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-exec', 'run it', COMPOSER_PREFS);
	const handler = handlers.get('chat-exec');
	assert.ok(handler);

	// Started: running entry with empty output, tagged with its tool call.
	handler('execute_output', {
		chat_id: 'chat-exec',
		exec_id: 'exec_a',
		tool_call_id: 'call_123',
		command: 'npm test',
		running: true,
		exit_code: null,
		output: '',
	});
	let state = manager.getState('chat-exec');
	assert.equal(state.foregroundExecs.length, 1);
	assert.equal(state.foregroundExecs[0].running, true);
	assert.equal(state.foregroundExecs[0].tool_call_id, 'call_123');
	assert.equal(state.foregroundExecs[0].finishedAtMs, null);

	// Update: same exec_id upserts in place; output grows.
	handler('execute_output', {
		chat_id: 'chat-exec',
		exec_id: 'exec_a',
		tool_call_id: 'call_123',
		command: 'npm test',
		running: true,
		exit_code: null,
		output: 'PASS one',
	});
	state = manager.getState('chat-exec');
	assert.equal(state.foregroundExecs.length, 1);
	assert.equal(state.foregroundExecs[0].output, 'PASS one');

	// Terminal: running flips, exit code lands, finishedAtMs stamped.
	handler('execute_output', {
		chat_id: 'chat-exec',
		exec_id: 'exec_a',
		tool_call_id: 'call_123',
		command: 'npm test',
		running: false,
		exit_code: 0,
		output: 'PASS one\nPASS two',
	});
	state = manager.getState('chat-exec');
	assert.equal(state.foregroundExecs.length, 1);
	assert.equal(state.foregroundExecs[0].running, false);
	assert.equal(state.foregroundExecs[0].exit_code, 0);
	assert.ok(state.foregroundExecs[0].finishedAtMs != null);

	// A second exec coexists, with its own tool call.
	handler('execute_output', {
		chat_id: 'chat-exec',
		exec_id: 'exec_b',
		tool_call_id: 'call_456',
		command: 'ls -la',
		running: true,
		exit_code: null,
		output: '',
	});
	state = manager.getState('chat-exec');
	assert.equal(state.foregroundExecs.length, 2);
	assert.equal(state.foregroundExecs[1].tool_call_id, 'call_456');

	// A missing tool_call_id normalizes to null (direct backend use).
	handler('execute_output', {
		chat_id: 'chat-exec',
		exec_id: 'exec_c',
		command: 'echo hi',
		running: true,
		exit_code: null,
		output: 'hi',
	});
	state = manager.getState('chat-exec');
	assert.equal(state.foregroundExecs.length, 3);
	assert.equal(state.foregroundExecs[2].tool_call_id, null);

	// Malformed payloads (no exec_id) are ignored.
	handler('execute_output', { chat_id: 'chat-exec', output: 'no id' });
	state = manager.getState('chat-exec');
	assert.equal(state.foregroundExecs.length, 3);
});

test('idle chat applies background_tasks and execute_output via the ambient handler', async () => {
	const manager = new ChatStreamManager();
	(manager as any).runtimeUrl = 'http://runtime.test';
	// Capture EVERY handler registered for the chat (live + ambient), like the
	// real socket dispatches to all of them.
	const handlers = new Set<ChatEventHandler>();
	let syncCalls = 0;
	(manager as any).socket = {
		connected: true,
		joinChat: async () => ({ status: 'joined' }),
		sendPrompt: async () => ({ accepted: true, stream_id: 's', submission_id: 'sub' }),
		onChatEvent: (_chatId: string, handler: ChatEventHandler) => {
			handlers.add(handler);
		},
		offChatEvent: () => {},
		leaveChat: () => {},
		syncBackgroundTasks: () => {
			syncCalls += 1;
		},
	};

	// Idle open — no active_stream_id, so no live handler exists afterwards.
	await manager.openChat('chat-ambient');
	assert.equal(syncCalls, 1, 'openChat must request a fresh background snapshot');
	assert.ok(handlers.size >= 1, 'an ambient handler must be registered on join');

	const dispatch = (event: string, data: Record<string, unknown>) => {
		for (const h of handlers) h(event, data as never);
	};

	// Out-of-band background snapshot (the 3s poll / kill rebroadcast).
	dispatch('background_tasks', {
		chat_id: 'chat-ambient',
		tasks: [
			{
				shell_id: 'bg_1',
				command: 'serve',
				running: true,
				exit_code: null,
				output: 'tick',
				output_revision: 40,
			},
		],
	});
	let state = manager.getState('chat-ambient');
	assert.equal(state.backgroundTasks.length, 1);
	assert.equal(state.backgroundTasks[0].shell_id, 'bg_1');
	assert.equal(state.backgroundTasks[0].output_revision, 40);

	// Out-of-band execute_output straggler upserts into foregroundExecs.
	dispatch('execute_output', {
		chat_id: 'chat-ambient',
		exec_id: 'exec_idle',
		command: 'echo hi',
		running: false,
		exit_code: 0,
		output: 'hi',
	});
	state = manager.getState('chat-ambient');
	assert.equal(state.foregroundExecs.length, 1);
	assert.equal(state.foregroundExecs[0].running, false);

	// Closing the chat detaches the ambient handler.
	let detached = 0;
	(manager as any).socket.offChatEvent = () => {
		detached += 1;
	};
	manager.closeChat('chat-ambient');
	assert.ok(detached >= 1, 'closeChat must detach the ambient handler');
});


test('manual compaction shows progress and failures in the transcript without starting a model turn', () => {
  const manager = new ChatStreamManager();
  const chatId = 'manual-compact';
  manager.applyCompactionEvent(chatId, {
    type: 'compaction_started', compaction_id: 'manual-1', message: 'Compacting conversation…',
  });
  assert.equal(manager.getState(chatId).messages.at(-1)?.content, 'Compacting conversation…');
  assert.equal(manager.getState(chatId).messages.at(-1)?.role, 'status');
  assert.notEqual(manager.getState(chatId).status, 'streaming');
  manager.applyCompactionEvent(chatId, {
    type: 'compaction_finished', compaction_id: 'manual-1', status: 'failed', message: 'Compaction failed.',
  });
  assert.deepEqual(manager.getState(chatId).messages.map(m => m.content), ['Compaction failed.']);
});

test('manual compaction completion replaces progress with the summary', () => {
  const manager = new ChatStreamManager();
  manager.applyCompactionEvent('compact', { type: 'compaction_started', compaction_id: 'manual-2' });
  manager.applyCompactionEvent('compact', { type: 'compaction', summary: 'Saved summary', segment_seq: 2 });
  manager.applyCompactionEvent('compact', { type: 'compaction_finished', compaction_id: 'manual-2', status: 'completed' });
  assert.deepEqual(manager.getState('compact').messages.map(m => m.content), ['[compacted] Saved summary']);
});

test('connection waiting survives heartbeat and reconnect until model output resumes', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('waiting', 'hello', COMPOSER_PREFS);
	const dispatch = handlers.get('waiting')!;
	dispatch('status', { chat_id: 'waiting', stream_id: 'stream-1', status: 'waiting_for_connection', message: 'Waiting for connection…' });
	assert.equal(manager.getState('waiting').llmRetryStatus?.message, 'Waiting for connection…');
	dispatch('status', { chat_id: 'waiting', stream_id: 'stream-1', status: 'processing', message: 'Still working...' });
	assert.equal(manager.getState('waiting').llmRetryStatus?.message, 'Waiting for connection…');
	(manager as any).applySnapshot('waiting', {
		type: 'stream_snapshot', chat_id: 'waiting', stream_id: 'stream-1', seq: 10,
		status: 'streaming', assistant_content: '', assistant_parts: [],
		recovery_status: { status: 'waiting_for_connection', message: 'Waiting for connection…' },
	});
	assert.equal(manager.getState('waiting').llmRetryStatus?.message, 'Waiting for connection…');
	dispatch('status', { chat_id: 'waiting', stream_id: 'stream-1', seq: 11, status: 'llm_retrying', message: 'Retrying 2/4…', retry_attempt: 2, max_retries: 4 });
	assert.deepEqual(manager.getState('waiting').llmRetryStatus?.messages, ['Retrying 2/4…']);
	dispatch('text_delta', { chat_id: 'waiting', stream_id: 'stream-1', seq: 12, text: 'Recovered' });
	assert.equal(manager.getState('waiting').llmRetryStatus, null);
});

test('fallback countdown updates the selected model and survives reconnect', async () => {
 const manager = new ChatStreamManager();
 const handlers = attachFakeSocket(manager);
 (manager as any).patchState('fallback', { chat: chatSummary('fallback', {}) });
 await manager.send('fallback', 'hello', COMPOSER_PREFS);
 const dispatch = handlers.get('fallback')!;
 const status = { status: 'switching_model', message: 'Switching to cairnly-work as cairnly-coding is not reachable', from_model: 'cairnly-coding', to_model: 'cairnly-work', wait_seconds: 5 };
 dispatch('status', { chat_id: 'fallback', stream_id: 'stream-1', ...status });
 assert.equal(manager.getState('fallback').llmRetryStatus?.switchingModel?.to, 'cairnly-work');
 assert.equal(manager.getState('fallback').chat?.composer_preferences.llm_id, 'cairnly-work');
 dispatch('status', { chat_id: 'fallback', stream_id: 'stream-1', ...status, wait_seconds: 4 });
 assert.equal(manager.getState('fallback').llmRetryStatus?.waitSeconds, 4);
 assert.equal(manager.getState('fallback').llmRetryStatus?.messages.length, 1);
 (manager as any).applySnapshot('fallback', { chat_id: 'fallback', stream_id: 'stream-1', seq: 10, status: 'streaming', assistant_content: '', assistant_parts: [], recovery_status: { ...status, wait_seconds: 3 } });
 assert.equal(manager.getState('fallback').llmRetryStatus?.waitSeconds, 3);
 dispatch('text_delta', { chat_id: 'fallback', stream_id: 'stream-1', seq: 11, text: 'Recovered' });
 assert.equal(manager.getState('fallback').llmRetryStatus, null);
});

test('a rate-limit wait shows its countdown, survives a snapshot and clears when the turn moves on', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  await manager.send('limited', 'hello', COMPOSER_PREFS);
  const dispatch = handlers.get('limited')!;
  const status = {
    status: 'waiting_for_rate_limit',
    message: 'Rate limited: deepseek-v4.1-flash per-minute token quota (10.6M / 10M tokens). Continuing in 42s.',
    resume_at: 1_800_000_042, wait_seconds: 42,
    rate_limits: [{
      model: 'deepseek-v4.1-flash', rule: 'token_limit', source: 'baseline', window: 'tokens_per_minute',
      used: 10_600_000, limit: 10_000_000, prompt_tokens: 1000, cached_tokens: 980, cooldown_until: 1_800_000_042,
    }, { rule: '' }, 'junk'],
  };
  dispatch('status', { chat_id: 'limited', stream_id: 'stream-1', ...status });
  const waiting = manager.getState('limited').llmRetryStatus;
  assert.equal(waiting?.rateLimit?.resumeAt, 1_800_000_042_000);
  assert.deepEqual(waiting?.rateLimit?.limits, [{
    model: 'deepseek-v4.1-flash', rule: 'token_limit', source: 'baseline', window: 'tokens_per_minute',
    used: 10_600_000, limit: 10_000_000, promptTokens: 1000, cachedTokens: 980, cooldownUntil: 1_800_000_042_000,
  }]);
  // A provider may name the model a limit holds back.
  assert.deepEqual(rateLimitsFromEvent([{ model: 'glm-5.3', label: 'Cairnly Work', rule: 'token_limit' }])[0]?.label, 'Cairnly Work');
  // The rate limit replaces any retry text: it is the one thing happening now.
  assert.equal(waiting?.messages.length, 1);
  assert.equal(waiting?.switchingModel, undefined);
  const restore = manager as unknown as { applySnapshot(chatId: string, snapshot: Record<string, unknown>): void };
  restore.applySnapshot('limited', { chat_id: 'limited', stream_id: 'stream-1', seq: 10, status: 'streaming',
    assistant_content: '', assistant_parts: [], recovery_status: status });
  assert.equal(manager.getState('limited').llmRetryStatus?.rateLimit?.resumeAt, 1_800_000_042_000);
  dispatch('status', { chat_id: 'limited', stream_id: 'stream-1', seq: 11, status: 'running', message: 'Rate limit lifted. Continuing…' });
  assert.equal(manager.getState('limited').llmRetryStatus, null);
});

test('auto review progress supports overlapping reviews and clears on completion', async () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  await manager.send('reviews', 'run tests', COMPOSER_PREFS);
  const dispatch = handlers.get('reviews')!;
  const review = (review_id: string, phase: 'started' | 'finished') => dispatch('auto_review', {
    chat_id: 'reviews', stream_id: 'stream-1', review_id, phase, tool_name: 'execute',
  });
  review('one', 'started');
  review('two', 'started');
  review('one', 'finished');
  assert.deepEqual(manager.getState('reviews').activeAutoReviews, { two: 'execute' });
  dispatch('text_delta', { chat_id: 'reviews', stream_id: 'stream-1', text: 'Working' });
  assert.deepEqual(manager.getState('reviews').activeAutoReviews, { two: 'execute' });
  review('two', 'finished');
  assert.deepEqual(manager.getState('reviews').activeAutoReviews, {});
  review('three', 'started');
  dispatch('done', { chat_id: 'reviews', stream_id: 'stream-1' });
  assert.deepEqual(manager.getState('reviews').activeAutoReviews, {});
});

test('auto review progress restores on reconnect and resumed events finish it', () => {
  const manager = new ChatStreamManager();
  const handlers = attachFakeSocket(manager);
  const snapshot = {
    type: 'stream_snapshot', chat_id: 'reviews', stream_id: 'stream-1', seq: 10,
    status: 'streaming', assistant_content: 'Checking', assistant_parts: [],
    active_auto_reviews: { one: 'execute' },
  };
  (manager as any).applySnapshot('reviews', snapshot);
  assert.deepEqual(manager.getState('reviews').activeAutoReviews, { one: 'execute' });
  (manager as any).attachPostResumeHandler('reviews');
  handlers.get('reviews')!('auto_review', {
    chat_id: 'reviews', stream_id: 'stream-1', review_id: 'one', phase: 'finished',
  });
  assert.deepEqual(manager.getState('reviews').activeAutoReviews, {});
  (manager as any).applySnapshot('reviews', { ...snapshot, status: 'error' });
  assert.deepEqual(manager.getState('reviews').activeAutoReviews, {});
});

function assistantWithCalls(chatId: string, calls: Array<{ id: string; state: string }>) {
	return {
		message_id: `msg-${chatId}`,
		chat_id: chatId,
		role: 'assistant' as const,
		content: '',
		metadata: {},
		variant_count: 1,
		content_parts: calls.map((call) => ({
			type: 'tool-call',
			toolName: 'write_file',
			toolCallId: call.id,
			args: '{"path":"a.ts"}',
			state: call.state,
		})),
	};
}

function toolCallStates(manager: ChatStreamManager, chatId: string): Record<string, string> {
	const states: Record<string, string> = {};
	for (const message of manager.getState(chatId).messages) {
		for (const part of message.contentParts) {
			if (part.type === 'tool_call') states[part.id] = part.state;
		}
	}
	return states;
}

test('hydrating a turn suspended on an approval keeps the calls it is asking about', () => {
	const manager = new ChatStreamManager();
	const record = {
		...chatSummary('chat-suspended', {}),
		messages: [assistantWithCalls('chat-suspended', [
			{ id: 'call-pending', state: 'started' },
			{ id: 'call-cut-off', state: 'started' },
		])],
		pending_deferred: {
			kind: 'approval' as const,
			request_id: 'req-1',
			tool_calls: [{ tool_call_id: 'call-pending', tool_name: 'write_file' }],
		},
	} as ChatRecord;

	manager.hydrateFromRecord('chat-suspended', record);
	// The call the re-surfaced approval card asks about is waiting, not dead;
	// any other call left in flight is settled as before.
	assert.deepEqual(toolCallStates(manager, 'chat-suspended'), {
		'call-pending': 'started',
		'call-cut-off': 'aborted',
	});
});

test('hydrating a turn with no suspension settles every dangling call', () => {
	const manager = new ChatStreamManager();
	manager.hydrateFromRecord('chat-dead', {
		...chatSummary('chat-dead', {}),
		messages: [assistantWithCalls('chat-dead', [{ id: 'call-1', state: 'started' }])],
	} as ChatRecord);
	assert.deepEqual(toolCallStates(manager, 'chat-dead'), { 'call-1': 'aborted' });
});

/** The manager's private state the tests below reach into. */
type ManagerInternals = {
	socket: { syncBackgroundTasks: (chatId: string) => Promise<void> };
	taskElicitations: Map<string, Map<string, unknown>>;
};
const internals = (manager: ChatStreamManager) => manager as unknown as ManagerInternals;

test('earlier turns paged in settle their dangling calls as hydration does', () => {
	const manager = new ChatStreamManager();
	manager.hydrateFromRecord('chat-paged', {
		...chatSummary('chat-paged', {}),
		messages: [{ message_id: 'u2', chat_id: 'chat-paged', role: 'user', content: 'again', metadata: {}, variant_count: 1 }],
		history_before: 'cursor-1',
	} as ChatRecord);
	assert.equal(manager.prependHistory('chat-paged', 'cursor-1', {
		messages: [assistantWithCalls('chat-paged', [{ id: 'call-old', state: 'started' }])],
		before: null,
	}), true);
	assert.deepEqual(toolCallStates(manager, 'chat-paged'), { 'call-old': 'aborted' });
});

test('a window load shows the approval and the MCP question its chat waits on', () => {
	const manager = new ChatStreamManager();
	manager.hydrateFromRecord('chat-approval', {
		...chatSummary('chat-approval', {}),
		messages: [assistantWithCalls('chat-approval', [{ id: 'call-write', state: 'started' }])],
		history_before: 'cursor-1',
		pending_deferred: { kind: 'approval', request_id: 'req-1', tool_calls: [{ tool_call_id: 'call-write', tool_name: 'write_file' }] },
	} as ChatRecord);
	assert.equal(manager.getState('chat-approval').pendingDeferred?.request_id, 'req-1');
	assert.deepEqual(toolCallStates(manager, 'chat-approval'), { 'call-write': 'started' });

	manager.hydrateFromRecord('chat-question', {
		...chatSummary('chat-question', {}),
		messages: [],
		history_before: 'cursor-1',
		pending_deferred: { kind: 'elicitation', request_id: 'e1', payload: { elicitation_id: 'e1', server_alias: 'srv', message: 'Pick one', requested_schema: {} } },
	} as ChatRecord);
	assert.equal(manager.getState('chat-question').pendingDeferred?.kind, 'elicitation');
	assert.equal(manager.getState('chat-question').pendingDeferred?.request_id, 'e1');
});

test('a window load that an approval or an MCP question outran keeps it', async () => {
	for (const [event, data, requestId] of [
		['approval_request', { request_id: 'req-live', tool_calls: [{ tool_call_id: 'call-live', tool_name: 'write_file' }] }, 'req-live'],
		['elicitation_request', { elicitation_id: 'e-live', server_alias: 'srv', mode: 'form', message: 'Pick one', requested_schema: {} }, 'e-live'],
	] as const) {
		const manager = new ChatStreamManager();
		const handlers = attachFakeSocket(manager);
		const chatId = `chat-outrun-${event}`;
		await manager.send(chatId, 'go', COMPOSER_PREFS, { skipUserMessage: true });
		handlers.get(chatId)!(event, { chat_id: chatId, ...data });
		// The record read before the request was saved arrives afterwards.
		manager.hydrateFromRecord(chatId, { ...chatSummary(chatId, {}), messages: [], history_before: null } as ChatRecord, { keepNewer: true });
		assert.equal(manager.getState(chatId).pendingDeferred?.request_id, requestId, event);
	}
});

test('a background command started before the window still runs after a reload and paging its turn in', () => {
	const manager = new ChatStreamManager();
	const shell = {
		shell_id: 'sh-1', command: 'npm run watch', running: true, exit_code: null, tool_call_id: 'call-bg',
		started_at: 1, output: '', output_bytes: 0,
	};
	manager.hydrateFromRecord('chat-bg', {
		...chatSummary('chat-bg', {}),
		messages: [{ message_id: 'u2', chat_id: 'chat-bg', role: 'user', content: 'later', metadata: {}, variant_count: 1 }],
		history_before: 'cursor-1',
		background_tasks: [shell],
		task_monitors: [{ task_id: 'sh-1', kind: 'shell', label: 'npm run watch', listening: true, status: 'running' }],
	} as unknown as ChatRecord);
	assert.equal(manager.getState('chat-bg').backgroundTasks[0]?.running, true);

	assert.equal(manager.prependHistory('chat-bg', 'cursor-1', {
		messages: [assistantWithCalls('chat-bg', [{ id: 'call-bg', state: 'running' }, { id: 'call-dead', state: 'started' }])],
		before: null,
	}), true);
	const state = manager.getState('chat-bg');
	assert.equal(state.backgroundTasks[0]?.running, true);
	assert.equal(state.taskMonitors[0]?.status, 'running');
	assert.deepEqual(toolCallStates(manager, 'chat-bg'), { 'call-bg': 'running', 'call-dead': 'aborted' });
});

test('child approvals queued while a window load is in flight stay queued', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	const chatId = 'chat-child';
	internals(manager).socket.syncBackgroundTasks = async () => {};
	await manager.openChat(chatId);
	const child = (id: string) => ({
		chat_id: chatId,
		elicitation_id: id,
		runtime_source: 'subagent',
		server_alias: 'subagents',
		message: 'Run it?',
		requested_schema: {
			properties: { approved: { type: 'boolean' } },
			'x-cairnly-subagent-approval': { tool_call_id: `call-${id}`, tool_name: 'execute', args: { command: 'ls' } },
		},
	});
	handlers.get(chatId)!('elicitation_request', child('child-1'));
	handlers.get(chatId)!('elicitation_request', child('child-2'));
	assert.equal(manager.getState(chatId).pendingDeferred?.request_id, 'child-1');

	// The record read before those requests arrived has none queued.
	manager.hydrateFromRecord(chatId, { ...chatSummary(chatId, {}), messages: [], task_elicitations: [] } as unknown as ChatRecord, { keepNewer: true });
	assert.equal(manager.getState(chatId).pendingDeferred?.request_id, 'child-1');
	assert.deepEqual([...internals(manager).taskElicitations.get(chatId)!.keys()], ['child-1', 'child-2']);
});

test('a load that a plan save outran keeps one plan, and later edits show', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	const chatId = 'chat-plan';
	await manager.send(chatId, 'plan it', COMPOSER_PREFS, { skipUserMessage: true });
	const plan = (content: string) => ({ chat_id: chatId, workspace_id: 'ws', plan_slug: 'demo', plan_name: 'Demo', content, is_active: true });
	handlers.get(chatId)!('plan_saved', plan('v1'));
	// The record, read while write_plan ran, has the plan under its saved id.
	manager.hydrateFromRecord(chatId, {
		...chatSummary(chatId, {}),
		messages: [{ message_id: 'plan_saved_1', chat_id: chatId, role: 'plan', content: 'v1', metadata: { kind: 'plan_saved', slug: 'demo', name: 'Demo' }, variant_count: 1 }],
		history_before: null,
	} as ChatRecord, { keepNewer: true });
	handlers.get(chatId)!('plan_saved', plan('v2'));

	const plans = manager.getState(chatId).messages.filter((message) => message.role === 'plan');
	assert.equal(plans.length, 1);
	assert.equal(plans[0]?.content, 'v2');
});

test('a load that a finished child task outran keeps it finished', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	const chatId = 'chat-child-done';
	internals(manager).socket.syncBackgroundTasks = async () => {};
	await manager.openChat(chatId);
	const snapshot = (status: string, running: boolean, result: string | null) => ({
		task_id: 't1', description: 'scan', subagent_type: 'general-purpose', status, running, detached: true, result,
	});
	handlers.get(chatId)!('background_tasks', { chat_id: chatId, tasks: [], subagent_tasks: [snapshot('completed', false, 'All clear')] });
	assert.equal(manager.getState(chatId).subAgentTasks.t1?.status, 'completed');

	// The record read before it finished still lists it running.
	manager.hydrateFromRecord(chatId, {
		...chatSummary(chatId, {}), messages: [], subagent_tasks: [snapshot('running', true, null)],
	} as unknown as ChatRecord, { keepNewer: true });
	const task = manager.getState(chatId).subAgentTasks.t1;
	assert.equal(task?.status, 'completed');
	assert.equal(task?.output, 'All clear');
});

test('a load that a finished child task outran keeps it finished while the parent turn runs', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	const chatId = 'chat-child-active';
	internals(manager).socket.syncBackgroundTasks = async () => {};
	await manager.send(chatId, 'go', COMPOSER_PREFS, { skipUserMessage: true });
	const snapshot = (status: string, running: boolean, result: string | null) => ({
		task_id: 't1', description: 'scan', subagent_type: 'general-purpose', status, running, detached: true, result,
	});
	handlers.get(chatId)!('background_tasks', { chat_id: chatId, tasks: [], subagent_tasks: [snapshot('completed', false, 'All clear')] });
	manager.hydrateFromRecord(chatId, {
		...chatSummary(chatId, {}), messages: [], subagent_tasks: [snapshot('running', true, null)],
	} as unknown as ChatRecord, { keepNewer: true });
	assert.equal(manager.getState(chatId).status, 'streaming');
	assert.equal(manager.getState(chatId).subAgentTasks.t1?.status, 'completed');
});

test('a recoverable connection error does not settle a live turn', () => {
	const manager = new ChatStreamManager();
	const chatId = 'chat-recoverable';
	(manager as any).states.set(chatId, {
		...EMPTY_STREAM_STATE,
		status: 'streaming',
		activeStreamId: 'stream-1',
		subAgentTasks: {
			't1': {
				taskId: 't1', status: 'running', description: 'scan', subagentType: 'general-purpose',
				toolCalls: [{ id: 'c1', name: 'read_file', args: '{}', state: 'started' }],
				startedAt: 1000,
			},
		},
	} as unknown as ChatStreamState);

	// A sign-in/version rejection keeps the stream for recovery: status flips to
	// error, but the sub-agent is still working and must not read as Stopped.
	(manager as any).handleConnectionError(Object.assign(new Error('authentication rejected'), {
		code: 'unauthorized',
		terminal: true,
	}));
	const state = manager.getState(chatId);
	assert.equal(state.status, 'error');
	assert.equal(state.activeStreamId, 'stream-1');
	assert.equal(state.subAgentTasks['t1']?.status, 'running');
	assert.equal(state.subAgentTasks['t1']?.toolCalls[0]?.state, 'started');

	// A turn that genuinely ends still settles.
	(manager as any).patchState(chatId, { status: 'done' });
	assert.equal(manager.getState(chatId).subAgentTasks['t1']?.status, 'aborted');
});

test('the handoff countdown is anchored to this client, immune to Runtime clock skew', async () => {
	const { handoffAt } = await import('../../src/streaming-core/stream-manager.js');
	const now = 1_900_000_000_000;
	// A remote host 40s behind would send background_at 40s early; the relative
	// value is what counts.
	assert.equal(handoffAt({ background_in: 25, background_at: now / 1000 - 15 }, now), now / 1000 + 25);
	assert.equal(handoffAt({ background_in: -3 }, now), now / 1000, 'never in the past');
	assert.equal(handoffAt({ background_at: 1_900_000_060 }, now), 1_900_000_060, 'older Runtime fallback');
	assert.equal(handoffAt({ background_in: Number.NaN }, now), null);
	assert.equal(handoffAt({}, now), null);
});


test('stopping a turn shows it stopped at once, without waiting for the runtime', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	const cancelled: string[] = [];
	(manager as any).socket.cancel = (chatId: string) => { cancelled.push(chatId); };
	await manager.send('stop-probe', 'run the tests', COMPOSER_PREFS);
	const dispatch = handlers.get('stop-probe')!;
	dispatch('text_delta', { chat_id: 'stop-probe', stream_id: 'stream-1', text: 'Running them.' });
	dispatch('tool_call', {
		chat_id: 'stop-probe', stream_id: 'stream-1', call_id: 'call-1', name: 'execute',
		arguments: '{"command":"npm test"}',
	});
	const stoppedAfter = Date.now();

	manager.cancel('stop-probe');

	// The cancelled stream no longer hears the runtime's closing `done`.
	assert.deepEqual(cancelled, ['stop-probe']);
	const state = manager.getState('stop-probe');
	assert.equal(state.status, 'idle');
	const assistant = state.messages.filter((message) => message.role === 'assistant').at(-1);
	assert.equal(assistant?.finishReason, 'user_stopped');
	assert.ok(Date.parse(assistant?.createdAt ?? '') >= stoppedAfter);
	const call = assistant?.contentParts.find((part) => part.type === 'tool_call');
	assert.equal(call?.type === 'tool_call' ? call.state : null, 'aborted');
});

test('resuming a turn stopped live streams on in its message, with no user message', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	const socket = (manager as any).socket;
	socket.cancel = () => {};
	const prompts: Array<{ prompt: string; opts?: Record<string, unknown> }> = [];
	const sendPrompt = socket.sendPrompt;
	socket.sendPrompt = (chatId: string, prompt: string, opts?: Record<string, unknown>) => {
		prompts.push({ prompt, opts });
		return sendPrompt(chatId, prompt, opts);
	};
	await manager.send('resume-probe', 'run the tests', COMPOSER_PREFS);
	handlers.get('resume-probe')!('text_delta', { chat_id: 'resume-probe', stream_id: 'stream-1', text: 'Running them.' });
	manager.cancel('resume-probe');
	const stopped = manager.getState('resume-probe').messages.at(-1)!;
	assert.equal(stopped.finishReason, 'user_stopped');

	await manager.send('resume-probe', '', COMPOSER_PREFS, { mode: 'continue', parentMessageId: stopped.id });

	const resumed = prompts.at(-1)!;
	assert.equal(resumed.prompt, '');
	assert.equal(resumed.opts?.mode, 'continue');
	// Stopped live, it has no committed id: the runtime resumes the last turn.
	assert.equal(resumed.opts?.parent_message_id, undefined);
	handlers.get('resume-probe')!('text_delta', { chat_id: 'resume-probe', stream_id: 'stream-1', text: ' All 41 pass.' });
	const state = manager.getState('resume-probe');
	assert.deepEqual(state.messages.map((message) => message.role), ['user', 'assistant']);
	assert.equal(state.streamingMessageId, stopped.id);
	assert.equal(state.messages[1]?.finishReason, undefined);
	assert.match(state.messages[1]?.content ?? '', /Running them\. All 41 pass\./);
});

test('a sender hears the runtime accept its prompt before the prompt is saved', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	const socket = (manager as any).socket;
	socket.cancel = () => {};
	let commit: (() => void) | null = null;
	socket.sendPrompt = async (chatId: string, _prompt: string, opts?: { submission_id?: string }) => {
		commit = () => handlers.get(chatId)?.('prompt_committed', {
			chat_id: chatId, stream_id: 'stream-1', submission_id: opts?.submission_id, user_message_id: 'user-1',
		});
		return { accepted: true, disposition: 'started', stream_id: 'stream-1', submission_id: opts?.submission_id };
	};
	let admitted = 0;
	const sending = manager.send('admit-probe', 'run the tests', COMPOSER_PREFS, { onAdmitted: () => { admitted += 1; } });
	// Admission hashes the submission and joins the room before it sends.
	for (let wait = 0; admitted === 0 && wait < 400; wait += 1) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	// Accepted, not yet saved: the composer can let go of the text now.
	assert.equal(admitted, 1);
	assert.ok(commit);
	commit!();
	assert.equal(await sending, true);
	assert.equal(admitted, 1);

	socket.sendPrompt = async (_chatId: string, _prompt: string, opts?: { submission_id?: string }) => (
		{ accepted: false, error: 'A stream is already active for this chat', submission_id: opts?.submission_id }
	);
	manager.cancel('admit-probe');
	let rejected = 0;
	assert.equal(await manager.send('admit-probe', 'again', COMPOSER_PREFS, { onAdmitted: () => { rejected += 1; } }), false);
	assert.equal(rejected, 0);
});
