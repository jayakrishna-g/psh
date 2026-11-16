/**
 * Rank an MR's changed files so a reviewer can start where it matters.
 *
 * A large MR is mostly noise — lockfiles, generated clients, snapshots — and
 * the interesting part is a handful of files. This scores each file by how
 * much genuinely changed and how sensitive its path is, then drops the noise,
 * so "Important changes" is a short list rather than the whole diff reordered.
 *
 * Pure and dependency-free so the ranking can be tested directly rather than
 * inferred from the rendered list.
 */

import type { MergeRequestChange } from '../types';

/** Paths where a change deserves a closer look regardless of size. */
const SENSITIVE_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /(^|\/)(auth|authz|authentication|login|session)[^/]*\//i, reason: 'auth' },
  { pattern: /(^|\/)[^/]*(auth|token|secret|credential|password)[^/]*\.[a-z]+$/i, reason: 'credentials' },
  { pattern: /(^|\/)(migrations?|alembic)\//i, reason: 'data migration' },
  { pattern: /\.(tf|tfvars)$/i, reason: 'infrastructure' },
  { pattern: /(^|\/)(Dockerfile|docker-compose[^/]*\.ya?ml)$/i, reason: 'container build' },
  { pattern: /(^|\/)(cicd|\.github|\.gitlab-ci\.yml|Jenkinsfile)/i, reason: 'CI/CD' },
  { pattern: /(^|\/)(kustomization\.ya?ml|.*deployment\.ya?ml)$/i, reason: 'deployment' },
];

/** Files whose churn says nothing about intent. */
const NOISE_PATTERNS: ReadonlyArray<RegExp> = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|poetry\.lock|Cargo\.lock)$/i,
  /(^|\/)__snapshots__\//,
  /\.(snap|min\.js|min\.css|map)$/i,
  /(^|\/)(dist|build|vendor|node_modules)\//,
  /(^|\/)[^/]*\.(pb|generated)\.[a-z]+$/i,
];

export type ImportantChange = {
  path: string;
  added: number;
  removed: number;
  /** Why it surfaced — empty when it ranked purely on size. */
  reasons: string[];
  isNew: boolean;
  isDeleted: boolean;
  isRenamed: boolean;
};

export function isNoisePath(path: string): boolean {
  return NOISE_PATTERNS.some((pattern) => pattern.test(path));
}

export function sensitiveReasons(path: string): string[] {
  return SENSITIVE_PATTERNS.filter((entry) => entry.pattern.test(path)).map((entry) => entry.reason);
}

/** Count real +/- lines, ignoring the hunk headers a naive count includes. */
export function countDiffLines(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}

/**
 * Rank changes, most worth reading first.
 *
 * Sensitive paths always outrank pure churn, so a three-line auth change is
 * not buried under a thousand-line refactor. Noise is excluded unless nothing
 * else changed, because an empty list is worse than an honest one.
 */
export function rankImportantChanges(
  changes: MergeRequestChange[],
  limit = 12,
): ImportantChange[] {
  const scored = changes.map((change) => {
    const path = change.new_path || change.old_path;
    const { added, removed } = countDiffLines(change.diff ?? '');
    const reasons = sensitiveReasons(path);
    const churn = added + removed;
    // Sensitivity dominates; churn only breaks ties within a tier. The log
    // keeps a 2000-line file from outranking every sensitive change at once.
    const score = reasons.length * 10_000 + Math.log2(churn + 1) * 100;
    return {
      entry: {
        path,
        added,
        removed,
        reasons,
        isNew: Boolean(change.new_file),
        isDeleted: Boolean(change.deleted_file),
        isRenamed: Boolean(change.old_path && change.new_path && change.old_path !== change.new_path),
      },
      score,
      noise: isNoisePath(path),
    };
  });

  const signal = scored.filter((item) => !item.noise);
  const pool = signal.length > 0 ? signal : scored;

  return pool
    .sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path))
    .slice(0, limit)
    .map((item) => item.entry);
}
