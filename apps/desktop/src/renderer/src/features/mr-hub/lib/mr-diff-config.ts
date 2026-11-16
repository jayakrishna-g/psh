import type { MergeRequestChange } from '../types';

/** Show diffs on demand when an MR exceeds either threshold. */
export const MR_DIFF_LAZY_FILE_THRESHOLD = 18;
export const MR_DIFF_LAZY_LINE_THRESHOLD = 6500;

export function countDiffLineStats(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
  }
  return { additions, deletions };
}

export function changeDisplayPath(change: MergeRequestChange): string {
  return change.new_path || change.old_path;
}

export function changeStatus(change: MergeRequestChange): 'A' | 'D' | 'M' | 'R' {
  if (change.new_file) return 'A';
  if (change.deleted_file) return 'D';
  if (change.renamed_file) return 'R';
  return 'M';
}

export function totalDiffLines(changes: MergeRequestChange[]): number {
  return changes.reduce((sum, change) => sum + change.diff.split('\n').length, 0);
}

export function isLargeMr(changes: MergeRequestChange[]): boolean {
  if (changes.length === 0) return false;
  if (changes.length > MR_DIFF_LAZY_FILE_THRESHOLD) return true;
  return totalDiffLines(changes) > MR_DIFF_LAZY_LINE_THRESHOLD;
}
