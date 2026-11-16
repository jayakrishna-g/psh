import test from 'node:test';
import assert from 'node:assert/strict';

import { ChatStreamManager } from '../../src/streaming-core/stream-manager.js';
import type { ChatEventHandler } from '../../src/streaming-core/socket.js';
import type { ComposerPreferences, ResumeStreamAck } from '../../src/core/types.js';
import type { StructuredMessageBuilder } from '../../src/chat/structured.js';

/** The manager internals these tests reach into, typed for them. */
type ManagerInternals = {
	runtimeUrl: string;
	socket: Record<string, unknown>;
	resumeHolds: Map<string, unknown>;
	handleSocketDisconnect(reason: string): void;
	handleReconnect(): Promise<void>;
	resumeCursor(chatId: string): { stream_id: string; last_seq: number } | null;
	getOrCreateBuilder(chatId: string): StructuredMessageBuilder;
	patchState(chatId: string, patch: Record<string, unknown>): void;
};

const internals = (manager: ChatStreamManager) => manager as unknown as ManagerInternals;

const COMPOSER_PREFS: ComposerPreferences = {
	mode: null,
	llm_id: 'llm-1',
	extra_tool_server_ids: [],
};

const CHAT = 'chat-replay';
const STREAM = 'stream-1';

type ResumeCall = { chatId: string; streamId: string; lastSeq: number | null | undefined; acceptReplay: boolean | undefined };

/** A fake ChatSocket whose resume ack each test scripts. */
function harness(resumeAck: (call: ResumeCall) => ResumeStreamAck) {
	const subscribers = new Set<ChatEventHandler>();
	const resumes: ResumeCall[] = [];
	const manager = new ChatStreamManager();
	internals(manager).runtimeUrl = 'http://runtime.test';
	internals(manager).socket = {
		connected: true,
		joinChat: async () => ({ status: 'joined', active_stream_id: STREAM }),
		sendPrompt: async (chatId: string, _prompt: string, opts?: { submission_id?: string }) => {
			queueMicrotask(() => dispatch('prompt_committed', {
				chat_id: chatId,
				stream_id: STREAM,
				submission_id: opts?.submission_id,
				user_message_id: `user-${chatId}`,
			}));
			return { accepted: true, stream_id: STREAM, submission_id: opts?.submission_id };
		},
		resumeStream: async (chatId: string, streamId: string, lastSeq?: number | null, acceptReplay?: boolean) => {
			const call = { chatId, streamId, lastSeq, acceptReplay };
			resumes.push(call);
			return resumeAck(call);
		},
		onChatEvent: (_chatId: string, handler: ChatEventHandler) => subscribers.add(handler),
		offChatEvent: (_chatId: string, handler: ChatEventHandler) => subscribers.delete(handler),
		syncBackgroundTasks: () => {},
	};
	function dispatch(event: string, data: Record<string, unknown>) {
		for (const handler of [...subscribers]) handler(event, { chat_id: CHAT, ...data });
	}
	const delta = (seq: number, text: string) => dispatch('text_delta', { stream_id: STREAM, seq, text });
	const assistantText = () => manager.getState(CHAT).messages
		.filter((message) => message.role === 'assistant')
		.map((message) => message.content)
		.join('');
	const replayed = (seq: number, text: string) => ({
		event: 'text_delta',
		data: { chat_id: CHAT, stream_id: STREAM, seq, text },
	});
	return { manager, dispatch, delta, resumes, assistantText, replayed };
}

async function startStream(h: ReturnType<typeof harness>, texts: string[]): Promise<void> {
	await h.manager.send(CHAT, 'go', COMPOSER_PREFS);
	await new Promise((resolve) => setImmediate(resolve));
	texts.forEach((text, index) => h.delta(index + 1, text));
}

async function reconnect(h: ReturnType<typeof harness>, whileResuming: () => void = () => {}): Promise<void> {
	internals(h.manager).handleSocketDisconnect('transport close');
	// Live events reaching the rejoined room before the resume ack.
	whileResuming();
	await internals(h.manager).handleReconnect();
}

test('live events advance the cursor and duplicates by seq are dropped', async () => {
	const h = harness(() => ({ status: 'no_active_stream' }));
	await startStream(h, ['Hel', 'lo']);
	assert.deepEqual(internals(h.manager).resumeCursor(CHAT), { stream_id: STREAM, last_seq: 2 });

	h.delta(2, 'lo');
	assert.equal(h.assistantText(), 'Hello');

	// A gap means the builder no longer matches any seq: no cursor to resume from.
	h.delta(5, '!');
	assert.equal(internals(h.manager).resumeCursor(CHAT), null);
});

test('a reconnect applies only the replayed missed events, then held live ones', async () => {
	const h = harness(({ lastSeq }) => ({
		status: 'replay',
		// Seq 5 also arrived live while the resume was in flight.
		events: [h.replayed(3, ' wor'), h.replayed(4, 'ld'), h.replayed(5, '!')].filter(
			(event) => (event.data.seq as number) > (lastSeq ?? 0),
		),
	}));
	await startStream(h, ['Hel', 'lo']);
	let snapshotHydrations = 0;
	const builder = internals(h.manager).getOrCreateBuilder(CHAT);
	const hydrate = builder.hydrateFromSnapshot.bind(builder);
	builder.hydrateFromSnapshot = (...args: Parameters<StructuredMessageBuilder['hydrateFromSnapshot']>) => {
		snapshotHydrations += 1;
		return hydrate(...args);
	};

	await reconnect(h, () => {
		h.delta(5, '!');
		h.delta(6, ' :)');
	});

	assert.deepEqual(h.resumes, [{ chatId: CHAT, streamId: STREAM, lastSeq: 2, acceptReplay: true }]);
	assert.equal(snapshotHydrations, 0, 'replay must not rebuild from a snapshot');
	assert.equal(h.assistantText(), 'Hello world! :)');
	assert.equal(h.manager.getState(CHAT).status, 'streaming');
	assert.deepEqual(internals(h.manager).resumeCursor(CHAT), { stream_id: STREAM, last_seq: 6 });

	h.delta(7, ' bye');
	assert.equal(h.assistantText(), 'Hello world! :) bye');
});

test('a replay that ends the turn settles it', async () => {
	const h = harness(() => ({
		status: 'replay',
		events: [h.replayed(2, 'lo'), { event: 'done', data: { chat_id: CHAT, stream_id: STREAM, seq: 3 } }],
	}));
	await startStream(h, ['Hel']);

	await reconnect(h);

	const state = h.manager.getState(CHAT);
	assert.equal(h.assistantText(), 'Hello');
	assert.equal(state.status, 'done');
	assert.equal(state.activeStreamId, null);
	assert.equal(internals(h.manager).resumeHolds.size, 0);
});

test('without a usable cursor the client asks for a snapshot and drops held events it covers', async () => {
	const h = harness(() => ({
		status: 'snapshot',
		snapshot: {
			type: 'stream_snapshot',
			chat_id: CHAT,
			stream_id: STREAM,
			seq: 4,
			status: 'streaming',
			assistant_content: 'Hello world',
			assistant_parts: [{ type: 'text', content: 'Hello world' }],
		},
	}));
	await startStream(h, ['Hel']);
	h.delta(3, 'lo'); // seq 2 never arrived

	await reconnect(h, () => {
		h.delta(4, ' world'); // already inside the snapshot
		h.delta(5, '!');
	});

	assert.equal(h.resumes[0]!.lastSeq, null);
	assert.equal(h.assistantText(), 'Hello world!');
	assert.deepEqual(internals(h.manager).resumeCursor(CHAT), { stream_id: STREAM, last_seq: 5 });
});

test('an older runtime answering a cursor with a snapshot still recovers', async () => {
	const h = harness(() => ({
		status: 'snapshot',
		snapshot: {
			type: 'stream_snapshot',
			chat_id: CHAT,
			stream_id: STREAM,
			seq: 3,
			status: 'streaming',
			assistant_content: 'Hello!',
			assistant_parts: [{ type: 'text', content: 'Hello!' }],
		},
	}));
	await startStream(h, ['Hel', 'lo']);

	await reconnect(h);

	assert.equal(h.resumes[0]!.lastSeq, 2);
	assert.equal(h.assistantText(), 'Hello!');
	h.delta(4, '?');
	assert.equal(h.assistantText(), 'Hello!?');
});

test('a failed resume releases held events instead of freezing the turn', async () => {
	const h = harness(() => { throw new Error('resume ack missing'); });
	await startStream(h, ['Hel']);

	await reconnect(h, () => h.delta(2, 'lo'));

	assert.equal(internals(h.manager).resumeHolds.size, 0);
	assert.equal(h.manager.getState(CHAT).status, 'error');
});

test('a Stop drops the cursor, so the next resume asks for a snapshot', async () => {
	const h = harness(() => ({
		status: 'snapshot',
		snapshot: {
			type: 'stream_snapshot',
			chat_id: CHAT,
			stream_id: STREAM,
			seq: 2,
			status: 'streaming',
			assistant_content: 'Hello',
			assistant_parts: [{ type: 'text', content: 'Hello' }],
		},
	}));
	internals(h.manager).socket.cancel = () => {};
	await startStream(h, ['Hel', 'lo']);
	assert.deepEqual(internals(h.manager).resumeCursor(CHAT), { stream_id: STREAM, last_seq: 2 });

	// Stopped while offline: the reply is marked stopped locally.
	internals(h.manager).handleSocketDisconnect('transport close');
	h.manager.cancel(CHAT);
	// The rejoin still reports the turn as running.
	internals(h.manager).patchState(CHAT, { activeStreamId: STREAM });
	await h.manager.resumeStream(CHAT);

	assert.equal(h.resumes.at(-1)!.lastSeq, null);
	assert.equal(h.manager.getState(CHAT).status, 'streaming');
});
