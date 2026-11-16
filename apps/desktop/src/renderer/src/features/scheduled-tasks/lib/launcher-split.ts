/**
 * The two lists a launcher can usefully show: what needs you, and what is
 * coming.
 *
 * The split is the board's, so "needs you" cannot mean one thing on the New
 * chat page and another on the board. Both lists are capped at the same small
 * number, independently — this page is a launcher, and a section that grows
 * with the task count pushes the thing people came here for off the screen.
 */

import type { ScheduledTask } from '../types';
import type { AttentionReason } from './task-groups';

export interface LauncherSplit {
  /** Failing, waiting on a person, auto-paused, workspace gone. */
  attention: ScheduledTask[];
  /** Live tasks with a run ahead of them, soonest first. */
  upcoming: ScheduledTask[];
  /** Tasks the caps left out, across both lists. */
  hidden: number;
  /** Everything the split considered, so a caller can tell "nothing
   *  scheduled" from "nothing to say right now". */
  counted: number;
}

export const LAUNCHER_LIMIT = 3;

export function splitForLauncher(
  tasks: ScheduledTask[],
  reasonFor: (task: ScheduledTask) => AttentionReason | null,
  limit: number = LAUNCHER_LIMIT,
): LauncherSplit {
  const attention: ScheduledTask[] = [];
  const upcoming: ScheduledTask[] = [];
  let counted = 0;

  for (const task of tasks) {
    // Finished tasks are over; a launcher has nothing to say about them.
    if (task.status === 'completed') continue;
    counted += 1;
    if (reasonFor(task)) {
      attention.push(task);
      continue;
    }
    // A paused task keeps whatever next_run_at it had, and nothing is coming,
    // so it must not appear under "next up".
    if (task.status === 'paused' || !task.next_run_at) continue;
    if (Number.isFinite(Date.parse(task.next_run_at))) upcoming.push(task);
  }

  upcoming.sort((a, b) => Date.parse(a.next_run_at!) - Date.parse(b.next_run_at!));

  const shownAttention = attention.slice(0, limit);
  // A flat cap, not room borrowed from the first list. Lending it meant a
  // quiet day -- the common case -- filled the section with six upcoming rows,
  // which is past the point where this is still a glance. Three is what the
  // next few hours actually look like; the rest is what the board is for.
  const shownUpcoming = upcoming.slice(0, limit);

  return {
    attention: shownAttention,
    upcoming: shownUpcoming,
    hidden:
      attention.length - shownAttention.length + (upcoming.length - shownUpcoming.length),
    counted,
  };
}
