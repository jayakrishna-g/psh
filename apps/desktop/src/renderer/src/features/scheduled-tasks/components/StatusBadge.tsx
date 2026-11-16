/**
 * A task's state as a pill.
 *
 * Its own file because both the list and the detail rail show it, and the
 * rail is rendered by the page — importing it from there would be a cycle.
 */

import { Badge } from '@/ui/badge';
import type { TaskStatus } from '../types';

export function StatusBadge({
  status,
  awaitingInput,
}: {
  status: TaskStatus;
  awaitingInput?: boolean;
}) {
  // A run stopped on a question outranks the schedule's own state: the task
  // is nominally active, but nothing moves until someone answers it, and
  // "Active" alone gives no hint that it is waiting.
  if (awaitingInput) {
    return (
      <Badge
        variant="outline"
        className="border-warning/40 text-warning"
        title="A run is stopped waiting for you to answer"
      >
        Waiting
      </Badge>
    );
  }
  switch (status) {
    case 'active':
      return (
        <Badge variant="outline" className="border-success/40 text-success">
          Active
        </Badge>
      );
    case 'paused':
      return <Badge variant="secondary">Paused</Badge>;
    case 'completed':
      return <Badge variant="secondary">Done</Badge>;
    case 'failed':
      return <Badge variant="destructive">Failing</Badge>;
    default:
      return null;
  }
}
