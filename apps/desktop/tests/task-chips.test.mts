import assert from 'node:assert/strict';
import test from 'node:test';

import { getChatTasks } from 'cairnly-runtime-bindings/structured';
import type { BackgroundTaskRecord, TaskMonitor } from 'cairnly-runtime-bindings/types';
import {
  outputTail,
  stripOrphanWatches,
  stripTerminals,
  terminalCommand,
  terminalState,
  terminalTitle,
} from '../src/renderer/src/features/chat/lib/task-chips.ts';

const shell = (id: string, extra: Partial<BackgroundTaskRecord> = {}): BackgroundTaskRecord => ({
  shell_id: id, command: `run ${id}`, running: true, exit_code: null, started_at: 100, output: '', ...extra,
});
const watch = (id: string, extra: Partial<TaskMonitor> = {}): TaskMonitor => ({
  task_id: id, kind: 'shell', label: `watch ${id}`, listening: true, status: 'running', ...extra,
});

test('the strip shows the terminals still running, not the ones that finished or were stopped', () => {
  const tasks = getChatTasks([
    shell('a'),
    shell('b', { running: false, exit_code: 0, ended_at: 120 }),
    shell('c', { running: false, exit_code: 1, ended_at: 121 }),
    shell('d', { running: false, stopped: true, exit_code: 130, ended_at: 122 }),
  ], [], []);
  assert.deepEqual(stripTerminals(tasks).map((task) => task.taskId), ['a']);
  assert.deepEqual(tasks.map((task) => terminalState(task)).sort(), ['done', 'failed', 'running', 'stopped']);
});

test('a watch is a badge on its task, and a chip only when its task has no record left', () => {
  const tasks = getChatTasks([shell('a')], [], [watch('a'), watch('gone')]);
  const watched = tasks.filter((task) => task.monitored).map((task) => task.taskId).sort();
  assert.deepEqual(watched, ['a', 'gone']);
  assert.deepEqual(stripOrphanWatches(tasks).map((task) => task.taskId), ['gone'], 'a watch on a running terminal rides on that terminal');
  assert.deepEqual(stripTerminals(tasks).map((task) => task.taskId), ['a']);
  // A watch that was cancelled has nothing to show.
  const stopped = getChatTasks([], [], [watch('x', { listening: false, status: 'unsubscribed' })]);
  assert.deepEqual(stripOrphanWatches(stopped), []);
});

test('a terminal is called by what it was asked to do, and shows its command when that is different', () => {
  const [described] = getChatTasks([shell('a', { description: 'Dev server', command: 'npm run dev -- --port 5173' })], [], []);
  assert.equal(terminalTitle(described!), 'Dev server');
  assert.equal(terminalCommand(described!), 'npm run dev -- --port 5173');
  const [bare] = getChatTasks([shell('b', { command: 'pytest -x tests/' })], [], []);
  assert.equal(terminalTitle(bare!), 'pytest -x tests/', 'no description: the command is the name');
  assert.equal(terminalCommand(bare!), null, 'and is not said twice');
  const [multi] = getChatTasks([shell('c', { command: 'cd app &&\nnpm test' })], [], []);
  assert.equal(terminalTitle(multi!), 'cd app &&', 'a multi-line command is named by its first line');
});

test('the tail is what the process last said, without its colours or progress redraws', () => {
  const output = 'building\n\u001b[32mcompiled\u001b[0m 12 modules\n10%\r55%\r100%\n\n';
  assert.deepEqual(outputTail(output, 2), ['compiled 12 modules', '100%']);
  assert.deepEqual(outputTail(output, 5), ['building', 'compiled 12 modules', '100%']);
  assert.deepEqual(outputTail('', 2), []);
  assert.deepEqual(outputTail(undefined, 2), []);
});
