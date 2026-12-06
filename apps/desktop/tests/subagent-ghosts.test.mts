import assert from 'node:assert/strict';
import test from 'node:test';

import type { SubAgentTask } from 'cairnly-runtime-bindings/structured';
import { mergeSubAgentGhosts } from '../src/renderer/src/features/chat/lib/subagent-ghosts.ts';

const task = (taskId: string, parent: string | null, extra: Partial<SubAgentTask> = {}): SubAgentTask => ({
  taskId, parentToolCallId: parent, depth: 1, subagentType: 'general-purpose', description: '',
  status: 'running', text: '', thinking: '', toolCalls: [], startedAt: 1, ...extra,
});
const call = { toolCallId: 't', name: 'read_file', args: '', state: 'completed' as const };

test('the echo the parent announces under its own id joins the real subagent instead of listing twice', () => {
  const echo = task('10709140', 'call-a', { thinking: 'First, the plan. ', startedAt: 1 });
  const real = task('6a580ad5', 'call-a', { description: 'AREA D', status: 'aborted', completedAt: 5, thinking: 'Then the work.', startedAt: 2, toolCalls: [call] });
  const merged = mergeSubAgentGhosts([echo, real]);
  assert.deepEqual(merged.map((t) => t.taskId), ['6a580ad5']);
  assert.equal(merged[0]?.thinking, 'First, the plan. Then the work.', 'what the echo said comes first, in order');
  // Order of arrival does not matter, and each parent call is judged on its own.
  const other = task('aaaa', 'call-b');
  assert.deepEqual(mergeSubAgentGhosts([real, other, echo]).map((t) => t.taskId), ['6a580ad5', 'aaaa']);
});

test('a task that has not said anything yet, with no sibling, stays', () => {
  assert.deepEqual(mergeSubAgentGhosts([task('x', 'call-a')]).map((t) => t.taskId), ['x']);
  assert.deepEqual(mergeSubAgentGhosts([task('y', null)]).map((t) => t.taskId), ['y']);
});

test('two real subagents of one call are both kept', () => {
  const a = task('a', 'call-a', { description: 'one' });
  const b = task('b', 'call-a', { description: 'two' });
  assert.equal(mergeSubAgentGhosts([a, b]).length, 2);
});
