/**
 * The scheduler in three numbers and one upcoming run.
 *
 * For the New chat page, which is a launcher rather than the scheduler: a
 * summary has to stay the same size whether there are four tasks or forty,
 * which a list of rows does not.
 */

import type { ScheduledTask } from '../types';
import type { AttentionReason } from './task-groups';

export interface TaskSummary {
  /** Live and healthy — nothing is being asked of the reader. */
  active: number;
  /** Waiting on a person, failing, auto-paused, or missing its workspace. */
  attention: number;
  /** Deliberately paused. Finished tasks are not counted anywhere: they are
   *  over, and a launcher has nothing to say about them. */
  paused: number;
  /** The soonest upcoming run among the tasks counted, or null. */
  next: ScheduledTask | null;
  /** Tasks the summary describes, so a caller can tell "none" from "all
   *  finished" without recounting. */
  counted: number;
}

/**
 * `reasonFor` is passed in rather than derived here so the page, the board and
 * this summary all answer "does this need me?" with the same function.
 */
export function summarizeTasks(
  tasks: ScheduledTask[],
  reasonFor: (task: ScheduledTask) => AttentionReason | null,
): TaskSummary {
  let active = 0;
  let attention = 0;
  let paused = 0;
  let counted = 0;
  let next: ScheduledTask | null = null;
  let soonest = Infinity;

  for (const task of tasks) {
    if (task.status === 'completed') continue;
    counted += 1;
    if (reasonFor(task)) attention += 1;
    else if (task.status === 'paused') paused += 1;
    else active += 1;

    // A paused task keeps whatever next_run_at it had; it is not coming, so it
    // must not be offered as what happens next.
    if (task.status === 'paused' || !task.next_run_at) continue;
    const at = Date.parse(task.next_run_at);
    if (Number.isFinite(at) && at < soonest) {
      soonest = at;
      next = task;
    }
  }

  return { active, attention, paused, next, counted };
}
