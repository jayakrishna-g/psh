/**
 * Filtering for the list, and how to read a task's last run.
 *
 * Pure, so the rules are testable without a DOM. The sorting that used to sit
 * beside this went with the table: the list is grouped by what you can act on
 * (see `task-sections`), and a sort key would only fight that grouping.
 */

import type { ScheduledTask, TaskStatus } from '../types';

/**
 * How the last run ended.
 *
 * `null` when the task has never run. A failure that the scheduler chose not
 * to count — an interrupted run — still recorded an error, so
 * `consecutive_failures` alone would call it a success; the error's timestamp
 * is what separates the two.
 */
export type LastRunOutcome = 'success' | 'failure' | 'warning';

export function lastRunOutcome(task: ScheduledTask): LastRunOutcome | null {
  if (!task.last_run_at) return null;
  if (task.consecutive_failures > 0) return 'failure';
  const erroredAt = task.last_error_at ? Date.parse(task.last_error_at) : NaN;
  const startedAt = Date.parse(task.last_run_at);
  if (Number.isFinite(erroredAt) && Number.isFinite(startedAt) && erroredAt >= startedAt) {
    return 'warning';
  }
  return 'success';
}

export type StatusFilter =
  | 'all'
  | 'attention'
  | 'active'
  | 'paused'
  | 'failed'
  | 'completed';

export const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'attention', label: 'Needs you' },
  { value: 'active', label: 'Active' },
  { value: 'paused', label: 'Paused' },
  { value: 'failed', label: 'Failing' },
  { value: 'completed', label: 'Done' },
];

/**
 * The chips worth showing, each with how many it would select.
 *
 * Six chips over four tasks wrapped onto two rows and said nothing useful:
 * the controls outweighed what they controlled. An empty chip is noise, so it
 * is left out -- except "Needs you", where zero is the answer you came for,
 * and "All", which is how you get back.
 */
export function visibleStatusFilters(
  tasks: ScheduledTask[],
  needsAttention: (task: ScheduledTask) => boolean,
): Array<{ value: StatusFilter; label: string; count: number }> {
  return STATUS_FILTERS.map((entry) => ({
    ...entry,
    count: tasks.filter((t) => matchesStatus(t, entry.value, needsAttention(t))).length,
  })).filter(
    (entry) => entry.count > 0 || entry.value === 'attention' || entry.value === 'all',
  );
}

/** Narrows a value off the URL, which is anything at all until checked. */
export function isStatusFilter(value: unknown): value is StatusFilter {
  return (
    typeof value === 'string' && STATUS_FILTERS.some((entry) => entry.value === value)
  );
}

/**
 * `needsAttention` is passed in rather than derived here: it is the same
 * question the list's first group asks, and the caller answers both with
 * `attentionReason` so the two cannot drift apart.
 */
export function matchesStatus(
  task: ScheduledTask,
  filter: StatusFilter,
  needsAttention: boolean,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'attention') return needsAttention;
  return task.status === (filter as TaskStatus);
}
