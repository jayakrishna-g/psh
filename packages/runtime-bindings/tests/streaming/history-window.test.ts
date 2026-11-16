import test from 'node:test';
import assert from 'node:assert/strict';

import { ChatStreamManager, type ChatStreamState } from '../../src/streaming-core/stream-manager.js';
import { messagesBeforeWindow, prependHistoryMessages } from '../../src/chat/history-window.js';
import { restoreStructuredMessages } from '../../src/chat/structured.js';
import type { ChatMessageRecord, ChatRecord } from '../../src/core/types.js';

function record(id: string, role: ChatMessageRecord['role'], content = id, metadata: Record<string, unknown> = {}): ChatMessageRecord {
	return { message_id: id, chat_id: 'chat-1', role, content, metadata, variant_count: 1 };
}

function plan(id: string, slug: string, content: string): ChatMessageRecord {
	return record(id, 'plan', content, { kind: 'plan_saved', slug, name: slug });
}

function chat(messages: ChatMessageRecord[], historyBefore: string | null): ChatRecord {
	return {
		chat_id: 'chat-1',
		title: 'Chat',
		status: 'active',
		is_pinned: false,
		metadata: {},
		extra: {},
		messages,
		history_before: historyBefore,
	} as ChatRecord;
}

const ids = (manager: ChatStreamManager) => manager.getState('chat-1').messages.map((message) => message.id);

test('earlier turns go before the shown ones, keeping only the newest plan revision', () => {
	const older = restoreStructuredMessages([record('u1', 'user'), plan('p1', 'plan-a', 'v1'), plan('p2', 'plan-b', 'v1'), record('a1', 'assistant')]);
	const newer = restoreStructuredMessages([record('u2', 'user'), plan('p3', 'plan-a', 'v2'), record('a2', 'assistant')]);
	assert.deepEqual(prependHistoryMessages(older, newer).map((message) => message.id), ['u1', 'p2', 'a1', 'u2', 'p3', 'a2']);
});

test('a re-read window keeps earlier turns only when it starts at one already loaded', () => {
	const current = restoreStructuredMessages([record('u1', 'user'), record('a1', 'assistant'), record('u2', 'user'), record('a2', 'assistant')]);
	const overlapping = restoreStructuredMessages([record('u2', 'user'), record('a2b', 'assistant')]);
	assert.deepEqual(messagesBeforeWindow(current, overlapping)?.map((message) => message.id), ['u1', 'a1']);
	const disjoint = restoreStructuredMessages([record('u9', 'user')]);
	assert.equal(messagesBeforeWindow(current, disjoint), null);
	assert.equal(messagesBeforeWindow(current, []), null);
});

test('a re-read window finds a prompt sent from this window by its durable id', () => {
	const [u1, a1, u2, a2] = restoreStructuredMessages([record('u1', 'user'), record('a1', 'assistant'), record('u2', 'user'), record('a2', 'assistant')]);
	// Sent here: the row keeps its renderer id once the Runtime commits it.
	const current = [u1, a1, { ...u2, id: 'user-1', messageId: 'u2' }, a2];
	const window = restoreStructuredMessages([record('u2', 'user'), record('a2b', 'assistant')]);
	assert.deepEqual(messagesBeforeWindow(current, window)?.map((message) => message.id), ['u1', 'a1']);
	const older = restoreStructuredMessages([record('u2', 'user')]);
	assert.deepEqual(prependHistoryMessages(older, current).map((message) => message.id), ['u1', 'a1', 'user-1', 'a2']);
});

test('a re-read window does not keep earlier rows the Runtime does not hold as shown', () => {
	const [u1, a1, u2, a2] = restoreStructuredMessages([record('u1', 'user'), record('a1', 'assistant'), record('u2', 'user'), record('a2', 'assistant')]);
	// A reply stopped here before its commit arrived: content, but no durable id.
	const current = [u1, { ...a1, messageId: undefined }, u2, a2];
	const window = restoreStructuredMessages([record('u2', 'user'), record('a2b', 'assistant')]);
	assert.equal(messagesBeforeWindow(current, window), null);
});

test('a re-read window that carries an earlier plan still overlaps at its first turn', () => {
	const current = restoreStructuredMessages([plan('p1', 'plan-a', 'v1'), record('u1', 'user'), record('a1', 'assistant'), record('u2', 'user'), record('a2', 'assistant')]);
	const window = restoreStructuredMessages([plan('p1', 'plan-a', 'v1'), record('u2', 'user'), record('a2b', 'assistant')]);
	const earlier = messagesBeforeWindow(current, window);
	assert.deepEqual(earlier?.map((message) => message.id), ['p1', 'u1', 'a1']);
	assert.deepEqual(prependHistoryMessages(earlier ?? [], window).map((message) => message.id), ['u1', 'a1', 'p1', 'u2', 'a2b']);
});

test('a chat opened from its newest turns pages earlier ones in and re-reads without losing them', () => {
	const manager = new ChatStreamManager();
	manager.hydrateFromRecord('chat-1', chat([record('u3', 'user'), record('a3', 'assistant')], 'cursor-3'));
	assert.equal(manager.getState('chat-1').historyBefore, 'cursor-3');

	// A page for a cursor the chat no longer has is dropped.
	assert.equal(manager.prependHistory('chat-1', 'cursor-old', { messages: [record('x', 'user')], before: null }), false);
	assert.deepEqual(ids(manager), ['u3', 'a3']);

	assert.equal(manager.prependHistory('chat-1', 'cursor-3', {
		messages: [record('u2', 'user'), record('a2', 'assistant')],
		before: 'cursor-2',
	}), true);
	assert.deepEqual(ids(manager), ['u2', 'a2', 'u3', 'a3']);
	assert.equal(manager.getState('chat-1').historyBefore, 'cursor-2');

	// Refreshing the newest turns (a switch back, a reconnect) keeps the page.
	manager.hydrateFromRecord('chat-1', chat([record('u3', 'user'), record('a3', 'assistant', 'edited'), record('u4', 'user')], 'cursor-3'));
	assert.deepEqual(ids(manager), ['u2', 'a2', 'u3', 'a3', 'u4']);
	assert.equal(manager.getState('chat-1').messages[3]?.content, 'edited');
	assert.equal(manager.getState('chat-1').historyBefore, 'cursor-2');

	// A window that no longer overlaps replaces the transcript and its cursor.
	manager.hydrateFromRecord('chat-1', chat([record('u9', 'user')], 'cursor-9'));
	assert.deepEqual(ids(manager), ['u9']);
	assert.equal(manager.getState('chat-1').historyBefore, 'cursor-9');

	// A whole record (no cursor) is the whole transcript.
	manager.hydrateFromRecord('chat-1', chat([record('u1', 'user'), record('u9', 'user')], null));
	assert.deepEqual(ids(manager), ['u1', 'u9']);
	assert.equal(manager.getState('chat-1').historyBefore, null);
});

test('a record that live events outran keeps the rows they added', () => {
	const manager = new ChatStreamManager();
	manager.hydrateFromRecord('chat-1', chat([record('u0', 'user'), record('a0', 'assistant'), record('u1', 'user'), record('a1', 'assistant')], null));
	// Live events add a turn while an older window of the chat is read.
	manager.hydrateFromRecord('chat-1', chat([record('u0', 'user'), record('a0', 'assistant'), record('u1', 'user'), record('a1', 'assistant'), record('u2', 'user'), record('a2', 'assistant')], null));
	manager.hydrateFromRecord('chat-1', chat([record('u1', 'user'), record('a1', 'assistant')], 'cursor-1'), { keepNewer: true });
	assert.deepEqual(ids(manager), ['u0', 'a0', 'u1', 'a1', 'u2', 'a2']);

	// Without it, the record is the transcript (its newer turns are dropped).
	manager.hydrateFromRecord('chat-1', chat([record('u1', 'user'), record('a1', 'assistant')], 'cursor-1'));
	assert.deepEqual(ids(manager), ['u0', 'a0', 'u1', 'a1']);
});

test('a re-read window with a newer compaction boundary retires the one paged in earlier', () => {
	const boundary = (id: string, seq: number, active: boolean) => record(id, 'system', `[compacted] ${id}`, {
		kind: 'compaction', summary: id, segment_seq: seq, segment_is_active: active,
	});
	const manager = new ChatStreamManager();
	manager.hydrateFromRecord('chat-1', chat([boundary('c1', 1, true), record('u1', 'user'), record('a1', 'assistant')], null));
	// Compacted again: the newest window starts at the old turn and brings the new boundary.
	manager.hydrateFromRecord('chat-1', chat([record('u1', 'user'), record('a1', 'assistant'), boundary('c2', 2, true), record('u2', 'user')], 'cursor-1'));
	const active = manager.getState('chat-1').messages
		.filter((message) => message.metadata?.kind === 'compaction')
		.map((message) => [message.messageId, message.metadata?.segment_is_active]);
	assert.deepEqual(active, [['c1', false], ['c2', true]]);
});

test('a record that a resumed compaction outran shows its boundary once', () => {
	const manager = new ChatStreamManager();
	// Live: the resumed stream compacted (synthetic id), then the record lands.
	const live = restoreStructuredMessages([record('u1', 'user')]);
	const boundary = { id: 'compaction-1', messageId: 'compaction-1', role: 'system' as const, content: '[compacted] s', contentParts: [],
		metadata: { kind: 'compaction', summary: 's', segment_seq: 2, segment_is_active: true } };
	(manager as unknown as { states: Map<string, ChatStreamState> }).states.set('chat-1', { ...manager.getState('chat-1'), messages: [...live, boundary] });
	manager.hydrateFromRecord('chat-1', chat([record('u1', 'user'), record('cmp_2', 'system', '[compacted] s', {
		kind: 'compaction', summary: 's', segment_seq: 2, segment_is_active: true,
	})], null), { keepNewer: true });
	const boundaries = manager.getState('chat-1').messages.filter((message) => message.metadata?.kind === 'compaction');
	assert.deepEqual(boundaries.map((message) => message.messageId), ['cmp_2']);
});

test('a re-read window whose first prompt a compaction carried over does not join past its boundary', () => {
	const boundary = (id: string, seq: number) => record(id, 'system', `[compacted] ${id}`, {
		kind: 'compaction', summary: id, segment_seq: seq, segment_is_active: true,
	});
	// Loaded: earlier turns, the prompt sent, then the compaction that carried it.
	const current = restoreStructuredMessages([record('u0', 'user'), record('a0', 'assistant'), record('u5', 'user'), boundary('c2', 2), record('a5', 'assistant')]);
	// The newest window starts at the carried prompt; its boundary lies before it.
	const window = restoreStructuredMessages([record('u5', 'user'), record('a5', 'assistant'), record('u6', 'user')]);
	assert.equal(messagesBeforeWindow(current, window), null);

	const manager = new ChatStreamManager();
	manager.hydrateFromRecord('chat-1', chat([record('u0', 'user'), record('a0', 'assistant'), record('u5', 'user'), boundary('c2', 2), record('a5', 'assistant')], null));
	manager.hydrateFromRecord('chat-1', chat([record('u5', 'user'), record('a5', 'assistant'), record('u6', 'user')], 'cursor-c2'));
	assert.deepEqual(ids(manager), ['u5', 'a5', 'u6']);
	assert.equal(manager.getState('chat-1').historyBefore, 'cursor-c2', 'the boundary pages back in');
});
