import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { coordinatorChatIds, assignmentStatus } from '../src/renderer/src/features/manager/coordinator-assignment-data.ts';

const { render } = createRequire(import.meta.url)('./fixtures/coordinator-assignments-harness.cjs');

test('assignment links in published user messages retain the compact worker list', () => {
  const message = '[Review](cairnly://workspace/ws_a/chat/chat_a)';
  const shown = { type: 'tool_call' as const, id: 'display', name: 'show_user_message',
    args: JSON.stringify({ message }), state: 'completed' as const,
    output: JSON.stringify({ kind: 'manager_user_message', message }) };
  assert.deepEqual(coordinatorChatIds([shown], ''), ['chat_a']);
  assert.deepEqual(coordinatorChatIds([{ ...shown, state: 'error', isError: true }], ''), []);
});

test('assignment references come from linked chats and successful management targets, not arbitrary tool evidence', () => {
  assert.deepEqual(coordinatorChatIds([
    { type: 'text', content: '[Review](cairnly://workspace/ws_a/chat/chat_a)' },
    { type: 'tool_call', id: 'a', name: 'manager_send_message', args: '{"chat_id":"chat_b"}', state: 'completed' },
    { type: 'tool_call', id: 'b', name: 'manager_create_chat', args: '{}', state: 'completed', output: '{"chat_id":"chat_c"}' },
    { type: 'tool_call', id: 'c', name: 'manager_send_message', args: '{"chat_id":"chat_bad"}', state: 'error' },
    { type: 'tool_call', id: 'd', name: 'manager_search_chats', args: '{}', state: 'completed', output: '{"chat_id":"unrelated"}' },
    { type: 'text', content: '[Again](cairnly://workspace/ws_a/chat/chat_a) [bad](cairnly://workspace/ws_a/chat/chat_bad?x)' },
  ], ''), ['chat_a', 'chat_b', 'chat_c']);
  assert.deepEqual(coordinatorChatIds([], '[Saved](cairnly://workspace/ws_b/chat/chat_saved)'), ['chat_saved']);
  assert.deepEqual(coordinatorChatIds([{ type: 'tool_call', id: 'x', name: 'manager_send_message', args: 'incomplete', state: 'running' }], ''), []);
});

test('worker state distinguishes automatic wakeups, active turns and human input without calling idle work completed', () => {
  const idle = { state: 'idle', activity: 'other' as const, queued_prompt_count: 0, background_running_count: 0, task_monitors: [] };
  assert.equal(assignmentStatus(idle), 'idle');
  assert.equal(assignmentStatus({ ...idle, activity: 'working', background_running_count: 1 }), 'background');
  const waiting = { ...idle, activity: 'working' as const, background_running_count: 1, task_monitors: [{ listening: true, description: 'Run pytest', pending_event: null }] };
  assert.equal(assignmentStatus(waiting), 'tests');
  assert.equal(assignmentStatus({ ...waiting, state: 'streaming' }), 'running');
  assert.equal(assignmentStatus({ ...waiting, activity: 'attention', state: 'waiting_for_approval' }), 'input');
  assert.equal(assignmentStatus({ ...waiting, task_monitors: [{ listening: true, description: 'Watch CI pipeline', pending_event: null }] }), 'ci');
  assert.equal(assignmentStatus({ ...waiting, task_monitors: [{ listening: false, description: 'pytest', pending_event: null }] }), 'background');
  assert.equal(assignmentStatus({ ...waiting, task_monitors: [{ listening: true, description: 'pytest', pending_event: 'completed' }] }), 'resuming');
  assert.equal(assignmentStatus({ ...idle, queued_prompt_count: 2 }), 'queued');
  assert.equal(assignmentStatus({ ...idle, activity: 'attention', state: 'error' }), 'attention');
});

test('server activity remains authoritative for attention states a client does not recognize', () => {
  assert.equal(assignmentStatus({ state: 'blocked', activity: 'attention', queued_prompt_count: 0, background_running_count: 0 }), 'input');
});

for (const [name, scope] of [
  ['Runtime unavailable', {}],
  ['signed out', { runtimeUrl: 'http://runtime.invalid', user: null }],
  ['hidden conversation', { runtimeUrl: 'http://runtime.invalid', visible: false }],
] as const) {
  test(`an expanded assignment list does not claim to be loading when ${name}`, () => {
    const html = render(scope);
    assert.doesNotMatch(html, /coordinator_assignments_loading/);
    assert.match(html, /coordinator_assignments_unavailable/);
  });
}

test('disabled fetching preserves cached worker status', () => {
  const html = render({ runtimeUrl: 'http://runtime.invalid', visible: false, cached: [{
    chat_id: 'worker-a', workspace_id: 'project', title: 'Retained worker', workspace_root: '/project',
    state: 'idle', activity: 'other', queued_prompt_count: 0, background_running_count: 0,
  }] });
  assert.match(html, /Retained worker/);
  assert.match(html, /coordinator_assignment_idle/);
  assert.doesNotMatch(html, /coordinator_assignments_loading/);
});

test('a running worker’s status icon turns, other statuses stay still', () => {
  const worker = (state: string, activity: 'working' | 'other') => render({ runtimeUrl: 'http://runtime.invalid', visible: false, cached: [{
    chat_id: 'worker-a', workspace_id: 'project', title: 'Worker', workspace_root: '/project',
    state, activity, queued_prompt_count: 0, background_running_count: 0,
  }] });
  assert.match(worker('streaming', 'working'), /animate-spin motion-reduce:animate-none/);
  assert.doesNotMatch(worker('idle', 'other'), /animate-spin/);
});
