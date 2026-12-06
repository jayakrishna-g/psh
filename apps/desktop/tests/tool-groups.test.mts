import assert from 'node:assert/strict';
import test from 'node:test';

import type { ActivityStep, ToolCallItem } from 'cairnly-runtime-bindings/timeline';
import {
  callFailed,
  groupActivitySteps,
  groupFailures,
  groupKind,
  groupPhrases,
} from '../src/renderer/src/features/chat/components/message-bubble/tool-ui/tool-groups.ts';

const call = (id: string, name: string, args: Record<string, unknown> = {}, extra: Partial<ToolCallItem> = {}): ToolCallItem => ({
  type: 'tool_call', id, name, args: JSON.stringify(args), state: 'completed', ...extra,
});
const toolStep = (item: ToolCallItem): ActivityStep => ({ kind: 'tool-call', item });
const thought = (content: string): ActivityStep => ({ kind: 'reasoning', content });
const shape = (steps: ActivityStep[]) => groupActivitySteps(steps).map((entry) => (
  entry.kind === 'step' ? `step(${entry.index})` : `${entry.kind}(${entry.entries.map(({ index }) => index).join(',')})`
));

test('a tool run has the same group from its first call, keeping earlier reasoning in place', () => {
  assert.deepEqual(shape([toolStep(call('a', 'read_file'))]), ['group(0)']);
  assert.deepEqual(shape([thought('plan'), toolStep(call('a', 'read_file'))]), ['step(0)', 'group(1)']);
  assert.deepEqual(
    shape([thought('plan'), toolStep(call('a', 'read_file')), thought('hmm'), toolStep(call('b', 'grep'))]),
    ['step(0)', 'group(1,2,3)'],
  );
  const [group] = groupActivitySteps([toolStep(call('a', 'read_file')), toolStep(call('b', 'grep'))]);
  assert.equal(group?.kind === 'group' && group.id, 'group-a', 'keyed by the first call so it is stable as the run grows');
});

test('a run retains its identity and previous calls through argument deltas, results, and another call', () => {
  const frames = [
    [toolStep(call('a', 'read_file', {}, { state: 'started', args: '{"path":' }))],
    [toolStep(call('a', 'read_file', { path: 'a.ts' }, { state: 'running' }))],
    [toolStep(call('a', 'read_file', { path: 'a.ts' }, { output: 'First file' }))],
    [toolStep(call('a', 'read_file', { path: 'a.ts' }, { output: 'First file' })), thought('Next'), toolStep(call('b', 'grep'))],
  ];
  for (const steps of frames) {
    const [group] = groupActivitySteps(steps);
    assert.ok(group?.kind === 'group');
    assert.equal(group.id, 'group-a');
    assert.equal(group.calls[0]?.id, 'a');
  }
  assert.deepEqual(shape([thought('Only reasoning')]), ['step(0)']);
});

test('sub-agent and interactive calls stand apart from runs and split them', () => {
  const steps = [
    toolStep(call('a', 'read_file')),
    toolStep(call('b', 'grep')),
    toolStep(call('t', 'task', { description: 'audit' })),
    toolStep(call('c', 'read_file')),
    toolStep(call('m', 'charts:render', {}, { mcpApp: { resourceUri: 'ui://chart', serverId: 'charts' } as never })),
    toolStep(call('d', 'ls')),
    toolStep(call('e', 'glob')),
  ];
  assert.deepEqual(shape(steps), ['group(0,1)', 'delegation(2)', 'group(3)', 'step(4)', 'group(5,6)']);
});

test('subagents spawned back to back are one delegation, keyed by the first spawn', () => {
  const spawn = (id: string, state: ToolCallItem['state'] = 'completed') =>
    toolStep(call(id, 'task', { description: `audit ${id}` }, { state }));
  assert.deepEqual(shape([spawn('a'), spawn('b'), spawn('c')]), ['delegation(0,1,2)']);
  const [fan] = groupActivitySteps([spawn('a'), spawn('b')]);
  assert.ok(fan?.kind === 'delegation');
  assert.equal(fan.id, 'delegation-a', 'stable as the fan-out grows');
  assert.deepEqual(fan.calls.map(({ id }) => id), ['a', 'b']);
  // The last spawn may still be streaming its arguments: it is already one of them.
  assert.deepEqual(shape([spawn('a'), spawn('b', 'started')]), ['delegation(0,1)']);
  // Reads before and after are runs of their own; the fan-out sits between.
  assert.deepEqual(
    shape([toolStep(call('r', 'read_file')), spawn('a'), spawn('b'), toolStep(call('s', 'grep'))]),
    ['group(0)', 'delegation(1,2)', 'group(3)'],
  );
  // Reasoning in between ends a delegation: the next spawn starts another.
  assert.deepEqual(shape([spawn('a'), thought('now the second'), spawn('b')]), ['delegation(0)', 'step(1)', 'delegation(2)']);
  // Following and waiting on subagents are not spawning them.
  assert.deepEqual(
    shape([spawn('a'), spawn('b'), toolStep(call('w', 'wait_tasks')), toolStep(call('k', 'check_task'))]),
    ['delegation(0,1)', 'step(2)', 'step(3)'],
  );
});

test('a running command joins the run, whose header shows it', () => {
  assert.deepEqual(shape([
    toolStep(call('a', 'read_file')),
    toolStep(call('cmd', 'execute', { command: 'npm test' }, { state: 'running' })),
    toolStep(call('b', 'grep')),
  ]), ['group(0,1,2)']);
});

test('commands fold into the run; only a lone command is its own row', () => {
  const done = (id: string) => toolStep(call(id, 'execute', { command: id }));
  const running = (id: string) => toolStep(call(id, 'execute', { command: id }, { state: 'running' }));
  // Consecutive commands are one group: "Ran 3 commands".
  assert.deepEqual(shape([done('a'), done('b'), done('c')]), ['group(0,1,2)']);
  const [group] = groupActivitySteps([done('a'), done('b'), done('c')]);
  assert.ok(group?.kind === 'group');
  assert.deepEqual(groupPhrases(group.calls), [{ key: 'command', count: 3 }]);
  // The one running is in the same group, on the same collapsed line: the
  // header shows it while it works, and the run's summary once it settles.
  assert.deepEqual(shape([done('a'), done('b'), running('c')]), ['group(0,1,2)']);
  // A lone command is its own row, not a group of one wrapping it.
  assert.deepEqual(shape([done('a')]), ['step(0)']);
  assert.deepEqual(shape([running('a')]), ['step(0)']);
  assert.deepEqual(shape([done('a'), toolStep(call('r', 'read_file'))]), ['group(0,1)']);
  // The folded run keeps its key as it grows.
  const [grown] = groupActivitySteps([done('a'), done('b'), done('c'), done('d')]);
  assert.equal(grown?.kind === 'group' && grown.id, 'group-a');
});

test('group phrases count distinct files, keep first-seen order, and name failures', () => {
  const calls = [
    call('1', 'read_file', { path: 'a.ts' }),
    call('2', 'grep', { pattern: 'x' }),
    call('3', 'read_file', { path: 'a.ts' }),
    call('4', 'read_file', { path: 'b.ts' }),
    call('5', 'execute', { command: 'npm test' }, { output: 'Command failed (exit code 1):\nboom' }),
    call('6', 'edit_file', { path: 'a.ts' }),
    call('7', 'edit_file', { path: 'a.ts' }),
    call('8', 'mr_hub___list_merge_requests'),
  ];
  assert.deepEqual(groupPhrases(calls), [
    { key: 'read', count: 2 },
    { key: 'search', count: 1 },
    { key: 'command', count: 1 },
    { key: 'edit', count: 1 },
    { key: 'other', count: 1 },
  ]);
  assert.equal(groupFailures(calls), 1);
  assert.equal(callFailed(call('x', 'read_file', {}, { output: "Error: File 'x' not found" })), true);
  assert.equal(callFailed(call('y', 'execute', {}, { output: 'Error: printed by the program' })), false);
  assert.equal(groupKind([call('1', 'read_file'), call('2', 'read_file')]), 'read');
  assert.equal(groupKind(calls), 'group');
});
