/**
 * Renderer-side reading of a storage report: find nodes, name the entries
 * people don't recognise, and sum what Cairnly no longer uses. Paths come from the
 * main process with the platform's own separators; nothing here joins paths.
 */

import type {
  StorageAnnotation,
  StorageCategoryId,
  StorageNode,
  StorageRemovableReason,
  StorageUsageReport,
} from 'cairnly-runtime-bindings/storage';

/** `path` is `parent` or inside it, on either separator. */
export function isSameOrInside(parent: string, path: string): boolean {
  return path === parent || path.startsWith(`${parent}/`) || path.startsWith(`${parent}\\`);
}

export function findStorageNode(tree: StorageNode, path: string): StorageNode | null {
  if (tree.path === path) return tree;
  for (const child of tree.children ?? []) {
    if (isSameOrInside(child.path, path)) return findStorageNode(child, path);
  }
  return null;
}

/** `runtime/versions` for `<root>/runtime/versions`, `/`-separated on every platform. */
export function relativeStoragePath(root: string, path: string): string {
  if (path === root) return '';
  return path.slice(root.length + 1).replace(/\\/g, '/');
}

/** Translation keys naming well-known entries of the data home. */
const KNOWN_ENTRIES: Readonly<Record<string, string>> = {
  runtime: 'storage_item_runtime',
  'runtime/versions': 'storage_item_runtime_versions',
  'runtime/toolchain': 'storage_item_toolchain',
  'runtime/cache': 'storage_item_download_cache',
  'runtime/remote-toolchain-cache': 'storage_item_remote_tools',
  'runtime/instances': 'storage_item_runtime_instances',
  'runtime/registry': 'storage_item_runtime_registry',
  logs: 'storage_item_logs',
  'logs/runtime': 'storage_item_runtime_logs',
  'logs/desktop': 'storage_item_desktop_logs',
  'logs/desktop/ssh-connections': 'storage_item_ssh_logs',
  workspaces: 'storage_item_workspaces',
  'virtual-workspaces': 'storage_item_virtual_workspaces',
  memory: 'storage_item_memory',
  cache: 'storage_item_cache',
  secrets: 'storage_item_secrets',
  'auth-store': 'storage_item_auth',
  'model-recovery.db': 'storage_item_model_recovery',
  'stream-sessions.db': 'storage_item_stream_sessions',
  'cairnly.db': 'storage_item_database',
  'llm-registry.sqlite3': 'storage_item_llm_registry',
  'permissions.json': 'storage_item_permissions',
};

/** The key for an entry's friendly name and description (`<key>` and `<key>_desc`). */
export function knownEntryKey(root: string, path: string): string | null {
  const relative = relativeStoragePath(root, path);
  const known = KNOWN_ENTRIES[relative];
  if (known) return known;
  // SQLite's journal files belong to their database; backups to the app database.
  if (/-(?:wal|shm|journal)$/.test(relative) && KNOWN_ENTRIES[relative.replace(/-(?:wal|shm|journal)$/, '')]) {
    return 'storage_item_db_journal';
  }
  if (/\.bak$/.test(relative)) return 'storage_item_db_backup';
  return null;
}

/**
 * The category a path counts toward. A folder holding several categories,
 * such as `runtime/`, takes the one that fills most of it.
 */
export function categoryForPath(report: StorageUsageReport, path: string): StorageCategoryId | null {
  for (const category of report.categories) {
    if (category.paths.some((entry) => isSameOrInside(entry, path))) return category.id;
  }
  // Categories come largest first, so the first one inside `path` fills most of it.
  for (const category of report.categories) {
    if (category.paths.some((entry) => isSameOrInside(path, entry))) return category.id;
  }
  return null;
}

export type UnusedSummary = {
  reason: StorageRemovableReason;
  count: number;
  bytes: number;
  /** The entries, to remove them together. */
  paths: string[];
  /** Where the entries are: the folder to open to see them. */
  parentPath: string | null;
};

/** The reasons Settings → Storage can remove an entry for; the rest only describe it. */
export function removableReason(annotation: StorageAnnotation | undefined): StorageRemovableReason | null {
  if (annotation?.usage !== 'unused') return null;
  if (annotation.reason === 'old-runtime' || annotation.reason === 'inactive-logs'
    || annotation.reason === 'rotated-log' || annotation.reason === 'legacy-home') {
    return annotation.reason;
  }
  return null;
}

/**
 * Space taken by entries Cairnly no longer uses, by reason. Rotated logs inside a
 * folder already counted as inactive are not counted twice.
 */
export function summarizeUnused(report: StorageUsageReport): UnusedSummary[] {
  const byReason = new Map<StorageRemovableReason, UnusedSummary>();
  const counted: string[] = [];
  const visit = (node: StorageNode, parent: StorageNode | null) => {
    const reason = removableReason(report.annotations[node.path]);
    if (reason && !counted.some((path) => isSameOrInside(path, node.path))) {
      counted.push(node.path);
      const summary = byReason.get(reason)
        ?? { reason, count: 0, bytes: 0, paths: [], parentPath: parent?.path ?? null };
      summary.count += 1;
      summary.bytes += node.bytes;
      summary.paths.push(node.path);
      byReason.set(reason, summary);
    }
    for (const child of node.children ?? []) visit(child, node);
  };
  for (const tree of [report.tree, ...report.otherLocations]) visit(tree, null);
  return [...byReason.values()].sort((left, right) => right.bytes - left.bytes);
}
