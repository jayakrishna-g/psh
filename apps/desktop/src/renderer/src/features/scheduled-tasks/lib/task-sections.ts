/**
 * The page's one list, grouped by what the reader can do about each task.
 *
 * The table this replaces sorted by column, which answered "which task is
 * alphabetically first" — a question nobody asks. What people come to this
 * page for is: is anything stuck, and what is about to happen. So the list is
 * grouped by exactly that, and the groups are ordered by urgency.
 *
 * Grouping, not sorting: the same rule the New chat summary uses
 * (`attentionReason`), so the page and the launcher cannot disagree about
 * which tasks need you.
 */

import type { ScheduledTask } from '../types';
import { attentionReason } from './task-groups';

export type SectionId = 'attention' | 'upcoming' | 'idle' | 'paused' | 'done';

export interface TaskSection {
  id: SectionId;
  label: string;
  tasks: ScheduledTask[];
}

const LABELS: Record<SectionId, string> = {
  attention: 'Needs you',
  upcoming: 'Next up',
  // Active, but nothing is coming: a manual task, or one whose trigger has
  // not been registered yet. "Next up" would be a lie and "Paused" is wrong.
  idle: 'On demand',
  paused: 'Paused',
  done: 'Done',
};

function nextRunAt(task: ScheduledTask): number | null {
  if (!task.next_run_at) return null;
  const at = Date.parse(task.next_run_at);
  return Number.isFinite(at) ? at : null;
}

/**
 * Group tasks for the page. Unlike the launcher split nothing is capped —
 * this is the full list, and a task the page dropped would be a task its
 * owner cannot reach.
 */
export function sectionsFor(tasks: ScheduledTask[]): TaskSection[] {
  const buckets: Record<SectionId, ScheduledTask[]> = {
    attention: [],
    upcoming: [],
    idle: [],
    paused: [],
    done: [],
  };

  for (const task of tasks) {
    const reason = attentionReason(task);
    if (reason) {
      buckets.attention.push(task);
    } else if (task.status === 'completed') {
      buckets.done.push(task);
    } else if (task.status === 'paused' || task.status === 'failed') {
      buckets.paused.push(task);
    } else if (nextRunAt(task) !== null) {
      buckets.upcoming.push(task);
    } else {
      buckets.idle.push(task);
    }
  }

  // Soonest first is the only order "Next up" can mean.
  buckets.upcoming.sort((a, b) => (nextRunAt(a) ?? 0) - (nextRunAt(b) ?? 0));
  // Most recently finished first: the run someone is asking about is the last.
  buckets.done.sort((a, b) => (b.last_run_at ?? '').localeCompare(a.last_run_at ?? ''));

  const order: SectionId[] = ['attention', 'upcoming', 'idle', 'paused', 'done'];
  return order
    .filter((id) => buckets[id].length > 0)
    .map((id) => ({ id, label: LABELS[id], tasks: buckets[id] }));
}

/** Counts behind the filter chips, so a chip can say how much it would show. */
export function sectionCounts(sections: TaskSection[]): Record<SectionId, number> {
  const counts: Record<SectionId, number> = {
    attention: 0,
    upcoming: 0,
    idle: 0,
    paused: 0,
    done: 0,
  };
  for (const section of sections) counts[section.id] = section.tasks.length;
  return counts;
}

