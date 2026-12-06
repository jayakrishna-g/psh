import test from 'node:test';
import assert from 'node:assert/strict';

import { seedHistoryFromMessages } from '../src/simple-chat.js';
import type { StructuredMessage } from 'cairnly-runtime-bindings';

function userMessage(content: string): StructuredMessage {
	return {
		id: `user-${content}`,
		role: 'user',
		content,
		contentParts: [{ type: 'text', content }],
	};
}

function assistantMessage(content: string): StructuredMessage {
	return {
		id: `assistant-${content}`,
		role: 'assistant',
		content,
		contentParts: [{ type: 'text', content }],
	};
}

test('seedHistoryFromMessages collects user messages in order', () => {
	const messages = [
		userMessage('first'),
		assistantMessage('reply'),
		userMessage('second'),
	];
	assert.deepEqual(seedHistoryFromMessages(messages), ['first', 'second']);
});

test('seedHistoryFromMessages skips assistant, system, and status messages', () => {
	const messages: StructuredMessage[] = [
		userMessage('hello'),
		assistantMessage('hi'),
		{ id: 's1', role: 'system', content: 'sys', contentParts: [] },
		{ id: 'st1', role: 'status', content: 'status', contentParts: [] },
		userMessage('again'),
	];
	assert.deepEqual(seedHistoryFromMessages(messages), ['hello', 'again']);
});

test('seedHistoryFromMessages skips empty and whitespace-only user messages', () => {
	const messages = [
		userMessage(''),
		userMessage('   '),
		userMessage('real'),
	];
	assert.deepEqual(seedHistoryFromMessages(messages), ['real']);
});

test('seedHistoryFromMessages trims message content', () => {
	const messages = [userMessage('  padded  ')];
	assert.deepEqual(seedHistoryFromMessages(messages), ['padded']);
});

test('seedHistoryFromMessages collapses consecutive duplicates', () => {
	const messages = [
		userMessage('same'),
		userMessage('same'),
		assistantMessage('reply'),
		userMessage('same'),
	];
	// Mirrors rememberPrompt's rule: a prompt equal to the current history
	// tail is not re-added, regardless of intervening assistant replies.
	assert.deepEqual(seedHistoryFromMessages(messages), ['same']);
});

test('seedHistoryFromMessages keeps a repeat after a different prompt', () => {
	const messages = [
		userMessage('first'),
		assistantMessage('reply'),
		userMessage('second'),
		assistantMessage('reply2'),
		userMessage('first'),
	];
	assert.deepEqual(seedHistoryFromMessages(messages), ['first', 'second', 'first']);
});

test('seedHistoryFromMessages keeps only the last 100 entries', () => {
	const messages = Array.from({ length: 120 }, (_, i) => userMessage(`msg-${String(i)}`));
	const seeded = seedHistoryFromMessages(messages);
	assert.equal(seeded.length, 100);
	assert.equal(seeded[0], 'msg-20');
	assert.equal(seeded[99], 'msg-119');
});

test('seedHistoryFromMessages returns empty for no user messages', () => {
	assert.deepEqual(seedHistoryFromMessages([]), []);
	assert.deepEqual(seedHistoryFromMessages([assistantMessage('only')]), []);
});
