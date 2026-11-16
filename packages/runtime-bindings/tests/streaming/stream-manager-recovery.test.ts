import test from 'node:test';
import assert from 'node:assert/strict';

import {
	ChatStreamManager,
	type ChatStreamState,
} from '../../src/streaming-core/stream-manager.js';
import type { ChatEventHandler } from '../../src/streaming-core/socket.js';
import type { ComposerPreferences } from '../../src/core/types.js';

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
test('ChatStreamManager restores a child waiting for connection after reload', () => {
    const manager = new ChatStreamManager();
    const task = { taskId: 'child', parentToolCallId: 'parent', depth: 1,
        subagentType: 'researcher', description: 'Read file', status: 'waiting_for_connection',
        text: 'Completed step', thinking: '', toolCalls: [{ toolCallId: 'read', name: 'read_file', args: '{}', result: 'contents', state: 'completed' }], startedAt: 1000 };
    (manager as any).applySnapshot('chat', { type: 'stream_snapshot', chat_id: 'chat', stream_id: 'stream', seq: 12,
        status: 'streaming', assistant_content: '', assistant_parts: [], sub_agent_tasks: { child: task } });
    assert.deepEqual(manager.getState('chat').subAgentTasks.child, task);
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

test('ChatStreamManager restores a missed prompt_started event from a snapshot once', () => {
	const manager = new ChatStreamManager();
	const snapshot = {
		type: 'stream_snapshot',
		chat_id: 'chat-resume-queue',
		stream_id: 'stream-2',
		seq: 2,
		status: 'streaming',
		assistant_content: 'partial',
		assistant_parts: [],
		active_queue_item: {
			queue_id: 'queue-resume-1',
			chat_id: 'chat-resume-queue',
			prompt: 'queued prompt',
			mode: 'append',
			image_urls: [],
			created_at: new Date().toISOString(),
			position: 0,
			state: 'starting',
			user_message_id: 'msg-queued-resume',
		},
	};

	(manager as any).applySnapshot('chat-resume-queue', snapshot);
	(manager as any).applySnapshot('chat-resume-queue', snapshot);

	const users = manager.getState('chat-resume-queue').messages.filter(
		(message) => message.role === 'user',
	);
	assert.equal(users.length, 1);
	assert.equal(users[0]?.messageId, 'msg-queued-resume');
});
test('idle chat applies out-of-band events via the ambient handler', async () => {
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

	// Out-of-band prompt queue update.
	dispatch('prompt_queue_updated', {
		chat_id: 'chat-ambient',
		queued_prompts: [{ queue_id: 'q1', prompt: 'queued' }],
	});
	state = manager.getState('chat-ambient');
	assert.equal(state.queuedPrompts.length, 1);

	// Closing the chat detaches the ambient handler.
	let detached = 0;
	(manager as any).socket.offChatEvent = () => {
		detached += 1;
	};
	manager.closeChat('chat-ambient');
	assert.ok(detached >= 1, 'closeChat must detach the ambient handler');
});
// The desktop bundles this stream layer, so a turn that ends mid-call must
// settle its tool calls and sub-agents (see stream-manager.test.ts).

function toolCallStates(manager: ChatStreamManager, chatId: string): Record<string, string> {
	const states: Record<string, string> = {};
	for (const message of manager.getState(chatId).messages) {
		for (const part of message.contentParts) {
			if (part.type === 'tool_call') states[part.id] = part.state;
		}
	}
	return states;
}

test('a turn that ends mid-call settles its tool calls and sub-agents', async () => {
	const manager = new ChatStreamManager();
	const handlers = attachFakeSocket(manager);
	await manager.send('chat-stop', 'do work', COMPOSER_PREFS);
	const dispatch = handlers.get('chat-stop')!;
	dispatch('tool_call', { chat_id: 'chat-stop', stream_id: 'stream-1', call_id: 'call-1', name: 'write_file', arguments: '{"path":"a.ts"}' });
	dispatch('sub_agent_event', { chat_id: 'chat-stop', stream_id: 'stream-1', task_id: 't1', kind: 'task_started', description: 'scan' });
	dispatch('sub_agent_event', { chat_id: 'chat-stop', stream_id: 'stream-1', task_id: 't1', kind: 'tool_call_start', tool_call_id: 'c1', tool_name: 'grep' });
	assert.equal(toolCallStates(manager, 'chat-stop')['call-1'], 'started');
	assert.equal(manager.getState('chat-stop').subAgentTasks['t1']?.status, 'running');

	dispatch('done', { chat_id: 'chat-stop', stream_id: 'stream-1' });
	const state = manager.getState('chat-stop');
	assert.equal(toolCallStates(manager, 'chat-stop')['call-1'], 'aborted');
	assert.equal(state.subAgentTasks['t1']?.status, 'aborted');
	assert.equal(state.subAgentTasks['t1']?.toolCalls[0]?.state, 'aborted');
	assert.equal(typeof state.subAgentTasks['t1']?.completedAt, 'number');
});
// After an offline Stop and reconnect, the rejoin snapshot can leave the stopped
// stream's id on an idle chat, and resume_stream for it is still in flight when
// the user sends the next prompt. Its late "completed" answer is about the old
// turn: it must not mark the new prompt's turn done before that turn has run.
test('a resume answer for the stopped stream does not end a prompt sent while it was in flight', async () => {
	const manager = new ChatStreamManager();
	attachFakeSocket(manager);
	let answerResume!: (ack: { status: 'completed'; snapshot: Record<string, unknown> }) => void;
	const internals = manager as unknown as {
		socket: Record<string, unknown>;
		patchState(chatId: string, patch: Partial<ChatStreamState>): void;
	};
	const socket = internals.socket;
	socket.resumeStream = () => new Promise((resolve) => { answerResume = resolve; });
	socket.sendPrompt = async (chatId: string, prompt: string, opts?: { submission_id?: string }) => ({
		accepted: true,
		disposition: 'queued',
		submission_id: opts?.submission_id,
		queue_item: {
			queue_id: 'queue-next', chat_id: chatId, submission_id: opts?.submission_id, prompt, mode: 'append',
			extra_tool_server_ids: [], image_urls: [], created_at: '2026-10-22T00:00:00Z', position: 1,
		},
	});
	internals.patchState('chat', { status: 'idle', activeStreamId: 'stream-stopped', queueHeld: true });

	const resuming = manager.resumeStream('chat');
	assert.equal(await manager.send('chat', 'After Stop', COMPOSER_PREFS), true);
	answerResume({ status: 'completed', snapshot: {
		type: 'stream_snapshot', chat_id: 'chat', stream_id: 'stream-stopped', seq: 3,
		status: 'done', assistant_content: 'Partial response.', assistant_parts: [],
	} });
	await resuming;

	assert.notEqual(manager.getState('chat').status, 'done', 'the stopped stream must not finish the new prompt');
});
