/**
 * Whether a task is asking something of you.
 *
 * Status alone does not answer that: a run stopped on an approval and a
 * healthy hourly task are both "active", and a task auto-paused after repeated
 * failures looks the same as one somebody paused on purpose.
 *
 * One rule, read by the table's row edge, the tile column, the status filter
 * and the New chat summary, so they cannot disagree about whether a task needs
 * you. The board that grouped tasks by this is gone; the grouping went with
 * it.
 */

import type { ScheduledTask } from '../types';

/** Why a task needs attention — null when it does not. */
export type AttentionReason =
  | 'awaiting_input'
  | 'auto_paused'
  | 'failing'
  | 'workspace_unavailable';

export function attentionReason(task: ScheduledTask): AttentionReason | null {
  // A finished task has nothing left to run, so nothing about it can be acted
  // on: a completed one-off whose workspace had since been deleted was landing
  // in "needs you" asking to be fixed, and no fix would have changed anything.
  if (task.status === 'completed') return null;
  // Ordered by which one the reader should act on first: a question blocks a
  // run right now; auto-pause has already stopped the schedule; a failure
  // budget is still counting down; a missing workspace is a config problem.
  if (task.awaiting_input) return 'awaiting_input';
  if (task.status === 'failed') return 'auto_paused';
  if (task.consecutive_failures > 0) return 'failing';
  if (task.workspace_unavailable_reason) return 'workspace_unavailable';
  return null;
}

/** The short label a row shows for why it needs you. */
export function attentionLabel(
  reason: AttentionReason,
  task: ScheduledTask,
  autoPauseThreshold = 5,
): string {
  switch (reason) {
    case 'awaiting_input':
      return 'Waiting for you';
    case 'auto_paused':
      return 'Paused after failures';
    case 'failing':
      return `${task.consecutive_failures} of ${autoPauseThreshold} failures`;
    case 'workspace_unavailable':
      return 'Workspace gone';
  }
}
