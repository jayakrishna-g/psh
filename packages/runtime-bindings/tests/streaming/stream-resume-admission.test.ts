import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatStreamManager } from '../../src/streaming-core/stream-manager.js';
import type { ChatEventHandler, ChatSocket } from '../../src/streaming-core/socket.js';
import type { ChatRecord, ComposerPreferences, ResumeStreamAck, StreamSnapshotPayload } from '../../src/core/types.js';

const CHAT = 'joined-admission';
const STREAM = 'worker-stream';
const SUBMISSION = 'worker-submission';
const PREFS: ComposerPreferences = { mode: null, llm_id: 'model', extra_tool_server_ids: [] };
const record: ChatRecord = {
	chat_id: CHAT, status: 'active', is_pinned: false, metadata: {}, extra: {}, model: 'model',
	composer_preferences: PREFS, tool_count: 0, local_tools: [], warnings: [],
	messages: [
		{ chat_id: CHAT, message_id: 'prior-user', role: 'user', content: 'Previous assignment', metadata: {}, variant_count: 1 },
		{ chat_id: CHAT, message_id: 'prior-assistant', role: 'assistant', content: 'Previous result', metadata: {}, variant_count: 1 },
	],
};

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

function snapshot(patch: Partial<StreamSnapshotPayload> = {}): StreamSnapshotPayload {
	return {
		type: 'stream_snapshot', chat_id: CHAT, stream_id: STREAM, submission_id: SUBMISSION,
		seq: 1, status: 'streaming', prompt_committed: false, user_message_id: null,
		assistant_content: '', assistant_parts: [], ...patch,
	};
}

function harness() {
	const handlers = new Set<ChatEventHandler>();
	const errors: string[] = [];
	const manager = new ChatStreamManager({ onStreamError: (_chat, error) => errors.push(error) });
	const socket = {
		connected: true,
		joinChat: async () => ({ status: 'joined', active_stream_id: STREAM }),
		resumeStream: async (): Promise<ResumeStreamAck> => ({ status: 'snapshot', snapshot: snapshot() }),
		sendPrompt: async (_chat: string, _prompt: string, opts?: { submission_id?: string }) => ({
			accepted: true, stream_id: STREAM, submission_id: opts?.submission_id,
		}),
		onChatEvent: (_chat: string, handler: ChatEventHandler) => { handlers.add(handler); },
		offChatEvent: (_chat: string, handler: ChatEventHandler) => { handlers.delete(handler); },
		syncBackgroundTasks() {}, leaveChat() {}, cancel() {}, disconnect() {},
	};
	manager['runtimeUrl'] = 'http://runtime.test';
	manager['socket'] = socket as unknown as ChatSocket;
	manager.hydrateFromRecord(CHAT, record);
	function emit(event: string, data: Record<string, unknown>) {
		for (const handler of [...handlers]) handler(event, {
			chat_id: CHAT, stream_id: STREAM, submission_id: SUBMISSION, ...data,
		});
	}
	function pauseResume() {
		const entered = deferred<void>();
		const answer = deferred<ResumeStreamAck>();
		socket.resumeStream = () => { entered.resolve(); return answer.promise; };
		return { entered: entered.promise, answer };
	}
	return { manager, socket, errors, emit, pauseResume };
}

for (const recovery of ['cold join', 'reconnect snapshot', 'reconnect replay'] as const) {
	for (const committed of [false, true]) {
		test(`${recovery} keeps early ${committed ? 'commit, text and error in order' : 'admission failure out of the previous turn'}`, async () => {
			const h = harness();
			if (recovery !== 'cold join') await h.manager.openChat(CHAT);
			const paused = h.pauseResume();
			if (recovery !== 'cold join') h.manager['handleSocketDisconnect']('transport close');
			const opening = recovery === 'cold join' ? h.manager.openChat(CHAT) : h.manager['handleReconnect']();
			await paused.entered;
			const events = committed ? [
				{ event: 'prompt_committed', data: { seq: 2, user_message_id: 'current-user' } },
				{ event: 'text_delta', data: { seq: 3, text: 'Current progress' } },
				{ event: 'error', data: { seq: 4, error: 'Model failed', error_code: 'model_failure' } },
			] : [
				{ event: 'error', data: { seq: 2, error: 'Admission failed', error_code: 'admission_failure' } },
			];
			for (const { event, data } of events) h.emit(event, data);
			paused.answer.resolve(recovery === 'reconnect replay' ? {
				status: 'replay', events: events.map(({ event, data }) => ({
					event, data: { chat_id: CHAT, stream_id: STREAM, submission_id: SUBMISSION, ...data },
				})),
			} : { status: 'snapshot', snapshot: snapshot() });
			await opening;
			const state = h.manager.getState(CHAT);
			assert.equal(state.status, 'error');
			assert.equal(state.activeStreamId, null);
			assert.deepEqual(h.errors, [committed ? 'Model failed' : 'Admission failed']);
			assert.deepEqual(state.errorInfo, { code: committed ? 'model_failure' : 'admission_failure', detail: null });
			if (committed) {
				const reply = state.messages.filter(message => message.role === 'assistant' && !message.messageId);
				assert.equal(reply.length, 1);
				assert.equal(reply[0]?.content, 'Current progress');
				assert.equal(reply[0]?.turnUserMessageId, 'current-user');
			} else {
				assert.deepEqual(state.messages.map(message => message.messageId), ['prior-user', 'prior-assistant']);
				h.manager.hydrateFromRecord(CHAT, record);
				assert.equal(h.manager.getState(CHAT).error, 'Admission failed');
				assert.deepEqual(h.manager.getState(CHAT).messages.map(message => message.messageId), ['prior-user', 'prior-assistant']);
			}
		});
	}
}

for (const committed of [false, true]) {
	test(`an ambient admission snapshot ${committed ? 'recognizes the eventual commit' : 'keeps its failure out of history'}`, async () => {
		const h = harness();
		h.socket.joinChat = async () => ({ status: 'joined', active_stream_id: '' });
		await h.manager.openChat(CHAT);
		h.emit('stream_snapshot', { ...snapshot() });
		if (committed) h.emit('prompt_committed', { seq: 2, user_message_id: 'current-user' });
		h.emit('error', { seq: 3, error: 'Worker failed', error_code: 'worker_failure' });
		const state = h.manager.getState(CHAT);
		assert.equal(state.status, 'error');
		assert.deepEqual(h.errors, ['Worker failed']);
		if (committed) {
			assert.equal(state.messages.find(message => message.role === 'assistant' && !message.messageId)?.turnUserMessageId, 'current-user');
		} else {
			assert.deepEqual(state.messages.map(message => message.messageId), ['prior-user', 'prior-assistant']);
		}
	});
}

for (const status of ['error', 'done'] as const) {
	test(`a completed ${status} snapshot rejects an uncommitted local prompt without losing the failure`, async () => {
		const h = harness();
		const admitted = deferred<void>();
		let submissionId: string | undefined;
		h.socket.sendPrompt = async (_chat, _prompt, opts) => {
			submissionId = opts?.submission_id;
			return { accepted: true, stream_id: STREAM, submission_id: submissionId };
		};
		const sending = h.manager.submitPrompt(CHAT, 'New assignment', PREFS, { onAdmitted: () => admitted.resolve() });
		await admitted.promise;
		h.socket.resumeStream = async () => ({ status: 'completed', snapshot: snapshot({
			submission_id: submissionId, status,
			...(status === 'error' ? { error: 'Model unavailable', error_code: 'model_unavailable' } : {}),
		}) });
		await h.manager.resumeStream(CHAT);
		const result = await sending;
		assert.equal(result.accepted, false);
		const state = h.manager.getState(CHAT);
		assert.equal(state.status, 'error');
		assert.equal(result.error, state.error);
		assert.deepEqual(state.messages.map(message => message.messageId), ['prior-user', 'prior-assistant']);
		assert.equal(h.errors.length, 1);
		if (status === 'error') {
			assert.equal(state.error, 'Model unavailable');
			assert.deepEqual(state.errorInfo, { code: 'model_unavailable', detail: null });
		}
	});
}

test('a stale precommit snapshot cannot undo the joined prompt commit', async () => {
	const h = harness();
	await h.manager.openChat(CHAT);
	h.emit('prompt_committed', { seq: 2, user_message_id: 'current-user' });
	h.manager['applySnapshot'](CHAT, snapshot());
	h.emit('error', { seq: 3, error: 'Model failed after commit' });
	const state = h.manager.getState(CHAT);
	assert.equal(state.messages.find(message => message.role === 'assistant' && !message.messageId)?.turnUserMessageId, 'current-user');
	assert.equal(state.status, 'error');
});

for (const action of ['closeChat', 'clearChat', 'cancel'] as const) {
	test(`${action} during a cold resume prevents held events reviving the chat`, async () => {
		const h = harness();
		const paused = h.pauseResume();
		const opening = h.manager.openChat(CHAT);
		await paused.entered;
		h.emit('prompt_committed', { seq: 2, user_message_id: 'current-user' });
		h.emit('text_delta', { seq: 3, text: 'Must stay stopped' });
		h.manager[action](CHAT);
		const stopped = h.manager.getState(CHAT);
		paused.answer.resolve({ status: 'snapshot', snapshot: snapshot() });
		await opening;
		const state = h.manager.getState(CHAT);
		assert.equal(state.activeStreamId, stopped.activeStreamId);
		assert.equal(state.status, stopped.status);
		assert.equal(state.messages.some(message => message.content === 'Must stay stopped'), false);
	});
}

test('a new direct Retry commits without waiting for the stopped stream resume', { timeout: 5_000 }, async () => {
	const h = harness();
	h.manager['patchState'](CHAT, { status: 'idle', activeStreamId: STREAM, queueHeld: true });
	const paused = h.pauseResume();
	const resuming = h.manager.resumeStream(CHAT);
	await paused.entered;
	const admitted = deferred<void>();
	let submissionId: string | undefined;
	h.socket.sendPrompt = async (_chat, _prompt, opts) => {
		submissionId = opts?.submission_id;
		return { accepted: true, stream_id: 'next-stream', submission_id: submissionId };
	};
	const sending = h.manager.send(CHAT, 'After Stop', PREFS, { mode: 'regenerate', onAdmitted: () => admitted.resolve() });
	await admitted.promise;
	h.emit('prompt_committed', { stream_id: 'next-stream', submission_id: submissionId, seq: 1, user_message_id: 'next-user' });
	const beforeOldReply = h.manager.getState(CHAT);
	paused.answer.resolve({ status: 'completed', snapshot: snapshot({ status: 'done' }) });
	await resuming;
	assert.equal(await sending, true);
	assert.equal(beforeOldReply.status, 'streaming');
	assert.equal(beforeOldReply.messages.find(message => message.content === 'After Stop')?.messageId, 'next-user');
});

test('a stale resume response leaves the newer connection hold intact', async () => {
	const h = harness();
	await h.manager.openChat(CHAT);
	const first = h.pauseResume();
	const staleResume = h.manager.resumeStream(CHAT);
	await first.entered;
	h.manager['handleSocketDisconnect']('transport close');
	const next = h.pauseResume();
	const reconnecting = h.manager['handleReconnect']();
	await next.entered;
	h.emit('prompt_committed', { seq: 2, user_message_id: 'current-user' });
	h.emit('text_delta', { seq: 3, text: 'After reconnect' });
	first.answer.resolve({ status: 'snapshot', snapshot: snapshot() });
	await staleResume;
	assert.equal(h.manager.getState(CHAT).messages.some(message => message.content === 'After reconnect'), false);
	next.answer.resolve({ status: 'snapshot', snapshot: snapshot() });
	await reconnecting;
	const reply = h.manager.getState(CHAT).messages.find(message => message.role === 'assistant' && !message.messageId);
	assert.equal(reply?.content, 'After reconnect');
	assert.equal(reply?.turnUserMessageId, 'current-user');
});
