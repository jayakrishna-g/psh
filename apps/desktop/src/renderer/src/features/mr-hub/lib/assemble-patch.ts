// Build a unified-diff patch string that PierreDiffViewer accepts in
// multi-file mode from the GitLab /changes response.

import type { MergeRequestChange } from '../types';

/** GitLab's per-change `diff` field omits the `diff --git`/`---`/`+++`
 * headers that `parseRenderablePatch` expects. We synthesize a minimal
 * header per file so each file shows up correctly in the diff viewer. */
function fileHeader(change: MergeRequestChange): string {
  const oldPath = change.old_path || change.new_path;
  const newPath = change.new_path || change.old_path;
  const lines: string[] = [`diff --git a/${oldPath} b/${newPath}`];
  if (change.new_file) lines.push('new file mode 100644');
  else if (change.deleted_file) lines.push('deleted file mode 100644');
  else if (change.renamed_file) {
    lines.push(`rename from ${oldPath}`, `rename to ${newPath}`);
  }
  if (change.deleted_file) {
    lines.push(`--- a/${oldPath}`, '+++ /dev/null');
  } else if (change.new_file) {
    lines.push('--- /dev/null', `+++ b/${newPath}`);
  } else {
    lines.push(`--- a/${oldPath}`, `+++ b/${newPath}`);
  }
  return lines.join('\n') + '\n';
}

function alreadyHasGitHeader(diff: string): boolean {
  return diff.trimStart().startsWith('diff --git ') || diff.trimStart().startsWith('---');
}

export function assembleUnifiedPatch(changes: MergeRequestChange[]): string {
  const parts: string[] = [];
  for (const change of changes) {
    parts.push(assembleFilePatch(change));
  }
  return parts.join('');
}

export function assembleFilePatch(change: MergeRequestChange): string {
  const parts: string[] = [];
  if (alreadyHasGitHeader(change.diff)) {
    parts.push(change.diff);
  } else {
    parts.push(fileHeader(change));
    parts.push(change.diff);
  }
  if (!parts[parts.length - 1]?.endsWith('\n')) parts.push('\n');
  return parts.join('');
}
