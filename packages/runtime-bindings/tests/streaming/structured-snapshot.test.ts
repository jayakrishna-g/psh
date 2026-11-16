import test from 'node:test';
import assert from 'node:assert/strict';

import {
	StructuredMessageBuilder,
	resetStructuredMessageIds,
} from '../../src/chat/structured.js';
test('StructuredMessageBuilder pairs snapshot tool results so a rejoined turn shows each call once', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();
	builder.addUserMessage('Run the checks');

	builder.hydrateFromSnapshot({
		type: 'stream_snapshot',
		chat_id: 'chat-1',
		stream_id: 'stream-1',
		seq: 3,
		status: 'streaming',
		assistant_content: '',
		assistant_parts: [
			{ type: 'tool_call', id: 'call-1', name: 'execute', args: '{"command":"git status"}', state: 'completed' },
			{ type: 'tool_result', id: 'call-1', name: 'execute', output: 'clean' },
			{ type: 'tool_call', id: 'call-2', name: 'execute', args: '{"command":"npx tsc"}', state: 'completed' },
			{ type: 'tool_result', id: 'call-2', name: 'execute', output: '0 errors' },
		],
	});

	const parts = builder.getMessages().at(-1)?.contentParts ?? [];
	assert.deepEqual(
		parts.map((part) => (part.type === 'tool_call' ? `${part.id}:${part.output}` : part.type)),
		['call-1:clean', 'call-2:0 errors'],
	);
});