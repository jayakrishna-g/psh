import test from 'node:test';
import assert from 'node:assert/strict';

import type { ChatMessageRecord } from '../../src/core/types.js';
import {
	StructuredMessageBuilder,
	resetStructuredMessageIds,
	restoreStructuredMessages,
} from '../../src/chat/structured.js';

for (const delivery of ['live', 'snapshot', 'history'] as const) {
  test(`execute handoff uses a structured shell identity after ${delivery}`, () => {
    const builder = new StructuredMessageBuilder();
    const call = { type: 'tool_call', id: 'exec-1', name: 'execute', args: '{}', state: 'completed' };
    const result = { type: 'tool_result', id: 'exec-1', name: 'execute', output: 'Continuing in a shell.', shell_id: 'bg_1' };
    let messages;
    if (delivery === 'live') {
      builder.applyEvent({ type: 'tool_call', call_id: 'exec-1', name: 'execute', arguments: '{}' });
      builder.applyEvent({ type: 'tool_result', call_id: 'exec-1', name: 'execute', output: result.output, shell_id: 'bg_1' });
      messages = builder.getMessages();
    } else if (delivery === 'snapshot') {
      builder.hydrateFromSnapshot({ type: 'stream_snapshot', chat_id: 'chat-1', stream_id: 'stream-1', seq: 1,
        status: 'done', assistant_content: '', assistant_parts: [call, result] });
      messages = builder.getMessages();
    } else {
      messages = restoreStructuredMessages([{ message_id: 'msg-1', chat_id: 'chat-1', role: 'assistant', content: '', metadata: {}, variant_count: 1,
        content_parts: [
          { type: 'tool-call', toolCallId: 'exec-1', toolName: 'execute', input: '{}' },
          { type: 'tool-result', toolCallId: 'exec-1', result: result.output, shell_id: 'bg_1' },
        ] }]);
    }
    const part = messages.at(-1)?.contentParts.find(part => part.type === 'tool_call');
    assert.equal(part?.type === 'tool_call' ? part.shellId : undefined, 'bg_1');
  });
}

test('StructuredMessageBuilder merges tool_result into tool_call during streaming', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();

	builder.addUserMessage('Inspect the workspace');
	builder.applyEvent({ type: 'reasoning_delta', text: 'Checking the repo layout. ' });
	builder.applyEvent({ type: 'text_delta', text: 'I am going to inspect a file. ' });
	builder.applyEvent({ type: 'tool_call', call_id: 'tc-1', name: 'read_file', arguments: '' });
	builder.applyEvent({ type: 'tool_call_args_delta', call_id: 'tc-1', arguments: '{"path":"README.md"}' });
	builder.applyEvent({ type: 'tool_result', call_id: 'tc-1', name: 'read_file', output: 'README contents' });
	builder.applyEvent({ type: 'text_delta', text: 'Done.' });

	const messages = builder.getMessages();
	assert.equal(messages.length, 2);
	assert.equal(messages[1]?.role, 'assistant');
	assert.equal(messages[1]?.content, 'I am going to inspect a file. Done.');

	// tool_result is merged into the matching tool_call — no orphan part.
	const parts = messages[1]?.contentParts ?? [];
	assert.equal(parts.length, 4);
	assert.equal(parts[0]?.type, 'reasoning');
	assert.equal(parts[1]?.type, 'text');
	assert.equal(parts[2]?.type, 'tool_call');
	assert.equal(parts[3]?.type, 'text');

	if (parts[2]?.type === 'tool_call') {
		assert.equal(parts[2].state, 'completed');
		assert.equal(parts[2].args, '{"path":"README.md"}');
		assert.equal(parts[2].output, 'README contents');
	}
});

test('StructuredMessageBuilder keeps repeated plan saves inside one assistant turn', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();

	builder.addUserMessage('Draft and refine a plan');
	builder.applyEvent({ type: 'text_delta', text: 'I will draft it. ' });
	builder.applyEvent({ type: 'tool_call', call_id: 'tc-write', name: 'write_plan', arguments: '{}' });
	builder.applyEvent({
		type: 'plan_saved',
		workspace_id: 'ws-1',
		plan_slug: 'demo-plan',
		plan_name: 'Demo plan',
		content: 'Version one',
		is_active: true,
	});
	builder.applyEvent({
		type: 'tool_result',
		call_id: 'tc-write',
		name: 'write_plan',
		output: 'Plan saved',
	});
	builder.applyEvent({ type: 'tool_call', call_id: 'tc-edit', name: 'edit_plan', arguments: '{}' });
	builder.applyEvent({
		type: 'plan_saved',
		workspace_id: 'ws-1',
		plan_slug: 'demo-plan',
		plan_name: 'Demo plan',
		content: 'Version two',
		is_active: true,
	});
	builder.applyEvent({
		type: 'tool_result',
		call_id: 'tc-edit',
		name: 'edit_plan',
		output: 'Plan edited',
	});
	builder.applyEvent({ type: 'text_delta', text: 'Ready for review.' });

	const messages = builder.getMessages();
	assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant', 'plan']);

	const assistant = messages.find((message) => message.role === 'assistant');
	assert.equal(assistant?.content, 'I will draft it. Ready for review.');
	const toolCalls = assistant?.contentParts.filter((part) => part.type === 'tool_call') ?? [];
	assert.equal(toolCalls.length, 2);
	assert.deepEqual(
		toolCalls.map((part) => part.type === 'tool_call' ? [part.name, part.state, part.output] : null),
		[
			['write_plan', 'completed', 'Plan saved'],
			['edit_plan', 'completed', 'Plan edited'],
		],
	);

	const plan = messages.find((message) => message.role === 'plan');
	assert.equal(plan?.content, 'Version two');
});

test('StructuredMessageBuilder marks tool errors and replaces optimistic messages when committed', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();

	builder.addUserMessage('Run a failing tool');
	builder.applyEvent({ type: 'tool_call', call_id: 'tc-2', name: 'fail_tool', arguments: '' });
	builder.applyEvent({ type: 'tool_error', call_id: 'tc-2', name: 'fail_tool', error: 'Connection timeout' });
	builder.applyEvent({
		type: 'committed_message',
		message: {
			message_id: 'msg-assistant-1',
			chat_id: 'chat-1',
			role: 'assistant',
			content: 'The tool failed.',
			metadata: {},
			variant_count: 1,
		},
		user_message: {
			message_id: 'msg-user-1',
			chat_id: 'chat-1',
			role: 'user',
			content: 'Run a failing tool',
			metadata: {},
			variant_count: 1,
		},
	});

	const messages = builder.getMessages();
	assert.equal(messages.length, 2);
	assert.equal(messages[0]?.messageId, 'msg-user-1');
	assert.equal(messages[1]?.messageId, 'msg-assistant-1');
	assert.equal(messages[1]?.content, 'The tool failed.');
});

test('StructuredMessageBuilder preserves runtime error codes for UI handling', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();

	const live = builder.applyEvent({
		type: 'error',
		error: 'Scratchpad reference mismatch',
		code: 'scratch_reference_mismatch',
	});
	assert.deepEqual(live?.metadata, { errorCode: 'scratch_reference_mismatch' });

	builder.hydrateFromSnapshot({
		type: 'stream_snapshot',
		chat_id: 'chat-1',
		stream_id: 'stream-1',
		seq: 1,
		status: 'error',
		assistant_content: '',
		assistant_parts: [],
		error: 'Scratchpad reference mismatch',
		error_code: 'scratch_reference_mismatch',
	});
	assert.deepEqual(builder.getMessages().at(-1)?.metadata, {
		errorCode: 'scratch_reference_mismatch',
	});
});

test('StructuredMessageBuilder reset keeps an active uncommitted assistant writable', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();

	builder.reset([
		{
			id: 'msg-user-1',
			messageId: 'msg-user-1',
			role: 'user',
			content: 'Keep going',
			contentParts: [{ type: 'text', content: 'Keep going' }],
		},
		{
			id: 'assistant-live',
			role: 'assistant',
			content: 'partial',
			contentParts: [{ type: 'text', content: 'partial' }],
		},
	]);
	builder.applyEvent({ type: 'text_delta', text: ' response' });

	const messages = builder.getMessages();
	assert.equal(messages.length, 2);
	assert.equal(messages[1]?.id, 'assistant-live');
	assert.equal(messages[1]?.content, 'partial response');
});

test('StructuredMessageBuilder renders live and snapshot compaction markers', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();

	builder.addUserMessage('A long prompt');
	builder.applyEvent({
		type: 'compaction_started',
		compaction_id: 'cmp-live-3',
		reason: 'reactive_compaction',
		message: 'Context limit reached. Compacting conversation history...',
	});
	let messages = builder.getMessages();
	assert.equal(messages[1]?.role, 'status');
	assert.equal(messages[1]?.content, 'Context limit reached. Compacting conversation history...');

	builder.applyEvent({
		type: 'compaction',
		summary: 'Earlier turns were summarized.',
		segment_seq: 3,
		context_tokens_estimate: 2048,
		context_window: 32000,
	});
	builder.applyEvent({
		type: 'compaction_finished',
		compaction_id: 'cmp-live-3',
		reason: 'reactive_compaction',
		status: 'completed',
	});
	builder.applyEvent({ type: 'compaction', summary: 'duplicate', segment_seq: 3 });

	messages = builder.getMessages();
	assert.equal(messages.length, 2);
	assert.equal(messages[1]?.role, 'system');
	assert.equal(messages[1]?.id, 'compaction-3');
	assert.equal(messages[1]?.content, '[compacted] Earlier turns were summarized.');
		assert.deepEqual(messages[1]?.metadata, {
			kind: 'compaction',
			summary: 'Earlier turns were summarized.',
			segment_seq: 3,
			segment_is_active: true,
		});

	builder.hydrateFromSnapshot({
		type: 'stream_snapshot',
		chat_id: 'chat-1',
		stream_id: 'stream-1',
		seq: 4,
		status: 'streaming',
		assistant_content: 'partial',
		assistant_parts: [{ type: 'text', content: 'partial' }],
		compactions: [{ summary: 'Snapshot summary.', segment_seq: 4 }],
	});
	messages = builder.getMessages();
	assert.equal(messages.some((message) => message.id === 'compaction-4'), true);
	assert.equal(
		messages.find((message) => message.id === 'compaction-4')?.metadata?.segment_seq,
		4,
	);
	assert.equal(
		messages.find((message) => message.id === 'compaction-4')?.metadata?.summary,
		'Snapshot summary.',
	);
	assert.equal(messages.at(-1)?.role, 'assistant');
	assert.equal(messages.at(-1)?.content, 'partial');
});

test('StructuredMessageBuilder live compaction matches refreshed history shape', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();

	builder.addUserMessage('A prompt that filled context');
	builder.applyEvent({ type: 'text_delta', text: 'Final answer.' });
	builder.applyEvent({
		type: 'committed_message',
		message: {
			message_id: 'msg-assistant-1',
			chat_id: 'chat-1',
			role: 'assistant',
			content: 'Final answer.',
			metadata: {},
			variant_count: 1,
		},
		user_message: {
			message_id: 'msg-user-1',
			chat_id: 'chat-1',
			role: 'user',
			content: 'A prompt that filled context',
			metadata: {},
			variant_count: 1,
		},
	});
	builder.applyEvent({
		type: 'compaction',
		summary: 'The active turn was summarized after completion.',
		segment_seq: 2,
		context_tokens_estimate: 1024,
		context_window: 32000,
	});

	const refreshed = restoreStructuredMessages([
		{
			message_id: 'msg-user-1',
			chat_id: 'chat-1',
			role: 'user',
			content: 'A prompt that filled context',
			metadata: {},
			variant_count: 1,
		},
		{
			message_id: 'msg-assistant-1',
			chat_id: 'chat-1',
			role: 'assistant',
			content: 'Final answer.',
			metadata: {},
			variant_count: 1,
		},
		{
			message_id: 'compaction-2',
			chat_id: 'chat-1',
			role: 'system',
			content: '[compacted] The active turn was summarized after completion.',
			metadata: { kind: 'compaction', segment_seq: 2, segment_is_active: true },
			variant_count: 1,
		},
	]);

	assert.deepEqual(
		builder.getMessages().map((message) => ({
			role: message.role,
			content: message.content,
			messageId: message.messageId,
		})),
		refreshed.map((message) => ({
			role: message.role,
			content: message.content,
			messageId: message.messageId,
		})),
	);
	assert.equal(refreshed[2]?.metadata?.segment_seq, 2);
	assert.equal(refreshed[2]?.metadata?.segment_is_active, true);
});

test('restoreStructuredMessages prefers content_parts, skips empty user content, and pairs tool results with their calls', () => {
	resetStructuredMessageIds();
	const records: ChatMessageRecord[] = [
		{
			message_id: 'msg-empty',
			chat_id: 'chat-1',
			role: 'user',
			content: '   ',
			metadata: {},
			variant_count: 1,
		},
		{
			message_id: 'msg-assistant',
			chat_id: 'chat-1',
			role: 'assistant',
			content: 'Fallback response',
			metadata: {},
			variant_count: 2,
			variant_position: 2,
			model_name: 'gpt-5.4',
			content_parts: [
				{ type: 'text', text: 'First part' },
				{ type: 'tool_use', id: 'tc-3', name: 'search', input: '{"q":"cli"}' },
				{
					type: 'tool_result',
					tool_use_id: 'tc-3',
					name: 'search',
					content: 'Found results',
					mcp_app: { resourceUri: 'ui://search/results', serverId: 'search-server' },
				},
			],
		},
	];

	const messages = restoreStructuredMessages(records);
	assert.equal(messages.length, 1);
	assert.equal(messages[0]?.variantCount, 2);
	assert.equal(messages[0]?.variantPosition, 2);
	assert.equal(messages[0]?.modelName, 'gpt-5.4');
	// Hydration mirrors live behavior: tool_result is collapsed into its tool_call.
	assert.equal(messages[0]?.contentParts.length, 2);
	assert.equal(messages[0]?.contentParts[0]?.type, 'text');
	assert.equal(messages[0]?.contentParts[1]?.type, 'tool_call');
	const tc = messages[0]?.contentParts[1];
	if (tc?.type === 'tool_call') {
		assert.equal(tc.state, 'completed');
		assert.equal(tc.output, 'Found results');
		assert.deepEqual(tc.mcpApp, {
			resourceUri: 'ui://search/results',
			serverId: 'search-server',
		});
	}
});

test('model request reset replaces only the active response and accepts an empty prefix', () => {
  const builder = new StructuredMessageBuilder();
  builder.applyEvent({ type: 'text_delta', text: 'Before tool' });
  builder.applyEvent({ type: 'tool_call', call_id: 't1', name: 'write_file', arguments: '{}' });
  builder.applyEvent({ type: 'tool_result', call_id: 't1', name: 'write_file', output: 'saved' });
  const before = structuredClone(builder.getMessages());
  builder.applyEvent({ type: 'reasoning_delta', text: 'discard reasoning' });
  builder.applyEvent({ type: 'text_delta', text: 'discard text' });
  builder.applyEvent({ type: 'model_request_reset', content: before[0].content, content_parts: before[0].contentParts });
  assert.deepEqual(builder.getMessages(), before);
  builder.applyEvent({ type: 'text_delta', text: 'Recovered' });
  assert.equal(builder.getMessages()[0].content, 'Before toolRecovered');
  builder.applyEvent({ type: 'model_request_reset', content: '', content_parts: [] });
  assert.equal(builder.getMessages()[0].content, '');
  assert.deepEqual(builder.getMessages()[0].contentParts, []);
});

test('request reset restores tool outputs from the runtime snapshot wire format', () => {
  const builder = new StructuredMessageBuilder();
  builder.applyEvent({ type: 'text_delta', text: 'discard' });
  builder.applyEvent({
    type: 'model_request_reset', content: 'Before tool', content_parts: [
      { type: 'text', content: 'Before tool' },
      { type: 'tool_call', id: 't1', name: 'write_file', args: '{}', state: 'completed' },
      { type: 'tool_result', id: 't1', name: 'write_file', output: { saved: true }, isError: false },
    ],
  });
  const tool = builder.getMessages()[0].contentParts.find(p => p.type === 'tool_call');
  assert.equal(tool?.type === 'tool_call' && tool.output, '{"saved":true}');
  assert.equal(builder.getMessages()[0].contentParts.length, 2);
});

test('model switch marker survives snapshot, history and duplicate delivery', () => {
 const builder = new StructuredMessageBuilder();
 builder.addUserMessage('hello');
 const event = {type:'status' as const, status:'model_switched', switch_id:'switch-1', from_model:'cairnly-coding', to_model:'cairnly-work', message:'Switched model to cairnly-work'};
 builder.applyEvent(event);
 builder.applyEvent(event);
 assert.equal(builder.getMessages().filter(m => m.id === 'switch-1').length, 1);
 assert.equal(builder.getMessages().find(m => m.id === 'switch-1')?.role, 'status');
 const reconnected = new StructuredMessageBuilder();
 reconnected.hydrateFromSnapshot({
   type: 'stream_snapshot', chat_id: 'chat-1', stream_id: 'stream-1',
   seq: 4, status: 'streaming', assistant_content: 'Resuming',
   assistant_parts: [{ type: 'text', content: 'Resuming' }],
   model_switches: [{ switch_id: event.switch_id, from_model: event.from_model,
     to_model: event.to_model, message: event.message }],
 });
 reconnected.applyEvent(event);
 assert.equal(reconnected.getMessages().filter(m => m.id === 'switch-1').length, 1);
 assert.equal(reconnected.getMessages().find(m => m.id === 'switch-1')?.content, event.message);
 const restored = restoreStructuredMessages([{message_id:'switch-1', chat_id:'chat-1', role:'status', content:event.message, metadata:{kind:'model_switch'}, variant_count:1}]);
 assert.equal(restored.length, 1);
 assert.equal(restored[0].content, event.message);
});

test('settleDanglingToolCalls aborts in-flight calls and keeps settled ones', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();

	builder.addUserMessage('Do two things');
	builder.applyEvent({ type: 'tool_call', call_id: 'tc-1', name: 'read_file', arguments: '' });
	builder.applyEvent({ type: 'tool_call_args_delta', call_id: 'tc-1', arguments: '{"path":"a.ts"}' });
	builder.applyEvent({ type: 'tool_result', call_id: 'tc-1', name: 'read_file', output: 'ok' });
	builder.applyEvent({ type: 'tool_call', call_id: 'tc-2', name: 'grep', arguments: '' });
	builder.applyEvent({ type: 'tool_call_args_delta', call_id: 'tc-2', arguments: '{"pattern":"x' });

	// The turn ends here (user stop / crash): tc-2 never gets a result.
	assert.equal(builder.settleDanglingToolCalls(), true);

	const parts = builder.getMessages().at(-1)?.contentParts ?? [];
	const states = parts.flatMap((p) => (p.type === 'tool_call' ? [[p.id, p.state]] : []));
	assert.deepEqual(states, [
		['tc-1', 'completed'],
		['tc-2', 'aborted'],
	]);

	// Nothing left to settle → no change, and the array reference stays stable.
	const before = builder.getMessages();
	assert.equal(builder.settleDanglingToolCalls(), false);
	assert.equal(builder.getMessages(), before);
});

test('StructuredMessageBuilder pairs tool results when rejoining a running turn from a snapshot', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();
	builder.addUserMessage('Run the checks');

	// The runtime's snapshot keeps each result beside its call; rejoining a
	// turn (reopen, renderer reload, reconnect) must not show calls twice.
	builder.hydrateFromSnapshot({
		type: 'stream_snapshot',
		chat_id: 'chat-1',
		stream_id: 'stream-1',
		seq: 7,
		status: 'streaming',
		assistant_content: '',
		assistant_parts: [
			{ type: 'tool_call', id: 'call-1', name: 'execute', args: '{"command":"git status"}', state: 'completed' },
			{ type: 'tool_result', id: 'call-1', name: 'execute', output: 'clean' },
			{ type: 'reasoning', content: 'Now the types.' },
			{ type: 'tool_call', id: 'call-2', name: 'mcp:query', args: '{}', state: 'completed' },
			{ type: 'tool_result', id: 'call-2', name: 'mcp:query', output: { rows: 2 }, isError: false },
			{ type: 'tool_call', id: 'call-3', name: 'execute', args: '{"command":"npx tsc"}', state: 'running' },
		],
	});

	const parts = builder.getMessages().at(-1)?.contentParts ?? [];
	assert.equal(parts.some((part) => part.type === 'tool_result'), false);
	assert.deepEqual(
		parts.map((part) => (part.type === 'tool_call' ? [part.id, part.state, part.output ?? null] : [part.type])),
		[
			['call-1', 'completed', 'clean'],
			['reasoning'],
			// A structured result reads as JSON, not "[object Object]".
			['call-2', 'completed', '{"rows":2}'],
			['call-3', 'running', null],
		],
	);

	// The call still running at the snapshot completes from the live stream.
	builder.applyEvent({ type: 'tool_result', call_id: 'call-3', name: 'execute', output: '0 errors' });
	const live = builder.getMessages().at(-1)?.contentParts ?? [];
	assert.equal(live.filter((part) => part.type === 'tool_result').length, 0);
	const call3 = live.find((part) => part.type === 'tool_call' && part.id === 'call-3');
	assert.equal(call3?.type === 'tool_call' ? call3.output : null, '0 errors');
});


test('restoreStructuredMessages keeps image-only user messages', () => {
	const messages = restoreStructuredMessages([
		{
			message_id: 'msg-user-image-only',
			chat_id: 'chat-1',
			role: 'user',
			content: '',
			content_parts: [{ type: 'image', url: 'https://example.com/image.png' }],
			metadata: {},
			variant_count: 1,
		},
	]);

	assert.equal(messages.length, 1);
	assert.equal(messages[0]?.role, 'user');
	assert.deepEqual(messages[0]?.contentParts, [
		{ type: 'image', url: 'https://example.com/image.png', mediaType: undefined, fileName: undefined },
	]);
});


test('restored message feedback stays available to Desktop actions', () => {
 const [message] = restoreStructuredMessages([{ message_id: 'rated', chat_id: 'chat-1',
  role: 'assistant', content: 'Done.', feedback: { rating: 'up' }, metadata: {}, variant_count: 1 }]);
 assert.deepEqual(message?.feedback, { rating: 'up' });
});

test('StructuredMessageBuilder records how a turn ended on its assistant message', () => {
	resetStructuredMessageIds();
	const stopped = new StructuredMessageBuilder();
	stopped.addUserMessage('Run the tests');
	stopped.setPendingAssistantId('assistant-pending');
	stopped.applyEvent({ type: 'text_delta', text: 'Now let me run the tests.' });
	stopped.applyEvent({ type: 'done', finish_reason: 'user_stopped' });
	assert.equal(stopped.getMessages().at(-1)?.finishReason, 'user_stopped');

	// The app stopped the turn (it shut down, or lost its sign-in).
	const interrupted = new StructuredMessageBuilder();
	interrupted.addUserMessage('Run the tests');
	interrupted.setPendingAssistantId('assistant-pending');
	interrupted.applyEvent({ type: 'done', finish_reason: 'interrupted' });
	assert.equal(interrupted.getMessages().at(-1)?.finishReason, 'interrupted');

	const failed = new StructuredMessageBuilder();
	failed.addUserMessage('Push the branch');
	failed.setPendingAssistantId('assistant-pending');
	failed.applyEvent({ type: 'text_delta', text: 'Pushing now.' });
	failed.applyEvent({ type: 'error', error: 'Push rejected', code: 'upstream_error' });
	const [, assistant, status] = failed.getMessages();
	assert.equal(assistant?.finishReason, 'error');
	assert.equal(assistant?.error, 'Push rejected');
	// The status row stays for consumers that render errors as rows.
	assert.equal(status?.role, 'status');
	assert.equal(status?.content, 'Push rejected');

	// A plain done (a finished turn) leaves the message as it was.
	const finished = new StructuredMessageBuilder();
	finished.setPendingAssistantId('assistant-pending');
	finished.applyEvent({ type: 'done' });
	assert.equal(finished.getMessages().at(-1)?.finishReason, undefined);
});

test('restored assistant records keep their finish reason and error', () => {
	resetStructuredMessageIds();
	const [message] = restoreStructuredMessages([{
		message_id: 'msg-a',
		chat_id: 'chat-1',
		role: 'assistant',
		content: 'Pushing now.',
		metadata: {},
		variant_count: 1,
		finish_reason: 'error',
		error: 'Push rejected',
	} as ChatMessageRecord]);
	assert.equal(message?.finishReason, 'error');
	assert.equal(message?.error, 'Push rejected');
});


test('StructuredMessageBuilder.stopTurn marks a streaming turn stopped as of the stop', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();
	builder.addUserMessage('Run the tests');
	builder.setPendingAssistantId('assistant-pending');
	builder.applyEvent({ type: 'text_delta', text: 'Running them now.' });

	const stopped = builder.stopTurn('2026-10-02T18:00:12.000Z');

	assert.equal(stopped?.id, 'assistant-pending');
	assert.equal(stopped?.finishReason, 'user_stopped');
	// Dated like the saved record, so the work header can say how long it ran.
	assert.equal(stopped?.createdAt, '2026-10-02T18:00:12.000Z');
	// A second Stop changes nothing: the turn already ended, at the first.
	assert.equal(builder.stopTurn('2026-10-02T19:00:00.000Z'), null);
	assert.equal(builder.getMessages().at(-1)?.createdAt, '2026-10-02T18:00:12.000Z');
});

test('a Stop after the answer was committed leaves the turn as it finished', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();
	builder.addUserMessage('Run the tests');
	builder.setPendingAssistantId('assistant-pending');
	builder.applyEvent({ type: 'text_delta', text: 'All tests pass.' });
	builder.applyEvent({
		type: 'committed_message',
		message: {
			message_id: 'msg-assistant-1',
			chat_id: 'chat-1',
			role: 'assistant',
			content: 'All tests pass.',
			metadata: {},
			variant_count: 1,
			finish_reason: 'stop',
		},
	});

	// The turn is still open (post-turn compaction, say) when Stop is pressed.
	assert.equal(builder.stopTurn(), null);
	assert.equal(builder.getMessages().at(-1)?.finishReason, 'stop');
});

test('a resumed turn streams on in its own message and commits in its place', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();
	builder.reset(restoreStructuredMessages([
		{ message_id: 'u1', chat_id: 'c', role: 'user', content: 'Run the tests', metadata: {}, variant_count: 1 },
		{
			message_id: 'a1', chat_id: 'c', role: 'assistant', content: 'Running them.', metadata: {},
			variant_count: 1, finish_reason: 'user_stopped',
			content_parts: [{ type: 'text', text: 'Running them.' }],
		},
	] as ChatMessageRecord[]));

	const reopened = builder.reopenAssistant('a1');

	const [user, assistant] = builder.getMessages();
	assert.deepEqual(reopened, { id: assistant?.id, messageId: 'a1' });
	assert.equal(assistant?.finishReason, undefined, 'it is running again');
	assert.equal(assistant?.messageId, undefined, 'its committed id comes back on commit');
	builder.applyEvent({ type: 'text_delta', text: ' All 41 pass.' });
	assert.equal(builder.getMessages().length, 2, 'no new user or assistant message');
	assert.match(builder.getMessages()[1]?.content ?? '', /All 41 pass\./);

	builder.applyEvent({
		type: 'committed_message',
		mode: 'continue',
		message: {
			message_id: 'a2', chat_id: 'c', role: 'assistant', content: 'Running them. All 41 pass.',
			metadata: {}, variant_count: 1, finish_reason: 'stop', paused_ms: 60000,
		},
		user_message: null,
	});
	const messages = builder.getMessages();
	assert.deepEqual(messages.map((message) => [message.role, message.messageId]), [['user', 'u1'], ['assistant', 'a2']]);
	assert.equal(messages[0], user, 'the user message is untouched');
	assert.equal(messages[1]?.finishReason, 'stop');
	assert.equal(messages[1]?.pausedMs, 60000);

	// A turn stopped live has only its local id; one that isn't here can't reopen.
	assert.equal(new StructuredMessageBuilder().reopenAssistant('missing'), null);
});

test('a stream joined for a resumed turn replaces the message it continues', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();
	builder.reset(restoreStructuredMessages([
		{ message_id: 'u1', chat_id: 'c', role: 'user', content: 'Run the tests', metadata: {}, variant_count: 1 },
		{
			message_id: 'a1', chat_id: 'c', role: 'assistant', content: 'Running them.', metadata: {},
			variant_count: 1, finish_reason: 'user_stopped', continued_by: 'r1',
		},
	] as ChatMessageRecord[]));

	builder.hydrateFromSnapshot({
		type: 'stream_snapshot', chat_id: 'c', stream_id: 's', seq: 3, status: 'streaming',
		assistant_content: 'Running them. All 41 pass.', assistant_parts: [],
		prompt_committed: true, user_message_id: 'r1',
	});

	const messages = builder.getMessages();
	assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant']);
	assert.equal(messages[1]?.content, 'Running them. All 41 pass.');

	// A stream for another prompt leaves a stopped message alone.
	const other = new StructuredMessageBuilder();
	other.reset(restoreStructuredMessages([
		{
			message_id: 'a1', chat_id: 'c', role: 'assistant', content: 'Running them.', metadata: {},
			variant_count: 1, finish_reason: 'user_stopped', continued_by: 'r1',
		},
	] as ChatMessageRecord[]));
	other.hydrateFromSnapshot({
		type: 'stream_snapshot', chat_id: 'c', stream_id: 's', seq: 1, status: 'streaming',
		assistant_content: 'Hello', assistant_parts: [], prompt_committed: true, user_message_id: 'u9',
	});
	assert.equal(other.getMessages().filter((message) => message.role === 'assistant').length, 2);
});

test('a reconnect snapshot updates the answer in progress under the same id', () => {
	resetStructuredMessageIds();
	const builder = new StructuredMessageBuilder();
	builder.applyEvent({ type: 'text_delta', text: 'The first half, ' });
	const live = builder.getMessages().at(-1)!;
	builder.hydrateFromSnapshot({ type: 'stream_snapshot', chat_id: 'chat-1', stream_id: 'stream-1', seq: 40,
		status: 'streaming', assistant_content: 'The first half, and what came while offline.',
		assistant_parts: [{ type: 'text', content: 'The first half, and what came while offline.' }] });
	const messages = builder.getMessages();
	assert.equal(messages.filter((m) => m.role === 'assistant').length, 1);
	assert.equal(messages.at(-1)?.id, live.id, 'same id, so the screen updates the message rather than remounting it');
	assert.equal(messages.at(-1)?.content, 'The first half, and what came while offline.');
	builder.applyEvent({ type: 'text_delta', text: ' More.' });
	assert.equal(builder.getMessages().at(-1)?.id, live.id, 'later deltas keep going into it');
});

test('an external agent\'s handoff is on its reply from the start of the turn', () => {
 const builder = new StructuredMessageBuilder();
 builder.addUserMessage('hello');
 const handoff = { messages: 4, omitted: 0, from: ['Cairnly'] };
 builder.applyEvent({ type: 'status', status: 'context_handed_over', handoff });
 builder.applyEvent({ type: 'text_delta', text: 'Hi' });
 const replies = builder.getMessages().filter(m => m.role === 'assistant');
 assert.equal(replies.length, 1);
 assert.equal(replies[0].content, 'Hi');
 assert.deepEqual((replies[0].metadata?.execution as { handoff?: unknown })?.handoff, handoff);
});
