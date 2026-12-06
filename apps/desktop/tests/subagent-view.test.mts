import assert from 'node:assert/strict';
import test from 'node:test';

import type { ToolCallItem } from 'cairnly-runtime-bindings/timeline';
import type { SubAgentTask } from 'cairnly-runtime-bindings/structured';
import {
  agentDetail,
  agentSeed,
  agentState,
  buildAgentViews,
  countAgents,
  groupSpan,
  isSpawnCall,
  latestActivity,
  resultGist,
  stripAgents,
  subagentBrief,
  subagentTitle,
} from '../src/renderer/src/features/chat/lib/subagent-view.ts';

const task = (taskId: string, parent: string, extra: Partial<SubAgentTask> = {}): SubAgentTask => ({
  taskId, parentToolCallId: parent, depth: 1, subagentType: 'general-purpose', description: 'AREA A — Python daemon. Repo root: /x',
  status: 'running', text: '', thinking: '', toolCalls: [], startedAt: 1000, ...extra,
});
const call = (id: string, extra: Partial<ToolCallItem> = {}): ToolCallItem => ({
  type: 'tool_call', id, name: 'task', args: JSON.stringify({ description: 'AREA A — Python daemon. Repo root: /x' }), state: 'running', ...extra,
});
const step = (toolCallId: string, name: string, args: object, state: 'started' | 'completed' = 'completed') =>
  ({ toolCallId, name, args: JSON.stringify(args), state });

test('a subagent is named by the first sentence of its brief, not the whole brief', () => {
  assert.equal(subagentTitle('AREA A — Python daemon lifecycle package. Repo root: /Users/x. READ-ONLY.'), 'AREA A — Python daemon lifecycle package');
  assert.equal(subagentTitle('Review cli.py for dead flags'), 'Review cli.py for dead flags', 'a dot inside a file name is not a sentence end');
  assert.equal(subagentTitle('  \n '), '');
  // Briefs in this repo open with where the repo is and that it is read-only; that is not the name.
  const preamble = 'Repo root: /Users/x/DEV/cairnly (branch feat/a, uncommitted work). READ-ONLY: do not edit, create, or delete any file. Do not run tests, installs, or git write commands.';
  assert.equal(subagentTitle(`${preamble}\n\nTask: read \`docs/design/daemon.md\` in full, and list the new package.`), 'read docs/design/daemon.md in full, and list the new package');
  assert.equal(subagentTitle(`${preamble}\n\nExplore the NEW Python package. Report back.`), 'Explore the NEW Python package');
  assert.equal(subagentTitle(`Worktree root: /Users/x (branch b). All paths below are relative to THAT root. Audit the sidebar.`), 'Audit the sidebar');
  assert.ok(subagentTitle(preamble).startsWith('Repo root'), 'a brief that is all context keeps its first sentence');
  // A header line and a bullet are not the name: the first thing the list says is.
  assert.equal(subagentTitle(`${preamble}\n\nScope (all under src/ unless noted):\n- Chat composer, dock and transcript\n- Settings pages`), 'Chat composer, dock and transcript - Settings pages');
  assert.equal(subagentTitle('**Task:** audit the sidebar.'), 'audit the sidebar');
  assert.ok(subagentTitle('x'.repeat(200)).length <= 64);
  assert.ok(subagentTitle('x'.repeat(200)).endsWith('…'));
});

test('a report is summed up by its first real line', () => {
  assert.equal(resultGist('\n## 1. CLI command surface (cli.py, verified)\n\nPrefix: paths'), 'CLI command surface (cli.py, verified)');
  assert.equal(resultGist('**Nothing was removed.** `repair` is a stub'), 'Nothing was removed. repair is a stub');
  assert.equal(resultGist(undefined), '');
});

test('state follows the task, and the spawn call when the task is not there yet', () => {
  assert.equal(agentState(task('a', 'c'), call('c')), 'starting');
  assert.equal(agentState(task('a', 'c', { toolCalls: [step('t', 'read_file', {})] }), call('c')), 'working');
  assert.equal(agentState(task('a', 'c', { status: 'completed' }), call('c')), 'done');
  assert.equal(agentState(task('a', 'c', { status: 'error' }), call('c')), 'failed');
  assert.equal(agentState(task('a', 'c', { status: 'aborted' }), call('c')), 'stopped');
  assert.equal(agentState(task('a', 'c', { status: 'waiting_for_answer' }), call('c')), 'waiting');
  assert.equal(agentState(null, call('c', { state: 'completed' })), 'done');
  assert.equal(agentState(null, call('c', { state: 'running' })), 'starting');
  assert.equal(isSpawnCall({ name: 'subagent' }), true, 'the subagent tool spawns one');
  assert.equal(isSpawnCall({ name: 'task' }), true, 'and so did task, in older chats');
  assert.equal(isSpawnCall({ name: 'check_task' }), false, 'only the call that spawns one');
  assert.equal(isSpawnCall({ name: 'check_subagent' }), false);
});

test('a row says the latest step while it works and the gist once it is done', () => {
  const working = task('a', 'c', { toolCalls: [step('1', 'execute', { command: 'ls', description: 'Confirm snapshot_from_status is undeclared' }, 'started')] });
  assert.deepEqual(agentDetail('working', working, null, 'en'), { kind: 'step', text: 'Confirm snapshot_from_status is undeclared' });
  const reading = task('a', 'c', { toolCalls: [step('1', 'read_file', { path: '/repo/desktop-stack/runtime/cli.py' }, 'started')] });
  assert.deepEqual(agentDetail('working', reading, null, 'en'), { kind: 'step', text: 'Reading cli.py' });
  const done = task('a', 'c', { status: 'completed', output: '## Result\n\n2 stubs found' });
  assert.deepEqual(agentDetail('done', done, null, 'en'), { kind: 'result', text: 'Result' });
  assert.deepEqual(agentDetail('starting', task('a', 'c'), null, 'en'), { kind: 'status', key: 'subagent_detail_starting' });
  assert.deepEqual(agentDetail('waiting', task('a', 'c', { status: 'waiting_for_answer' }), null, 'en'), { kind: 'status', key: 'task_monitor_status_waiting_for_answer' });
  assert.deepEqual(agentDetail('failed', task('a', 'c', { status: 'error', error: 'Boom: it broke\nmore' }), null, 'en'), { kind: 'error', text: 'Boom: it broke' });
  assert.deepEqual(agentDetail('done', null, { output: 'All good.' }, 'en'), { kind: 'result', text: 'All good.' }, 'without a task, the spawn call carries the result');
});

test('views pair each spawn call with its own task, and the counts and span read across them', () => {
  const calls = [call('c1'), call('c2'), call('c3')];
  const views = buildAgentViews(calls, [
    task('a', 'c1', { startedAt: 1000, toolCalls: [step('1', 'read_file', { path: 'a.ts' }, 'started')] }),
    task('b', 'c2', { status: 'completed', startedAt: 1500, completedAt: 9000, output: 'Done.' }),
  ], 'en');
  assert.deepEqual(views.map((v) => v.state), ['working', 'done', 'starting']);
  assert.equal(views[0]!.title, 'AREA A — Python daemon');
  const counts = countAgents(views.map((v) => v.state));
  assert.deepEqual([counts.total, counts.active, counts.working, counts.done, counts.starting], [3, 2, 1, 1, 1]);
  assert.equal(latestActivity(views), 'Reading a.ts');
  assert.deepEqual(groupSpan(views), { startedAt: 1000, endedAt: null }, 'not over until every agent is');
  const finished = buildAgentViews([call('c2')], [task('b', 'c2', { status: 'completed', startedAt: 1500, completedAt: 9000 })], 'en');
  assert.deepEqual(groupSpan(finished), { startedAt: 1500, endedAt: 9000 });
});

test('a row has its title as soon as the spawn call streams its description', () => {
  const streaming = (args: string) => buildAgentViews([call('c', { state: 'started', args })], [], 'en')[0]!;
  assert.equal(streaming('{"subagent_type": "general-purpose"').title, '', 'nothing to name it by yet');
  assert.equal(streaming('{"description": "Audit the dae').description, 'Audit the dae');
  assert.equal(streaming('{"description": "Audit the daemon \\"lifecycle\\" pack').description, 'Audit the daemon "lifecycle" pack');
  assert.equal(streaming('{"description": "Audit the daemon\\').description, 'Audit the daemon', 'a half-written escape is dropped');
  assert.equal(streaming('{"description": "Audit the daemon", "prompt": "…').title, 'Audit the daemon');
});

test('an opened row shows what the brief says beyond its title, without the context it opens with', () => {
  const [short] = buildAgentViews([call('c', { args: JSON.stringify({ description: 'Review cli.py for dead flags.' }) })], [], 'en');
  assert.equal(short!.brief, '', 'the title already says it all');
  const [context] = buildAgentViews([call('c')], [], 'en');
  assert.equal(context!.brief, '', 'a brief whose rest is only context has nothing to add');
  assert.equal(
    subagentBrief('Repo root: /x. READ-ONLY: do not edit. Audit the daemon. Check the lifecycle package for dead code. Report file and line.'),
    'Check the lifecycle package for dead code. Report file and line.',
  );
});

test('every surface draws a subagent the same face: from its spawn call, before and after its task exists', () => {
  const [before] = buildAgentViews([call('c1')], [], 'en');
  const [after] = buildAgentViews([call('c1')], [task('a', 'c1')], 'en');
  assert.equal(before!.seed, 'c1');
  assert.equal(after!.seed, 'c1', 'the face does not change when the task arrives');
  assert.equal(agentSeed(task('a', 'c1')), 'c1', 'the panel and the strip only have the task');
  assert.equal(agentSeed(task('a', null as never)), 'a', 'a task with no parent call falls back to its own id');
});

test('the strip counts the whole wave: agents going, and those that finished while they were', () => {
  const going = task('going', 'c1', { startedAt: 5000 });
  const sibling = task('sibling', 'c2', { status: 'completed', startedAt: 5100, completedAt: 7000 });
  const earlier = task('earlier', 'c3', { status: 'completed', startedAt: 1000, completedAt: 4000 });
  assert.deepEqual(stripAgents([earlier, going, sibling]).map((t) => t.taskId), ['going', 'sibling']);
  assert.deepEqual(stripAgents([earlier, sibling]), [], 'nothing once none is going');
  assert.deepEqual(stripAgents([]), []);
  const waiting = task('waiting', 'c4', { status: 'waiting_for_answer', startedAt: 8000 });
  assert.deepEqual(stripAgents([waiting]).map((t) => t.taskId), ['waiting'], 'waiting is still going');
});

test('a spawn call the auto reviewer is checking reads "Reviewing" until the agent starts', () => {
  const calls = [call('c1', { state: 'started' }), call('c2')];
  const [first, second] = buildAgentViews(calls, [task('b', 'c2', { toolCalls: [step('1', 'read_file', { path: 'a.ts' }, 'started')] })], 'en', new Set(['c1', 'c2']));
  assert.deepEqual(first!.detail, { kind: 'status', key: 'tool_reviewing' });
  assert.equal(second!.detail.kind, 'step', 'once it works, the review is behind it');
});
