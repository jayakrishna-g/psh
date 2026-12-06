/**
 * Settings → Storage as the runtime reports it (`/api/storage`): what Cairnly
 * keeps on the runtime's computer, this one or an SSH host, and what of it is
 * still used. The runtime measures and removes; clients only read.
 */

export type StorageNodeKind = 'directory' | 'file' | 'symlink' | 'other';

export type StorageNode = {
  name: string;
  /** Absolute path on the runtime's computer. */
  path: string;
  kind: StorageNodeKind;
  /** Space taken on disk (allocated blocks), hard links counted once. */
  bytes: number;
  /** Files (and links) at or below this node. */
  fileCount: number;
  /** Newest modification time at or below this node, in ms since the epoch. */
  modifiedAt: number | null;
  /**
   * Largest entries first. Absent on files and on folders the scan summed
   * without keeping their contents; scan that folder to look inside it.
   */
  children?: StorageNode[];
  /** Entries left out of `children` to keep the report small. */
  hiddenChildren?: { count: number; bytes: number };
  /** Some entries could not be read (permissions, a file removed mid-scan). */
  partial?: boolean;
};

export type StorageCategoryId =
  | 'runtime'
  | 'toolchain'
  | 'caches'
  | 'logs'
  | 'projects'
  | 'databases'
  | 'settings'
  | 'other';

export type StorageCategory = {
  id: StorageCategoryId;
  bytes: number;
  /** Top-level entries counted in this category, largest first. */
  paths: string[];
};

/**
 * What Cairnly knows about a path beyond its size: whether it is still used.
 * `label` names the user (`desktop 26.1009.2`), when known.
 */
export type StorageAnnotation = {
  usage: 'in-use' | 'unused';
  reason:
    | 'current-runtime'
    | 'running-runtime'
    | 'old-runtime'
    | 'active-logs'
    | 'inactive-logs'
    | 'rotated-log'
    /** A runtime folder from before the unified data folder layout; nothing reads it now. */
    | 'legacy-home';
  label?: string;
};

/** One chat's folder (transcript, attachments, working files) and the runtime's record of it. */
export type ChatFolderUsage = {
  workspaceId: string;
  chatId: string;
  path: string;
  bytes: number;
  modifiedAt: number | null;
  title: string | null;
  /** `active` or `archived`; null for a folder the runtime keeps no record of. */
  status: string | null;
  /** Last activity; for an archived chat, when it was archived. */
  updatedAt: string | null;
};

/** A project the runtime knows. `internal` ones are Cairnly's own, not user projects. */
export type StorageWorkspace = { id: string; root: string; internal: boolean };

export type StorageUsageReport = {
  root: string;
  /** The runtime's computer (`darwin`, `win32`, `linux`). */
  platform: string;
  scannedAt: number;
  durationMs: number;
  totalBytes: number;
  fileCount: number;
  /** The volume holding `root`, when the platform reports it. */
  disk: { totalBytes: number; freeBytes: number } | null;
  categories: StorageCategory[];
  tree: StorageNode;
  /** Cairnly data kept outside `root` (the old layout's runtime folder, overrides). */
  otherLocations: StorageNode[];
  /** Keyed by absolute path. */
  annotations: Record<string, StorageAnnotation>;
  /** The runtime version that answered, as named under `runtime/versions`. */
  currentRuntimeVersion: string | null;
  /** Every chat folder under `<data>/workspaces/<id>/chats`, measured whole. */
  chats: ChatFolderUsage[];
  workspaces: StorageWorkspace[];
};

/** What Storage may remove: things Cairnly no longer uses. */
export type StorageRemovableReason = 'old-runtime' | 'inactive-logs' | 'rotated-log' | 'legacy-home';

/** How far a removal got: paths finished (removed or failed) of those it started on. */
export type StorageRemovalProgress = {
  done: number;
  total: number;
  freedBytes: number;
};

export type StorageRemovalResult = {
  removed: Array<{ path: string; bytes: number | null }>;
  /** Left in place, with why: in use, written moments ago, not removable, or failed. */
  kept: Array<{ path: string; reason: 'in-use' | 'recently-written' | 'not-removable' | 'failed'; detail?: string }>;
  freedBytes: number;
};

/** A removal running in the runtime, polled until `finished`. */
export type StorageRemovalJob = StorageRemovalProgress & {
  id: string;
  finished: boolean;
  result: StorageRemovalResult | null;
};

/** A git worktree Cairnly made, under `~/.cairnly-workspaces/worktrees/<repo>-<hash>/<name>`. */
export type WorktreeFolderUsage = {
  path: string;
  /** The folder name: the worktree's name when it was made. */
  name: string;
  /** The repository it belongs to, from its git files; null when they are unreadable. */
  repositoryRoot: string | null;
  /** The checked-out branch; null when detached or unreadable. */
  branch: string | null;
  bytes: number;
  fileCount: number;
  modifiedAt: number | null;
};

export type StorageWorktreesReport = {
  root: string;
  scannedAt: number;
  worktrees: WorktreeFolderUsage[];
};
