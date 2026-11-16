import assert from 'node:assert/strict';
import test from 'node:test';

import {
  sectionsFor,
  sectionCounts,
} from '../src/renderer/src/features/scheduled-tasks/lib/task-sections.ts';
import type { ScheduledTask } from '../src/renderer/src/features/scheduled-tasks/types.ts';


function task(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: Math.random().toString(36).slice(2),
    workspace_id: 'ws_1',
    title: 'A task',
    prompt: 'do the thing',
    schedule_type: 'cron',
    interval_seconds: null,
    cron_expression: '0 9 * * *',
    execute_at: null,
    timezone: null,
    llm_id: null,
    permission_mode: null,
    workspace_label: null,
    delivery: 'notify',
    notify_desktop: true,
    status: 'active',
    execution_count: 0,
    last_run_at: null,
    last_chat_id: null,
    next_run_at: null,
    consecutive_failures: 0,
    last_error: null,
    last_error_at: null,
    awaiting_input: false,
    created_at: null,
    updated_at: null,
    ...overrides,
  } as ScheduledTask;
}

const inHours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

test('the sections are ordered by what the reader can act on', () => {
  const sections = sectionsFor(
    [
      task({ status: 'completed', title: 'done' }),
      task({ status: 'paused', title: 'paused' }),
      task({ next_run_at: inHours(2), title: 'soon' }),
      task({ awaiting_input: true, title: 'stuck' }),
      task({ schedule_type: 'manual', title: 'manual' }),
    ],
  );

  assert.deepEqual(
    sections.map((s) => s.id),
    ['attention', 'upcoming', 'idle', 'paused', 'done'],
  );
  assert.deepEqual(
    sections.map((s) => s.label),
    ['Needs you', 'Next up', 'On demand', 'Paused', 'Done'],
  );
});

test('an empty group is not shown at all', () => {
  const sections = sectionsFor([task({ next_run_at: inHours(1) })]);
  assert.deepEqual(sections.map((s) => s.id), ['upcoming']);
});

test('next up runs soonest first', () => {
  const sections = sectionsFor(
    [
      task({ title: 'later', next_run_at: inHours(9) }),
      task({ title: 'sooner', next_run_at: inHours(1) }),
      task({ title: 'middle', next_run_at: inHours(4) }),
    ],
  );
  assert.deepEqual(
    sections[0].tasks.map((t) => t.title),
    ['sooner', 'middle', 'later'],
  );
});

test('anything needing you leaves its usual group', () => {
  // A failing task is still "active" with a next run; it belongs with the
  // problems, not among the healthy upcoming ones.
  const sections = sectionsFor(
    [task({ next_run_at: inHours(1), consecutive_failures: 2, last_error: 'boom' })],
  );
  assert.deepEqual(sections.map((s) => s.id), ['attention']);
});

test('a task whose project is gone needs you', () => {
  const sections = sectionsFor([
    task({ workspace_unavailable_reason: 'The workspace folder is missing: C:/gone.', next_run_at: inHours(1) }),
  ]);
  assert.deepEqual(sections.map((s) => s.id), ['attention']);
});

test('a finished task is never asked about, even with its project gone', () => {
  // The old list put a completed one-off whose project had been deleted into
  // "needs you", asking for a fix that would change nothing.
  const sections = sectionsFor([
    task({ status: 'completed', workspace_unavailable_reason: 'The workspace folder is missing: C:/gone.' }),
  ]);
  assert.deepEqual(sections.map((s) => s.id), ['done']);
});

test('an active task with no run ahead of it is on demand, not paused', () => {
  const sections = sectionsFor([task({ schedule_type: 'manual' })]);
  assert.deepEqual(sections.map((s) => s.id), ['idle']);
});

test('done is newest first', () => {
  const sections = sectionsFor(
    [
      task({ status: 'completed', title: 'older', last_run_at: '2026-10-01T09:00:00Z' }),
      task({ status: 'completed', title: 'newer', last_run_at: '2026-10-08T09:00:00Z' }),
    ],
  );
  assert.deepEqual(sections[0].tasks.map((t) => t.title), ['newer', 'older']);
});

test('counts cover every group, including the empty ones', () => {
  const counts = sectionCounts(
    sectionsFor([task({ next_run_at: inHours(1) }), task({ status: 'paused' })]),
  );
  assert.equal(counts.upcoming, 1);
  assert.equal(counts.paused, 1);
  assert.equal(counts.attention, 0);
  assert.equal(counts.done, 0);
});

test('every task reaches a group', () => {
  const tasks = [
    task({ awaiting_input: true }),
    task({ next_run_at: inHours(1) }),
    task({ schedule_type: 'manual' }),
    task({ status: 'paused' }),
    task({ status: 'failed' }),
    task({ status: 'completed' }),
  ];
  const total = sectionsFor(tasks).reduce((n, s) => n + s.tasks.length, 0);
  assert.equal(total, tasks.length);
});
