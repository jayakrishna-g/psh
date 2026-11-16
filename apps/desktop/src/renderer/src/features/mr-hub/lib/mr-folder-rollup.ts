import type { MergeRequestChange } from '../types';
import { changeDisplayPath, changeStatus } from './mr-diff-config';

const ROOT = '(root)';
const SAMPLE_CAP = 5;

export interface FolderRollupGroup {
  folder: string;
  files: number;
  added: number;
  deleted: number;
  renamed: number;
  modified: number;
  samplePaths: string[];
}

function folderKey(path: string, depth: number): string {
  const parts = path.split('/').filter(Boolean);
  if (parts.length <= 1) return ROOT;
  return parts.slice(0, Math.min(depth, parts.length - 1 || 1)).join('/') || ROOT;
}

/** Prefer 2-level keys when every changed file shares a single top directory. */
export function chooseRollupDepth(paths: string[]): number {
  const tops = new Set<string>();
  for (const path of paths) {
    const parts = path.split('/').filter(Boolean);
    if (parts.length <= 1) {
      tops.add(ROOT);
      continue;
    }
    tops.add(parts[0]!);
  }
  if (tops.size === 1 && !tops.has(ROOT)) return 2;
  return 1;
}

export function buildFolderRollup(changes: MergeRequestChange[]): FolderRollupGroup[] {
  if (changes.length === 0) return [];

  const paths = changes.map(changeDisplayPath);
  const depth = chooseRollupDepth(paths);
  const groups = new Map<string, FolderRollupGroup>();

  for (const change of changes) {
    const path = changeDisplayPath(change);
    const key = folderKey(path, depth);
    let group = groups.get(key);
    if (!group) {
      group = {
        folder: key,
        files: 0,
        added: 0,
        deleted: 0,
        renamed: 0,
        modified: 0,
        samplePaths: [],
      };
      groups.set(key, group);
    }
    group.files += 1;
    const status = changeStatus(change);
    if (status === 'A') group.added += 1;
    else if (status === 'D') group.deleted += 1;
    else if (status === 'R') group.renamed += 1;
    else group.modified += 1;
    if (group.samplePaths.length < SAMPLE_CAP) {
      group.samplePaths.push(path);
    }
  }

  return [...groups.values()].sort(
    (a, b) => b.files - a.files || a.folder.localeCompare(b.folder),
  );
}

/** Compact text block for agent context (no diffs). */
export function formatFolderRollup(changes: MergeRequestChange[]): string {
  const groups = buildFolderRollup(changes);
  if (groups.length === 0) {
    return 'Folder change rollup: (no file changes reported).';
  }

  const lines = [
    `Folder change rollup (${changes.length} files, ${groups.length} folders/modules):`,
  ];
  for (const group of groups) {
    const bits = [
      `${group.files} file${group.files === 1 ? '' : 's'}`,
      group.added ? `+${group.added} new` : null,
      group.deleted ? `${group.deleted} deleted` : null,
      group.renamed ? `${group.renamed} renamed` : null,
      group.modified ? `${group.modified} modified` : null,
    ].filter(Boolean);
    lines.push(`- ${group.folder}: ${bits.join(', ')}`);
    if (group.samplePaths.length > 0) {
      const more =
        group.files > group.samplePaths.length
          ? ` (+${group.files - group.samplePaths.length} more)`
          : '';
      lines.push(`  e.g. ${group.samplePaths.join(', ')}${more}`);
    }
  }
  return lines.join('\n');
}
