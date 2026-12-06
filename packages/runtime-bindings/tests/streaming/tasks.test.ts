import assert from 'node:assert/strict';
import test from 'node:test';
import * as structured from '../../src/chat/structured.js';
import * as subagents from '../../src/chat/sub-agent.js';
import * as approvals from '../../src/chat/approval.js';

test('child command elicitation exposes the existing approval controls with one-call consent', () => {
  const request = { kind: 'elicitation', request_id: 'child-approval', payload: {
    elicitation_id: 'child-approval', server_alias: 'subagents', runtime_source: 'subagent', requested_schema: {
      properties: { approved: { type: 'boolean' } },
      'x-cairnly-subagent-approval': { tool_call_id: 'child-exec', tool_name: 'execute', args: { command: 'npm test' } },
    },
  } };
  assert.deepEqual((approvals as any).subagentCommandApproval(request), {
    request_id: 'child-approval', response_transport: 'elicitation',
    tool_calls: [{ tool_call_id: 'child-exec', tool_name: 'execute', args: { command: 'npm test' } }],
  });
  assert.equal((approvals as any).subagentCommandApproval({ ...request, payload: { ...request.payload, server_alias: 'external-server' } }), null);
  assert.equal((approvals as any).subagentCommandApproval({ ...request, payload: { ...request.payload, requested_schema: {} } }), null);
});

test('recovery and parent-question states keep subagents in the active tasks group', () => {
  for (const status of ['waiting_for_connection', 'retrying', 'compacting', 'awaiting_parent']) {
    const [task] = (structured as any).getChatTasks([], [{ taskId: 'child', status, startedAt: 1, description: 'Review' }], []);
    assert.equal((structured as any).isActiveTask(task), true, status);
  }
});

test('registry activity restores commands and retry progress after the parent stream has ended', () => {
  const activity = { taskId: 'child', description: 'Run tests', status: 'retrying' as const, parentToolCallId: 'delegate',
    depth: 1, subagentType: 'general-purpose', text: 'Working', thinking: '', startedAt: 1,
    retryAttempt: 2, maxRetries: 3, toolCalls: [{ toolCallId: 'exec', name: 'execute', args: '{}', state: 'completed' as const, result: 'tests passed' }] };
  const running = subagents.applySubAgentSnapshots({}, [{ task_id: 'child', status: 'running', running: true, activity }]);
  assert.equal(running.child.status, 'retrying');
  assert.equal(running.child.retryAttempt, 2);
  assert.equal(running.child.toolCalls[0].result, 'tests passed');
  const recovered = subagents.applySubAgentSnapshots(running, [{ task_id: 'child', status: 'running', running: true,
    activity: { ...activity, status: 'running', retryAttempt: undefined, maxRetries: undefined } }]);
  assert.equal(recovered.child.retryAttempt, undefined);
});

test('resident async task snapshots keep a running child alive across parent completion', () => {
  const tasks = (subagents as any).applySubAgentSnapshots({}, [{ task_id: 'child', description: 'Review the changes',
    status: 'running', running: true, started_at: 10, subagent_type: 'general-purpose', can_stop: true }]);
  assert.equal(tasks.child.startedAt, 10000);
  assert.equal(tasks.child.canStop, true);
  assert.equal(subagents.settleDanglingSubAgentTasks(tasks).child.status, 'running');
  const finished = (subagents as any).applySubAgentSnapshots(tasks, [{ task_id: 'child', status: 'completed', running: false,
    started_at: 10, completed_at: 20, result: 'Review complete', can_stop: false }]);
  assert.equal(finished.child.status, 'completed');
  assert.equal(finished.child.completedAt, 20000);
  assert.equal(finished.child.output, 'Review complete');
});

test('a combined task list keeps one task per ID and joins monitoring with its task', () => {
  const shell = { shell_id: 'bg_1', command: 'npm test', description: 'Run regression tests', running: true,
    exit_code: null, started_at: 1, output: '' };
  const child = { taskId: 'child-one', description: 'Review the changes', status: 'error', parentToolCallId: 'call-one',
    depth: 1, subagentType: 'general-purpose', text: '', thinking: '', toolCalls: [], startedAt: 2, error: 'Failed' };
  const monitor = { task_id: 'bg_1', kind: 'shell', label: 'Wait for regression results', listening: true, status: 'running', on: ['exit'] };
  const tasks = (structured as any).getChatTasks([shell], [child], [monitor]);
  assert.equal(tasks.length, 2);
  assert.equal(tasks.find((task: any) => task.taskId === 'bg_1').description, 'Run regression tests');
  assert.equal(tasks.find((task: any) => task.taskId === 'bg_1').monitored, true);
  assert.equal(tasks.find((task: any) => task.taskId === 'child-one').status, 'failed');
});

test('pending task notifications remain actionable when the original task is no longer available', () => {
  const monitor = { task_id: 'old-task', kind: 'shell', label: 'Run the previous build', listening: false,
    status: 'completed', on: ['exit'], pending_event: 'exit', summary: 'Build completed' };
  const tasks = (structured as any).getChatTasks([], [], [monitor]);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].description, 'Run the previous build');
  assert.equal(tasks[0].monitored, true);
  assert.equal((structured as any).isActiveTask(tasks[0]), true);
  assert.equal(tasks[0].shell, undefined);
});

test('bounded registry previews do not replace complete streamed subagent results', () => {
  const result = 'Complete result '.repeat(500);
  const error = 'Detailed failure '.repeat(500);
  const current = subagents.applySubAgentEventToTasks({}, {
    task_id: 'child', kind: 'task_completed', output: result,
  });
  const snapshot = { task_id: 'child', status: 'completed', running: false, result: result.slice(0, 4000) };
  assert.equal(subagents.applySubAgentSnapshots(current, [snapshot]).child.output, result);
  const failed = subagents.applySubAgentEventToTasks(current, {
    task_id: 'child', kind: 'task_error', error,
  });
  assert.equal(subagents.applySubAgentSnapshots(failed, [
    { ...snapshot, status: 'failed', error: error.slice(0, 4000) },
  ]).child.error, error);
  assert.equal(subagents.applySubAgentSnapshots({}, [snapshot]).child.output, snapshot.result,
    'A cold reload still uses the available registry preview');
  // Detached children also carry a bounded activity record with the result.
  const activity = { taskId: 'child', status: 'completed' as const, parentToolCallId: null, depth: 1,
    subagentType: 'general-purpose', description: '', text: '', thinking: '', toolCalls: [], startedAt: 1,
    output: result.slice(0, 4000) };
  assert.equal(subagents.applySubAgentSnapshots(current, [{ ...snapshot, activity }]).child.output, result);
});

test('a stopped child settles the command it was running when it was cancelled', () => {
  const activity = { taskId: 'child', description: 'Run tests', status: 'running' as const, parentToolCallId: 'delegate',
    depth: 1, subagentType: 'general-purpose', text: '', thinking: '', startedAt: 1,
    toolCalls: [
      { toolCallId: 'read', name: 'read_file', args: '{}', state: 'completed' as const, result: 'ok' },
      { toolCallId: 'exec', name: 'execute', args: '{"command":"npm test"}', state: 'started' as const },
    ] };
  // Stopped after the parent finished: only registry snapshots describe it.
  const running = subagents.applySubAgentSnapshots({}, [{ task_id: 'child', status: 'running', running: true, activity }]);
  assert.equal(running.child.toolCalls[1].state, 'started');
  const stopped = subagents.applySubAgentSnapshots(running, [{ task_id: 'child', status: 'cancelled', running: false,
    activity: { ...activity, status: 'aborted' as const } }]);
  assert.equal(stopped.child.status, 'aborted');
  assert.deepEqual(stopped.child.toolCalls.map(call => call.state), ['completed', 'aborted']);

  // Stopped during an open parent turn: live events, then the same snapshot.
  let live = subagents.applySubAgentEventToTasks({}, { task_id: 'child', kind: 'tool_call_start', tool_call_id: 'exec', tool_name: 'execute' });
  live = subagents.applySubAgentEventToTasks(live, { task_id: 'child', kind: 'task_aborted' });
  const reconciled = subagents.applySubAgentSnapshots(live, [{ task_id: 'child', status: 'cancelled', running: false }]);
  assert.equal(reconciled.child.toolCalls[0].state, 'aborted');
});

test('a running turn child keeps its live transcript when a registry snapshot arrives', () => {
  let live = subagents.applySubAgentEventToTasks({}, { task_id: 'child', kind: 'task_started', description: 'Review' });
  live = subagents.applySubAgentEventToTasks(live, { task_id: 'child', kind: 'text_delta', text: 'Hello' });
  // The runtime's activity already includes " world", still queued on the turn stream.
  const activity = { ...live.child, text: 'Hello world' };
  const polled = subagents.applySubAgentSnapshots(live, [{ task_id: 'child', status: 'running', running: true,
    detached: false, can_stop: true, activity }]);
  assert.equal(polled.child.text, 'Hello');
  assert.equal(polled.child.canStop, true);
  const delivered = subagents.applySubAgentEventToTasks(polled, { task_id: 'child', kind: 'text_delta', text: ' world' });
  assert.equal(delivered.child.text, 'Hello world', 'Each streamed chunk appears once');
  // A reload has no live copy yet, so the snapshot restores the child.
  assert.equal(subagents.applySubAgentSnapshots({}, [{ task_id: 'child', status: 'running', running: true,
    detached: false, activity }]).child.text, 'Hello world');
});

test('turn end settles the turn\'s own children but not detached or monitored ones', () => {
  const snapshot = (task_id: string, detached: boolean) => ({ task_id, status: 'running', running: true, detached });
  const tasks = subagents.applySubAgentSnapshots({}, [snapshot('owned', false), snapshot('detached', true), snapshot('monitored', false)]);
  const settled = subagents.settleDanglingSubAgentTasks(tasks, 5, new Set(['monitored']));
  assert.equal(settled.owned.status, 'aborted');
  assert.equal(settled.detached.status, 'running');
  assert.equal(settled.monitored.status, 'running', 'A monitored child detaches as its turn ends');
});

test('a detached child that disappears from the registry settles its running command', () => {
  const activity = { taskId: 'child', description: 'Run tests', status: 'running' as const, parentToolCallId: 'delegate',
    depth: 1, subagentType: 'general-purpose', text: '', thinking: '', startedAt: 1,
    toolCalls: [{ toolCallId: 'exec', name: 'execute', args: '{}', state: 'started' as const }] };
  const running = subagents.applySubAgentSnapshots({}, [{ task_id: 'child', status: 'running', running: true, activity }]);
  // A replaced backend starts with an empty registry.
  const gone = subagents.settleDanglingSubAgentTasks(subagents.applySubAgentSnapshots(running, []));
  assert.equal(gone.child.status, 'aborted');
  assert.equal(gone.child.toolCalls[0].state, 'aborted');
});

test('work a Runtime restart interrupted is listed apart from live work that reuses its shell ID', () => {
  const lost = { task_id: 'bg_1', kind: 'shell', tool_call_id: 'call-old', label: 'npm run build',
    reason: 'crash', pid: 4242, still_running: true, started_at: 1, ended_at: 5 };
  const live = { shell_id: 'bg_1', tool_call_id: 'call-new', command: 'npm test', running: true, exit_code: null, started_at: 9, output: '' };
  const tasks = (structured as any).getChatTasks([live], [], [], [lost]);
  assert.deepEqual(tasks.map((task: any) => [task.taskId, task.status]), [['bg_1', 'interrupted'], ['bg_1', 'running']]);
  const [interrupted] = tasks;
  assert.equal(interrupted.description, 'npm run build');
  assert.equal(interrupted.interrupted.pid, 4242);
  assert.equal(interrupted.startedAt, 1000);
  assert.equal((structured as any).isActiveTask(interrupted), false, 'it is history, not running work');
});

test('a child a restart ended reads as interrupted, not as cancelled, in a window open across it', () => {
  const lost = { task_id: 'child', kind: 'subagent', tool_call_id: 'call-task', label: 'Review the changes',
    reason: 'shutdown', still_running: false, started_at: 1, ended_at: 5 };
  // The open window settled the vanished child as aborted.
  const child = { taskId: 'child', description: 'Review the changes', status: 'aborted', parentToolCallId: 'call-task',
    depth: 1, subagentType: 'general-purpose', text: '', thinking: '', toolCalls: [], startedAt: 1000 };
  const tasks = (structured as any).getChatTasks([], [child], [], [lost]);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, 'interrupted');
  assert.equal(tasks[0].subagent, child, 'its transcript stays available');
  assert.equal(tasks[0].interrupted.reason, 'shutdown');
  // A child the user stopped has no restart record and stays cancelled.
  assert.equal((structured as any).getChatTasks([], [{ ...child, parentToolCallId: 'other' }], [], [lost])
    .find((task: any) => task.kind === 'subagent' && task.subagent)?.status, 'cancelled');
});

test('the subagent card follows the subagent tool and the task tool of older chats', () => {
  assert.equal(subagents.isSubagentToolName('subagent'), true);
  assert.equal(subagents.isSubagentToolName('task'), true, 'chats from before the rename');
  assert.equal(subagents.isSubagentToolName('task_listen'), false);
  assert.equal(subagents.isSubagentToolName('check_subagent'), false);
});
