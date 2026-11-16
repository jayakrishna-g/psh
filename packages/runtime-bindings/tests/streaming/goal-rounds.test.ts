import test from 'node:test';
import assert from 'node:assert/strict';

import { ChatStreamManager } from '../../src/streaming-core/stream-manager.js';
import type { ChatEventHandler } from '../../src/streaming-core/socket.js';
import type { ComposerPreferences } from '../../src/core/types.js';

// A goal run is one stream: the user's turn, then each round as a runtime-event
// turn, with only one `done` at the very end. The runtime stamps every event of
// the run with the stream's own id and submission id.

const PREFS: ComposerPreferences = { mode: null, llm_id: 'llm-1', extra_tool_server_ids: [] };
const CHAT = 'goal-chat';
const STREAM = 'stream-1';

function attachFakeSocket(manager: ChatStreamManager) {
	const handlers = new Map<string, ChatEventHandler>();
	const sent: string[] = [];
	// The manager's transport fields are private; the test stands in for them.
	const internals = manager as unknown as { runtimeUrl: string; socket: unknown };
	internals.runtimeUrl = 'http://runtime.test';
	internals.socket = {
		connected: true,
		joinChat: async () => ({ status: 'joined' }),
		sendPrompt: async (_chatId: string, _prompt: string, opts?: { submission_id?: string }) => {
			sent.push(opts?.submission_id ?? '');
			return { accepted: true, stream_id: STREAM, submission_id: opts?.submission_id };
		},
		onChatEvent: (chatId: string, handler: ChatEventHandler) => {
			handlers.set(chatId, handler);
		},
		offChatEvent: (chatId: string, handler: ChatEventHandler) => {
			if (handlers.get(chatId) === handler) handlers.delete(chatId);
		},
	};
	return { handlers, sent };
}

function record(messageId: string, role: string, content: string) {
	return {
		message_id: messageId, chat_id: CHAT, user_id: 'u', role, content,
		content_parts: role === 'assistant' ? [{ type: 'text', content }] : null,
		metadata: {}, finish_reason: role === 'assistant' ? 'stop' : null,
		variant_count: 1, created_at: '2026-10-25T00:00:00Z',
	};
}

const ROUND_EVENT = {
	kind: 'goal',
	event_id: 'goal_round_2',
	audience: 'model' as const,
	summary: 'Goal · round 1 of 24 · two tests still fail',
};

async function startRun(manager: ChatStreamManager) {
	const { handlers, sent } = attachFakeSocket(manager);
	const sending = manager.send(CHAT, 'make the tests pass', PREFS);
	for (let i = 0; i < 20 && !sent.length; i += 1) await new Promise((r) => setTimeout(r, 0));
	const submission = sent[0]!;
	let seq = 0;
	const emit = (event: string, data: Record<string, unknown> = {}) => handlers.get(CHAT)!(event, {
		...data, chat_id: CHAT, stream_id: STREAM, submission_id: submission, seq: ++seq,
	});
	emit('prompt_committed', { user_message_id: 'u1' });
	await sending;
	return emit;
}

function roles(manager: ChatStreamManager) {
	return manager.getState(CHAT).messages.map((message) => `${message.role}:${message.content}`);
}

test("a goal round's marker shows live, before that round's reply", async () => {
	const manager = new ChatStreamManager();
	const emit = await startRun(manager);
	emit('text_delta', { text: 'Ran the tests.' });
	emit('committed_message', {
		mode: 'append',
		message: record('a1', 'assistant', 'Ran the tests.'),
		user_message: record('u1', 'user', 'make the tests pass'),
	});

	emit('prompt_committed', { user_message_id: 'r2', runtime_event: ROUND_EVENT });
	emit('text_delta', { text: 'Fixed both.' });

	assert.deepEqual(roles(manager), [
		'user:make the tests pass',
		'assistant:Ran the tests.',
		`status:${ROUND_EVENT.summary}`,
		'assistant:Fixed both.',
	]);
	const marker = manager.getState(CHAT).messages[2]!;
	assert.equal((marker.metadata?.runtime_event as { kind?: string } | undefined)?.kind, 'goal');
	assert.equal(manager.getState(CHAT).status, 'streaming');

	// The commit swaps in the persisted rows without moving or doubling them.
	emit('committed_message', {
		mode: 'append',
		message: record('a2', 'assistant', 'Fixed both.'),
		user_message: {
			...record('r2', 'status', ROUND_EVENT.summary),
			metadata: { kind: 'runtime_event', runtime_event: ROUND_EVENT },
		},
	});
	emit('done', { finish_reason: 'stop' });

	assert.deepEqual(roles(manager), [
		'user:make the tests pass',
		'assistant:Ran the tests.',
		`status:${ROUND_EVENT.summary}`,
		'assistant:Fixed both.',
	]);
	assert.equal(manager.getState(CHAT).status, 'done');
});

test('a retried round keeps the failed attempt\'s text in its own reply', async () => {
	// A failed turn sends no committed_message, so without a slot of its own
	// the retry streamed into the failed attempt's reply and its commit then
	// replaced that text.
	const manager = new ChatStreamManager();
	const emit = await startRun(manager);
	emit('text_delta', { text: 'Partial before the upstream failed.' });

	emit('prompt_committed', { user_message_id: 'r2', runtime_event: { ...ROUND_EVENT, summary: 'Goal · retrying' } });
	emit('text_delta', { text: 'Carried on.' });
	emit('committed_message', { mode: 'append', message: record('a2', 'assistant', 'Carried on.') });

	assert.deepEqual(roles(manager), [
		'user:make the tests pass',
		'assistant:Partial before the upstream failed.',
		'status:Goal · retrying',
		'assistant:Carried on.',
	]);
});

test('an ordinary prompt commit is not taken for a runtime turn', () => {
	// No runtime_event: the commit belongs to the turn the client sent, and
	// the existing path settles it (the user row keeps its committed id).
	const manager = new ChatStreamManager();
	return startRun(manager).then(() => {
		const messages = manager.getState(CHAT).messages;
		assert.equal(messages.filter((message) => message.role === 'status').length, 0);
		assert.equal(messages[0]!.messageId, 'u1');
	});
});

function notice(messageId: string, content: string, metadata: Record<string, unknown>) {
	return { ...record(messageId, 'status', content), metadata };
}

test("a round's verdict shows live, between that round's reply and the next round", async () => {
	const manager = new ChatStreamManager();
	const emit = await startRun(manager);
	emit('text_delta', { text: 'Ran the tests.' });
	emit('committed_message', {
		mode: 'append',
		message: record('a1', 'assistant', 'Ran the tests.'),
		user_message: record('u1', 'user', 'make the tests pass'),
	});

	const verdict = notice('v1', 'Round 1 · Goal not met, continuing', {
		kind: 'goal_verdict', round: 1, max_rounds: 24, verdict: 'not_yet',
		phase: 'active', reason: 'two tests still fail', continuing: true,
	});
	emit('goal_verdict', { verdict: 'not_yet', message: verdict });
	// A replayed event (reconnect) does not add the row twice.
	emit('goal_verdict', { verdict: 'not_yet', message: verdict });
	emit('prompt_committed', {
		user_message_id: 'r2',
		runtime_event: {
			...ROUND_EVENT,
			goal: { round: 2, max_rounds: 24, step: 'continue', instruction: 'two tests still fail' },
		},
	});
	emit('text_delta', { text: 'Fixed both.' });

	assert.deepEqual(roles(manager), [
		'user:make the tests pass',
		'assistant:Ran the tests.',
		'status:Round 1 · Goal not met, continuing',
		`status:${ROUND_EVENT.summary}`,
		'assistant:Fixed both.',
	]);
	const row = manager.getState(CHAT).messages[2]!;
	assert.equal(row.metadata?.kind, 'goal_verdict');
	assert.equal(row.messageId, 'v1');
});

test('a retry notice follows the failed attempt, and the retry gets its own reply', async () => {
	const manager = new ChatStreamManager();
	const emit = await startRun(manager);
	emit('text_delta', { text: 'Partial before the upstream failed.' });

	emit('goal_retry', {
		attempt: 1,
		message: notice('n1', 'Turn failed · retrying in 5s (1/3)', {
			kind: 'goal_notice', event: 'retry', attempt: 1, max_attempts: 3, wait_seconds: 5, reason: 'overloaded',
		}),
	});
	emit('prompt_committed', { user_message_id: 'r2', runtime_event: { ...ROUND_EVENT, summary: 'Goal · retrying' } });
	emit('text_delta', { text: 'Carried on.' });

	assert.deepEqual(roles(manager), [
		'user:make the tests pass',
		'assistant:Partial before the upstream failed.',
		'status:Turn failed · retrying in 5s (1/3)',
		'status:Goal · retrying',
		'assistant:Carried on.',
	]);
});

test('a goal notice without a transcript row is ignored', async () => {
	const manager = new ChatStreamManager();
	const emit = await startRun(manager);
	const before = roles(manager);

	emit('goal_deferred', { reason: 'background work is still running', rounds: 1 });

	assert.deepEqual(roles(manager), before);
});
