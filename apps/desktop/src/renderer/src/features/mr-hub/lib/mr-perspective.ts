import type { MergeRequestSummary } from '../types';

export type MrListScope = 'created_by_me' | 'assigned_to_me' | 'all';
export type MrPerspective = 'reviewer' | 'creator';

function sameGitlabUser(left?: string | null, right?: string | null): boolean {
  return Boolean(
    left?.trim() &&
      right?.trim() &&
      left.trim().toLowerCase() === right.trim().toLowerCase(),
  );
}

/**
 * Personal scopes have an unambiguous job. The broad "All" scope falls back
 * to MR authorship so selecting one of your own MRs still opens the resolution
 * workflow while everyone else's opens the review workflow.
 */
export function perspectiveForMr(
  scope: MrListScope,
  mr: Pick<MergeRequestSummary, 'author'> | null | undefined,
  gitlabUsername?: string | null,
): MrPerspective {
  if (scope === 'created_by_me') return 'creator';
  if (scope === 'assigned_to_me') return 'reviewer';
  return sameGitlabUser(mr?.author?.username, gitlabUsername)
    ? 'creator'
    : 'reviewer';
}
