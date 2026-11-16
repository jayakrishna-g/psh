import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatStreamManager as BindingsManager } from '../../src/streaming-core/stream-manager.js';
import type { ComposerPreferences, PromptAck, SteerQueuedPromptResult } from '../../src/core/types.js';

const chatId = 'queued-chat';
const preferences: ComposerPreferences = { mode: null, llm_id: 'llm-1', extra_tool_server_ids: [] };
type Manager = BindingsManager;
type PromptOptions = { enqueue?: boolean; submission_id?: string };

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

function queuedAck(submissionId = 'sub_queued1234567890'): PromptAck {
	return { accepted: true, disposition: 'queued', submission_id: submissionId, queue_item: {
		queue_id: `queue-${submissionId}`, chat_id: chatId, submission_id: submissionId,
		prompt: 'continue', mode: 'append', position: 1, created_at: '2026-10-13T00:00:00Z',
		extra_tool_server_ids: [], image_urls: [], scratch_refs: [],
	} };
}

function submit(manager: Manager) {
	return manager.submitPrompt(chatId, 'continue', preferences);
}

const notSteered: (chatId: string, queueId: string) => Promise<SteerQueuedPromptResult> = async () => (
	{ steered: false, reason: 'unavailable' }
);

function fixture(ManagerClass: typeof BindingsManager) {
	const errors: string[] = [];
	const changes: unknown[] = [];
	const manager = new ManagerClass({
		onStreamError: (_chatId, error) => errors.push(error),
		onStateChange: (_chatId, state) => changes.push(state),
		promptCommitTimeoutMs: 1_000,
	});
	const sent: PromptOptions[] = [];
	const socket = {
		connected: true,
		joinChat: async () => ({ status: 'joined' }),
		onChatEvent() {}, offChatEvent() {}, leaveChat() {}, close() {}, cancel() {},
		sendPrompt: async (_chatId: string, _prompt: string, opts: PromptOptions): Promise<PromptAck> => {
			sent.push(opts);
			return queuedAck(opts.submission_id);
		},
		steerQueuedPrompt: notSteered,
	};
	(manager as any).runtimeUrl = 'http://runtime.test';
	(manager as any).socket = socket;
	(manager as any).patchState(chatId, { status: 'streaming', activeStreamId: 'active-stream' });
	return { manager, socket, sent, errors, changes };
}

const lifecycleActions = {
	Stop: (manager: Manager) => manager.cancel(chatId),
	close: (manager: Manager) => manager.closeChat(chatId),
	clear: (manager: Manager) => manager.clearChat(chatId),
	disconnect: (manager: Manager) => manager.disconnect(),
};

for (const [label, ManagerClass] of [
	['runtime-bindings', BindingsManager],
] as const) {
	for (const [action, interrupt] of Object.entries(lifecycleActions)) {
		test(`${label}: queued room admission cannot publish after ${action}`, async () => {
			const { manager, socket, sent, changes, errors } = fixture(ManagerClass);
			const joining = deferred<void>();
			const joined = deferred<{ status: string }>();
			socket.joinChat = () => { joining.resolve(); return joined.promise; };
			const pending = submit(manager);
			await joining.promise;
			interrupt(manager);
			const state = manager.getState(chatId);
			changes.length = 0;
			joined.resolve({ status: 'joined' });
			assert.equal((await pending).accepted, false);
			assert.deepEqual(sent, [], 'Cancelled admission must never emit a prompt');
			assert.deepEqual(manager.getState(chatId), state);
			assert.deepEqual(changes, [], 'A stale join must not republish discarded state or errors');
			assert.deepEqual(errors, []);
		});

		for (const outcome of ['resolved', 'rejected'] as const) {
			test(`${label}: queued payload hashing ${outcome} after ${action} cannot send or publish`, async (t) => {
				const { manager, sent, changes, errors } = fixture(ManagerClass);
				const hashing = deferred<void>();
				const gate = deferred<void>();
				const digest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
				// Pause the async dependency, keeping real identity generation and caching.
				t.mock.method(globalThis.crypto.subtle, 'digest', async (...args: Parameters<typeof digest>) => {
					hashing.resolve();
					await gate.promise;
					return digest(...args);
				});
				const pending = submit(manager);
				await hashing.promise;
				interrupt(manager);
				const state = manager.getState(chatId);
				changes.length = 0;
				if (outcome === 'resolved') gate.resolve();
				else gate.reject(new Error('Hashing failed after cancellation'));
				assert.equal((await pending).accepted, false);
				assert.deepEqual(sent, [], 'Stop/close must still win when hashing finishes later');
				assert.deepEqual(manager.getState(chatId), state);
				assert.deepEqual(changes, []);
				assert.deepEqual(errors, []);
			});
		}
	}

	const ackActions = {
		...lifecycleActions,
		'disconnect preserving state': (manager: Manager) => manager.disconnect({ preserveState: true }),
		'socket replacement': (manager: Manager) => {
			(manager as any).socket = { connected: true };
		},
		'a new chat lifecycle': (manager: Manager) => {
			manager.clearChat(chatId);
			(manager as any).patchState(chatId, { status: 'streaming', activeStreamId: 'new-stream' });
		},
	};
	for (const [action, interrupt] of Object.entries(ackActions)) {
		for (const outcome of ['accepted', 'rejected', 'transport error'] as const) {
			test(`${label}: late queued ${outcome} after ${action} cannot change current state`, async () => {
				const { manager, socket, changes, errors } = fixture(ManagerClass);
				const sending = deferred<void>();
				const ack = deferred<PromptAck>();
				socket.sendPrompt = () => { sending.resolve(); return ack.promise; };
				const pending = submit(manager);
				await sending.promise;
				interrupt(manager);
				const state = manager.getState(chatId);
				changes.length = 0;
				if (outcome === 'transport error') ack.reject(new Error('Lost queue ACK'));
				else ack.resolve(outcome === 'accepted' ? queuedAck() : { accepted: false, error: 'Queue full' });
				// The Runtime holds an accepted message (after Stop, paused in its
				// queue): a kept draft would send it twice.
				assert.equal((await pending).accepted, outcome === 'accepted',
					outcome === 'accepted' ? 'An accepted message must clear its draft' : 'The caller must preserve its draft');
				assert.deepEqual(manager.getState(chatId), state);
				assert.deepEqual(changes, [], 'Late results must not revive or overwrite chat state');
				assert.deepEqual(errors, [], 'An old failure must not be published into a new lifecycle');
				if (outcome !== 'transport error') {
					assert.equal((manager as any).retrySubmissionIds.has(chatId), false,
						'A definitive late ACK must still retire its submission identity');
				}
			});
		}
	}

	test(`${label}: separate identical accepted queued messages remain separate queue entries`, async () => {
		const { manager, sent } = fixture(ManagerClass);
		assert.equal((await submit(manager)).accepted, true);
		assert.equal((await submit(manager)).accepted, true);
		assert.notEqual(sent[0].submission_id, sent[1].submission_id);
		assert.equal(manager.getState(chatId).queuedPrompts.length, 2,
			'A later message must not be deduplicated as a retry of an accepted message');
	});

	test(`${label}: an ordinary message after identical queued admission gets a new identity`, async () => {
		const { manager, socket, sent } = fixture(ManagerClass);
		assert.equal((await submit(manager)).accepted, true);
		(manager as any).patchState(chatId, { status: 'done', activeStreamId: null, queuedPrompts: [] });
		socket.sendPrompt = async (_chatId, _prompt, opts) => {
			sent.push(opts);
			return { accepted: true, stream_id: 'next-stream', submission_id: opts.submission_id,
				prompt_committed: true, user_message_id: 'next-user' };
		};
		assert.equal((await submit(manager)).accepted, true);
		assert.equal(sent[1].enqueue, undefined);
		assert.notEqual(sent[0].submission_id, sent[1].submission_id);
	});

	test(`${label}: queued transport retries reuse identity only until admission is confirmed`, async () => {
		const { manager, socket, sent } = fixture(ManagerClass);
		socket.sendPrompt = async (_chatId, _prompt, opts) => {
			sent.push(opts);
			if (sent.length === 1) throw new Error('Lost queue ACK');
			return queuedAck(opts.submission_id);
		};
		assert.equal((await submit(manager)).accepted, false);
		assert.equal((await submit(manager)).accepted, true);
		assert.equal((await submit(manager)).accepted, true);
		assert.equal(sent[0].submission_id, sent[1].submission_id, 'Unknown admission must be safely retried');
		assert.notEqual(sent[1].submission_id, sent[2].submission_id, 'Confirmed admission must retire its retry ID');
	});

	test(`${label}: cancelling a retry during hashing preserves the earlier unknown submission`, async (t) => {
		const { manager, socket, sent } = fixture(ManagerClass);
		socket.sendPrompt = async (_chatId, _prompt, opts) => {
			sent.push(opts);
			if (sent.length === 1) throw new Error('Lost queue ACK');
			return queuedAck(opts.submission_id);
		};
		assert.equal((await submit(manager)).accepted, false);
		const hashing = deferred<void>();
		const gate = deferred<void>();
		const digest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
		t.mock.method(globalThis.crypto.subtle, 'digest', async (...args: Parameters<typeof digest>) => {
			hashing.resolve();
			await gate.promise;
			return digest(...args);
		});
		const retry = submit(manager);
		await hashing.promise;
		manager.cancel(chatId);
		gate.resolve();
		assert.equal((await retry).accepted, false);
		assert.equal(sent.length, 1, 'The cancelled retry must not reach the Runtime');
		(manager as any).patchState(chatId, { status: 'streaming', activeStreamId: 'resumed-stream' });
		assert.equal((await submit(manager)).accepted, true);
		assert.equal(sent[0].submission_id, sent[1].submission_id,
			'Cancelling an unsent retry must not duplicate a possibly accepted prompt');
	});

	test(`${label}: a definitive queue rejection retires its identity without stopping the active turn`, async () => {
		const { manager, socket, sent } = fixture(ManagerClass);
		socket.sendPrompt = async (_chatId, _prompt, opts) => {
			sent.push(opts);
			return sent.length === 1 ? { accepted: false, error: 'Queue full' } : queuedAck(opts.submission_id);
		};
		assert.equal((await submit(manager)).accepted, false);
		assert.equal(manager.getState(chatId).status, 'streaming');
		assert.equal(manager.getState(chatId).activeStreamId, 'active-stream');
		assert.equal((await submit(manager)).accepted, true);
		assert.notEqual(sent[0].submission_id, sent[1].submission_id);
		assert.equal(manager.getState(chatId).error, null);
	});
}

test('runtime-bindings: Stop holds the queue, so the next message runs ahead of it', async () => {
	const { manager, socket, sent } = fixture(BindingsManager);
	socket.sendPrompt = async (_chatId, _prompt, opts) => {
		sent.push(opts);
		return opts.enqueue ? queuedAck(opts.submission_id) : { accepted: true, stream_id: 'next-stream',
			submission_id: opts.submission_id, prompt_committed: true, user_message_id: 'next-user' };
	};
	assert.equal((await submit(manager)).accepted, true);
	manager.cancel(chatId);
	assert.equal(manager.getState(chatId).queueHeld, true);
	assert.equal(manager.getState(chatId).queuedPrompts.length, 1);
	assert.equal((await submit(manager)).accepted, true);
	assert.equal(sent[1].enqueue, undefined, 'A held queue must not swallow a new message');
});

test('runtime-bindings: the held flag follows the Runtime and Resume releases it', async () => {
	const { manager, socket } = fixture(BindingsManager);
	const handlers: Array<(event: string, data: Record<string, unknown>) => void> = [];
	Object.assign(socket, {
		onChatEvent: (_chatId: string, handler: (event: string, data: Record<string, unknown>) => void) => handlers.push(handler),
		resumePromptQueue: async () => true,
	});
	(manager as any).attachAmbientHandler(chatId);
	const item = queuedAck().queue_item!;
	for (const handler of handlers) handler('prompt_queue_updated', { chat_id: chatId, queued_prompts: [item], held: true });
	assert.equal(manager.getState(chatId).queueHeld, true);
	assert.deepEqual(manager.getState(chatId).queuedPrompts, [item]);
	assert.equal(await manager.resumePromptQueue(chatId), true);
	assert.equal(manager.getState(chatId).queueHeld, false);
	for (const handler of handlers) handler('prompt_queue_updated', { chat_id: chatId, queued_prompts: [item] });
	assert.equal(manager.getState(chatId).queueHeld, false, 'Older Runtimes send no flag: not held');
});

test('a message sent to steer goes into the running turn once queued', async () => {
	const { manager, socket } = fixture(BindingsManager);
	const steered: string[] = [];
	socket.steerQueuedPrompt = async (_chatId: string, queueId: string) => {
		steered.push(queueId);
		return { steered: true };
	};
	const result = await manager.submitPrompt(chatId, 'continue', preferences, { followUp: 'steer' });
	assert.deepEqual(result, { accepted: true, disposition: 'steered' });
	assert.equal(steered.length, 1);
	assert.deepEqual(manager.getState(chatId).queuedPrompts, []);
});

test('a message sent to queue, or one that cannot be steered, stays queued', async () => {
	const { manager, socket } = fixture(BindingsManager);
	let asked = 0;
	socket.steerQueuedPrompt = async () => {
		asked += 1;
		return { steered: false, reason: 'images_need_scratchpad' };
	};
	const queued = await manager.submitPrompt(chatId, 'continue', preferences, { followUp: 'queue' });
	assert.deepEqual(queued, { accepted: true, disposition: 'queued' });
	assert.equal(asked, 0);
	const refused = await manager.submitPrompt(chatId, 'again', preferences, { followUp: 'steer' });
	assert.deepEqual(refused, { accepted: true, disposition: 'queued' });
	assert.equal(asked, 1);
	assert.equal(manager.getState(chatId).queuedPrompts.length, 2);
});
