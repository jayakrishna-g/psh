import assert from 'node:assert/strict';
import test from 'node:test';

import {
  splitForLauncher,
  LAUNCHER_LIMIT,
} from '../src/renderer/src/features/scheduled-tasks/lib/launcher-split.ts';
import { attentionReason } from '../src/renderer/src/features/scheduled-tasks/lib/task-groups.ts';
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

/** The real rule, so this and the board cannot disagree. */
const reason = attentionReason;

const at = (iso: string) => ({ next_run_at: iso });

test('a task appears in one list, never both', () => {
  // A failing task with a run ahead of it belongs under "needs you"; listing
  // it again under "next up" would double-count the same row.
  const failing = task({ id: 'x', consecutive_failures: 2, ...at('2026-09-05T09:00:00Z') });
  const s = splitForLauncher([failing], reason);
  assert.deepEqual(s.attention.map((t) => t.id), ['x']);
  assert.deepEqual(s.upcoming.map((t) => t.id), []);
});

test('upcoming is ordered soonest first', () => {
  const s = splitForLauncher(
    [
      task({ id: 'late', ...at('2026-09-05T18:00:00Z') }),
      task({ id: 'early', ...at('2026-09-05T06:00:00Z') }),
      task({ id: 'mid', ...at('2026-09-05T12:00:00Z') }),
    ],
    reason,
  );
  assert.deepEqual(s.upcoming.map((t) => t.id), ['early', 'mid', 'late']);
});

test('a paused task is never upcoming, however soon its stale time is', () => {
  // Pausing leaves next_run_at behind; nothing is coming.
  const s = splitForLauncher(
    [
      task({ id: 'paused', status: 'paused', ...at('2026-09-05T01:00:00Z') }),
      task({ id: 'live', ...at('2026-09-05T09:00:00Z') }),
    ],
    reason,
  );
  assert.deepEqual(s.upcoming.map((t) => t.id), ['live']);
});

test('finished tasks are invisible to the launcher', () => {
  const s = splitForLauncher(
    [task({ status: 'completed', ...at('2026-09-05T09:00:00Z') })],
    reason,
  );
  assert.equal(s.counted, 0);
  assert.equal(s.upcoming.length, 0);
});

test('a task with no run ahead of it is counted but not listed', () => {
  // Manual tasks have no next_run_at and are not in trouble; the section
  // should still know they exist rather than claiming nothing is scheduled.
  const s = splitForLauncher([task({ schedule_type: 'manual', interval_seconds: null })], reason);
  assert.equal(s.counted, 1);
  assert.equal(s.attention.length + s.upcoming.length, 0);
});

// ── the caps ────────────────────────────────────────────────────────────────

test('each list is capped and the remainder is reported, not dropped silently', () => {
  const failing = Array.from({ length: 5 }, (_, i) =>
    task({ id: `f${i}`, consecutive_failures: 1 }),
  );
  const s = splitForLauncher(failing, reason);
  assert.equal(s.attention.length, LAUNCHER_LIMIT);
  assert.equal(s.hidden, 5 - LAUNCHER_LIMIT);
});

test('upcoming is capped at the limit whether or not the first list is empty', () => {
  // The second list used to borrow room the first had not used, so a quiet
  // day -- no attention rows, which is the common case -- showed twice the
  // cap. The launcher is a glance, so the cap holds either way.
  const upcoming = Array.from({ length: 8 }, (_, i) =>
    task({ id: `u${i}`, ...at(`2026-09-05T0${i}:00:00Z`) }),
  );
  const quiet = splitForLauncher(upcoming, reason);
  assert.equal(quiet.attention.length, 0);
  assert.equal(quiet.upcoming.length, LAUNCHER_LIMIT);

  const busy = splitForLauncher(
    [...upcoming, ...Array.from({ length: 3 }, (_, i) =>
      task({ id: `f${i}`, consecutive_failures: 1 }))],
    reason,
  );
  assert.equal(busy.attention.length, LAUNCHER_LIMIT);
  assert.equal(busy.upcoming.length, LAUNCHER_LIMIT);
});

test('the section never shows more rows than the two caps allow', () => {
  const s = splitForLauncher(
    [
      ...Array.from({ length: 9 }, (_, i) => task({ id: `f${i}`, consecutive_failures: 1 })),
      ...Array.from({ length: 9 }, (_, i) => task({ id: `u${i}`, ...at(`2026-09-05T0${i}:00:00Z`) })),
    ],
    reason,
  );
  assert.equal(s.attention.length + s.upcoming.length, LAUNCHER_LIMIT * 2);
});

test('hidden counts both lists together', () => {
  const s = splitForLauncher(
    [
      ...Array.from({ length: 4 }, (_, i) => task({ id: `f${i}`, consecutive_failures: 1 })),
      ...Array.from({ length: 5 }, (_, i) => task({ id: `u${i}`, ...at(`2026-09-05T0${i}:00:00Z`) })),
    ],
    reason,
  );
  // 4 failing capped to 3, 5 upcoming capped to 3 — each list to its own cap.
  assert.equal(s.hidden, 1 + 2);
});

test('an unparsable next run is not listed as upcoming', () => {
  const s = splitForLauncher([task({ next_run_at: 'not-a-date' })], reason);
  assert.equal(s.upcoming.length, 0);
  assert.equal(s.counted, 1);
});

test('nothing scheduled at all is distinguishable from nothing to show', () => {
  assert.equal(splitForLauncher([], reason).counted, 0);
  // All paused: there are tasks, but neither list has anything.
  const allPaused = splitForLauncher([task({ status: 'paused' })], reason);
  assert.equal(allPaused.counted, 1);
  assert.equal(allPaused.attention.length + allPaused.upcoming.length, 0);
});
