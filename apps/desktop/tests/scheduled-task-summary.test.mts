import assert from 'node:assert/strict';
import test from 'node:test';

import { summarizeTasks } from '../src/renderer/src/features/scheduled-tasks/lib/task-summary.ts';
import {
  attentionReason,
} from '../src/renderer/src/features/scheduled-tasks/lib/task-groups.ts';
import {
  isStatusFilter,
  visibleStatusFilters,
} from '../src/renderer/src/features/scheduled-tasks/lib/task-filter.ts';
import type { ScheduledTask } from '../src/renderer/src/features/scheduled-tasks/types.ts';

function task(over: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 't1',
    workspace_id: 'ws_1',
    title: 'a task',
    prompt: 'do the thing',
    schedule_type: 'interval',
    interval_seconds: 3600,
    cron_expression: null,
    execute_at: null,
    timezone: 'America/Los_Angeles',
    llm_id: null,
    permission_mode: null,
    workspace_label: 'General 1',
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
    created_at: null,
    updated_at: null,
    ...over,
  } as ScheduledTask;
}

/** The real rule, so the summary and the board cannot disagree. */
const reason = attentionReason;

test('each task lands in exactly one of the three counts', () => {
  const s = summarizeTasks(
    [
      task({ id: 'a' }),
      task({ id: 'b', status: 'paused' }),
      task({ id: 'c', consecutive_failures: 2 }),
    ],
    reason,
  );
  assert.deepEqual(
    { active: s.active, attention: s.attention, paused: s.paused },
    { active: 1, attention: 1, paused: 1 },
  );
  assert.equal(s.active + s.attention + s.paused, s.counted);
});

test('a task that needs you is counted there, not under its status', () => {
  // Auto-paused reads as "paused" if you only look at status, which would
  // hide the one task the reader can act on.
  const s = summarizeTasks([task({ status: 'failed' })], reason);
  assert.deepEqual({ attention: s.attention, paused: s.paused }, { attention: 1, paused: 0 });
});

test('finished tasks are not counted at all', () => {
  // They are over; a launcher has nothing to say about them.
  const s = summarizeTasks([task({ status: 'completed' }), task({ id: 'b' })], reason);
  assert.equal(s.counted, 1);
  assert.equal(s.active, 1);
});

test('an empty workspace summarises to nothing, so the section can hide', () => {
  const s = summarizeTasks([], reason);
  assert.equal(s.counted, 0);
  assert.equal(s.next, null);
});

test('a workspace of only finished tasks also summarises to nothing', () => {
  const s = summarizeTasks([task({ status: 'completed' })], reason);
  assert.equal(s.counted, 0);
});

// ── what happens next ───────────────────────────────────────────────────────

test('the soonest upcoming run is the one offered', () => {
  const s = summarizeTasks(
    [
      task({ id: 'later', next_run_at: '2026-09-05T18:00:00Z' }),
      task({ id: 'soonest', next_run_at: '2026-09-05T09:00:00Z' }),
      task({ id: 'none', next_run_at: null }),
    ],
    reason,
  );
  assert.equal(s.next?.id, 'soonest');
});

test('a paused task is never what happens next', () => {
  // Pausing leaves next_run_at behind; nothing is coming, so offering it
  // would be a promise the scheduler is not keeping.
  const s = summarizeTasks(
    [
      task({ id: 'paused', status: 'paused', next_run_at: '2026-09-05T01:00:00Z' }),
      task({ id: 'live', next_run_at: '2026-09-05T09:00:00Z' }),
    ],
    reason,
  );
  assert.equal(s.next?.id, 'live');
});

test('nothing upcoming is null rather than an arbitrary task', () => {
  const s = summarizeTasks([task({ next_run_at: null })], reason);
  assert.equal(s.next, null);
  assert.equal(s.counted, 1);
});

test('an unparsable next run does not win the comparison', () => {
  const s = summarizeTasks(
    [
      task({ id: 'bad', next_run_at: 'not-a-date' }),
      task({ id: 'good', next_run_at: '2026-09-05T09:00:00Z' }),
    ],
    reason,
  );
  assert.equal(s.next?.id, 'good');
});

// ── the URL is untrusted ────────────────────────────────────────────────────

// ── the chips ───────────────────────────────────────────────────────────────

test('a chip that would show nothing is not offered', () => {
  // Six chips over four tasks wrapped onto two rows and told you nothing.
  const tasks = [
    task({ id: 'a', status: 'paused' }),
    task({ id: 'b', status: 'completed' }),
    task({ id: 'c', status: 'completed' }),
  ];
  const chips = visibleStatusFilters(tasks, () => false);
  assert.deepEqual(
    chips.map((c) => `${c.label} ${c.count}`),
    ['All 3', 'Needs you 0', 'Paused 1', 'Done 2'],
  );
});

test('Needs you is offered at zero, because zero is the answer', () => {
  const chips = visibleStatusFilters([task({ status: 'active' })], () => false);
  const attention = chips.find((c) => c.value === 'attention');
  assert.equal(attention?.count, 0, 'Needs you must still be there at zero');
});

test('counts come from every task, not the ones already showing', () => {
  const tasks = [task({ id: 'a' }), task({ id: 'b' }), task({ id: 'c' })];
  const chips = visibleStatusFilters(tasks, (t) => t.id === 'a');
  assert.equal(chips.find((c) => c.value === 'all')?.count, 3);
  assert.equal(chips.find((c) => c.value === 'attention')?.count, 1);
});

test('only a real filter name survives off the URL', () => {
  assert.equal(isStatusFilter('attention'), true);
  assert.equal(isStatusFilter('all'), true);
  assert.equal(isStatusFilter('nonsense'), false);
  assert.equal(isStatusFilter(undefined), false);
  assert.equal(isStatusFilter(7), false);
  assert.equal(isStatusFilter(null), false);
});
