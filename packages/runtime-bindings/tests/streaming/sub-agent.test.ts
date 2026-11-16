import test from 'node:test';
import assert from 'node:assert/strict';

import {
	applySubAgentEventToTasks,
	applySubAgentSnapshots,
	findSubAgentTaskForToolCall,
	formatSubAgentEventLine,
	formatSubAgentTaskPreviewLines,
	isTerminalSubAgentStatus,
	mergeSubAgentSnapshot,
	settleDanglingSubAgentTasks,
	type SubAgentTaskMap,
} from '../../src/chat/sub-agent.js';

test('sub-agent reducer accumulates delegated task stream state', () => {
	let tasks = applySubAgentEventToTasks({}, {
		type: 'sub_agent_event',
		task_id: 'task-1',
		parent_tool_call_id: 'tc-parent',
		kind: 'task_started',
		description: 'Inspect auth flow',
		subagent_type: 'debugger',
	}, 1000);
	tasks = applySubAgentEventToTasks(tasks, {
		type: 'sub_agent_event',
		task_id: 'task-1',
		kind: 'text_delta',
		text: 'Found the issue.',
	}, 1001);
	tasks = applySubAgentEventToTasks(tasks, {
		type: 'sub_agent_event',
		task_id: 'task-1',
		kind: 'tool_call_start',
		tool_call_id: 'tc-1',
		tool_name: 'read_file',
		args: '{"path":"src/auth.ts"}',
	}, 1002);
	tasks = applySubAgentEventToTasks(tasks, {
		type: 'sub_agent_event',
		task_id: 'task-1',
		kind: 'tool_result',
		tool_call_id: 'tc-1',
		result: 'ok',
		is_error: false,
	}, 1003);
	tasks = applySubAgentEventToTasks(tasks, {
		type: 'sub_agent_event',
		task_id: 'task-1',
		kind: 'task_completed',
		output: 'Patch auth guard.',
	}, 1004);

	const task = tasks['task-1'];
	assert.ok(task);
	assert.equal(task.parentToolCallId, 'tc-parent');
	assert.equal(task.subagentType, 'debugger');
	assert.equal(task.status, 'completed');
	assert.equal(task.text, 'Found the issue.');
	assert.equal(task.output, 'Patch auth guard.');
	assert.deepEqual(task.toolCalls, [
		{
			toolCallId: 'tc-1',
			name: 'read_file',
			args: '{"path":"src/auth.ts"}',
			result: 'ok',
			isError: false,
			state: 'completed',
		},
	]);
	assert.equal(findSubAgentTaskForToolCall(tasks, 'tc-parent'), task);
	assert.deepEqual(formatSubAgentTaskPreviewLines(task), [
		'Delegated task [completed]',
		'Inspect auth flow',
		'Patch auth guard.',
		'1/1 delegated tool calls completed',
	]);
});

test('sub-agent event formatter keeps visible wording mode-era friendly', () => {
	assert.equal(
		formatSubAgentEventLine({
			type: 'sub_agent_event',
			task_id: 'task-1',
			kind: 'task_started',
			description: 'Check logs',
		}),
		'Delegated task started: Check logs.',
	);
	assert.equal(
		formatSubAgentEventLine({
			type: 'sub_agent_event',
			task_id: 'task-1',
			kind: 'thinking_delta',
			text: 'Working',
		}),
		null,
	);
});

test('child retries discard partial text while retaining tools and waiting states', () => {
    let tasks: SubAgentTaskMap = {};
    const event = (kind: string, payload: Record<string, unknown> = {}) => {
        tasks = applySubAgentEventToTasks(tasks, { task_id: 'child', kind, ...payload });
    };
    event('task_started');
    event('text_delta', { text: 'Completed step. ' });
    event('tool_call_start', { tool_call_id: 'command', tool_name: 'execute', args: '{}' });
    event('tool_result', { tool_call_id: 'command', result: 'command finished' });
    event('request_started');
    event('text_delta', { text: 'Incomplete reply' });
    event('thinking_delta', { text: 'Incomplete reasoning' });
    event('request_rollback');
    event('task_status', { status: 'waiting_for_connection', message: 'Waiting for network…' });
    assert.equal(tasks.child?.status, 'waiting_for_connection');
    assert.equal(tasks.child?.text, 'Completed step. ');
    assert.equal(tasks.child?.thinking, '');
    event('tool_call_start', { tool_call_id: 'command', tool_name: 'execute', args: '{}' });
    assert.equal(tasks.child?.toolCalls.length, 1);
    assert.equal(tasks.child?.toolCalls[0]?.result, 'command finished');
    event('request_started');
    event('text_delta', { text: 'Recovered reply' });
    event('task_completed', { output: 'done' });
    assert.equal(tasks.child?.status, 'completed');
    assert.equal(tasks.child?.retryAttempt, undefined);
    assert.equal(tasks.child?.text, 'Completed step. Recovered reply');
});

test('transport retry counters last only while the child is retrying', () => {
	let tasks: SubAgentTaskMap = {};
	const event = (kind: string, payload: Record<string, unknown> = {}) => {
		tasks = applySubAgentEventToTasks(tasks, { task_id: 'child', kind, ...payload });
	};
	event('task_started');
	event('task_status', { status: 'retrying', message: 'Retrying 2/4…', retry_attempt: 2, max_retries: 4 });
	assert.equal(tasks.child?.status, 'retrying');
	assert.equal(tasks.child?.retryAttempt, 2);
	assert.equal(tasks.child?.maxRetries, 4);
	event('task_status', { status: 'running' });
	assert.equal(tasks.child?.retryAttempt, undefined);
	event('task_status', { status: 'retrying', retry_attempt: 3, max_retries: 4 });
	const settled = settleDanglingSubAgentTasks(tasks, 2000);
	assert.equal(settled.child?.status, 'aborted');
	assert.equal(settled.child?.retryAttempt, undefined);
	assert.equal(settled.child?.maxRetries, undefined);
});

test('sub-agent reducer matches the runtime snapshot reducer', () => {
	// Mirrors sdk/tests/test_stream_session.py.
	let tasks: SubAgentTaskMap = {};
	const event = (kind: string, payload: Record<string, unknown> = {}) => {
		tasks = applySubAgentEventToTasks(tasks, { task_id: 'child', kind, ...payload });
	};
	event('text_delta', { text: 'early' });
	event('task_started', { description: 'Read', parent_tool_call_id: 'parent-call' });
	event('tool_call_start', { tool_call_id: 'read', tool_name: 'read_file', args: '{"path":"a"}' });
	event('tool_call_start', { tool_call_id: 'read' });
	event('tool_call_args_delta', { tool_call_id: 'late', tool_name: 'grep', args: '{"q"' });
	assert.equal(tasks.child?.parentToolCallId, 'parent-call');
	assert.deepEqual(
		tasks.child?.toolCalls.map((call) => [call.toolCallId, call.name, call.args]),
		[['read', 'read_file', '{"path":"a"}'], ['late', 'grep', '{"q"']],
	);
});

test('a stream snapshot keeps tasks from earlier turns', () => {
	let tasks: SubAgentTaskMap = {};
	tasks = applySubAgentEventToTasks(tasks, { task_id: 'turn-1', kind: 'task_completed', output: 'one' }, 1);
	tasks = applySubAgentEventToTasks(tasks, { task_id: 'turn-2', kind: 'task_started' }, 2);
	const snapshot = applySubAgentEventToTasks({}, { task_id: 'turn-2', kind: 'task_completed', output: 'two' }, 3);
	const merged = mergeSubAgentSnapshot(tasks, snapshot);
	assert.deepEqual(Object.keys(merged).sort(), ['turn-1', 'turn-2']);
	assert.equal(merged['turn-2']?.status, 'completed');
	assert.equal(mergeSubAgentSnapshot(merged, {}), merged);
	assert.equal(mergeSubAgentSnapshot(tasks, undefined), tasks);
});

test('a snapshot of a newer stream settles tasks its predecessor left active', () => {
	// The client missed turn 1's terminal events and reconnected into turn 2.
	let tasks: SubAgentTaskMap = {};
	tasks = applySubAgentEventToTasks(tasks, { task_id: 'history', kind: 'task_completed', output: 'done' }, 1);
	tasks = applySubAgentEventToTasks(tasks, { task_id: 'missed', kind: 'task_started' }, 2);
	tasks = applySubAgentEventToTasks(tasks, { task_id: 'missed', kind: 'task_status', status: 'waiting_for_connection' }, 3);
	const snapshot = applySubAgentEventToTasks({}, { task_id: 'live', kind: 'task_started' }, 4);
	const merged = mergeSubAgentSnapshot(tasks, snapshot, 5);
	assert.equal(merged.history?.status, 'completed');
	assert.equal(merged.history?.completedAt, 1);
	assert.equal(merged.missed?.status, 'aborted');
	assert.equal(merged.missed?.completedAt, 5);
	assert.equal(merged.live?.status, 'running');
	assert.equal(mergeSubAgentSnapshot(tasks, {}, 5).missed?.status, 'aborted');
});

test('isTerminalSubAgentStatus covers every settled status', () => {
	assert.deepEqual(
		(['running', 'waiting_for_connection', 'retrying', 'compacting', 'awaiting_parent', 'completed', 'error', 'aborted'] as const)
			.filter(isTerminalSubAgentStatus),
		['completed', 'error', 'aborted'],
	);
});

test('settleDanglingSubAgentTasks aborts running tasks and started calls', () => {
	let tasks: SubAgentTaskMap = {};
	tasks = applySubAgentEventToTasks(tasks, {
		task_id: 't1', kind: 'task_started', subagent_type: 'general-purpose', description: 'scan',
	}, 1000);
	tasks = applySubAgentEventToTasks(tasks, {
		task_id: 't1', kind: 'tool_call_start', tool_call_id: 'c1', tool_name: 'read_file', args: '{}',
	}, 1001);
	tasks = applySubAgentEventToTasks(tasks, {
		task_id: 't2', kind: 'task_started', subagent_type: 'general-purpose', description: 'done one',
	}, 1002);
	tasks = applySubAgentEventToTasks(tasks, { task_id: 't2', kind: 'task_completed', output: 'ok' }, 1003);

	const settled = settleDanglingSubAgentTasks(tasks, 2000);
	assert.equal(settled['t1']?.status, 'aborted');
	assert.equal(settled['t1']?.completedAt, 2000);
	assert.equal(settled['t1']?.toolCalls[0]?.state, 'aborted');
	// Already-settled tasks are untouched.
	assert.equal(settled['t2']?.status, 'completed');
	// Idempotent: a second settle returns the same reference.
	assert.equal(settleDanglingSubAgentTasks(settled, 3000), settled);
});

test('a waited-for child counts down to its handoff on this client\'s clock', () => {
	const started = applySubAgentEventToTasks({}, {
		type: 'sub_agent_event', task_id: 'child', parent_tool_call_id: 'task-call', kind: 'task_started',
		description: 'Review the change',
	}, 1_000);
	const waiting = applySubAgentEventToTasks(started, {
		type: 'sub_agent_event', task_id: 'child', kind: 'foreground', can_background: true,
		background_in: 60, background_at: 9_999_999_999,
	}, 5_000);
	assert.deepEqual(waiting.child.foreground, { canBackground: true, backgroundAt: 65_000 });

	const handedOff = applySubAgentEventToTasks(waiting, {
		type: 'sub_agent_event', task_id: 'child', kind: 'handed_off', reason: 'background',
	}, 6_000);
	assert.equal(handedOff.child.foreground, undefined);
	assert.equal(handedOff.child.handedOff, true);
	assert.equal(handedOff.child.status, 'running');
});

test('a child that finishes while waited for no longer offers a handoff', () => {
	for (const kind of ['task_completed', 'task_error', 'task_aborted'] as const) {
		let tasks = applySubAgentEventToTasks({}, {
			type: 'sub_agent_event', task_id: 'child', kind: 'foreground', can_background: true, background_in: 60,
		});
		tasks = applySubAgentEventToTasks(tasks, { type: 'sub_agent_event', task_id: 'child', kind });
		assert.equal(tasks.child.foreground, undefined, kind);
		assert.notEqual(tasks.child.handedOff, true, kind);
	}
});

test('a reload learns that a running child was handed off from its activity snapshot', () => {
	const tasks = applySubAgentSnapshots({}, [{
		task_id: 'child', kind: 'subagent', subagent_type: 'general-purpose', description: 'Review the change',
		status: 'running', running: true, detached: true, can_stop: true, exit_code: null,
		activity: {
			taskId: 'child', parentToolCallId: 'task-call', depth: 1, subagentType: 'general-purpose',
			description: 'Review the change', status: 'running', text: '', thinking: '', toolCalls: [],
			startedAt: 1_000, handedOff: true,
		},
	} as never]);
	assert.equal(tasks.child.handedOff, true);
	assert.equal(tasks.child.parentToolCallId, 'task-call');
	assert.equal(tasks.child.canStop, true);
});
