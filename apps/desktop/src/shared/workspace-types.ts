import type { WorkspaceSummary } from 'cairnly-runtime-bindings/types';
import type { WorkspaceAppearance } from './workspace-appearance.js';

export const EXPLORATION_WORKSPACE_CATEGORIES = [
  'general',
  'academic-research',
  'presentation',
  'writing',
] as const;

export type ExplorationWorkspaceCategory = string;

/** Sanitized Git remote identity returned by Runtime for workspace matching. */
export type WorkspaceGitRemote = {
  name: string;
  /** Credential-free remote URL. Never contains a PAT or password. */
  url: string;
  /** Lowercase host, including a non-default port when present. */
  host: string;
  /** Canonical repository path without a leading slash or trailing `.git`. */
  projectPath: string;
};

/**
 * Last Git identity observed for a workspace. React Query caches it for display;
 * callers must refresh before making an actionable MR/checkout decision.
 */
export type WorkspaceGitIdentity = {
  remotes: WorkspaceGitRemote[];
  branch: string | null;
  detached: boolean;
  /**
   * Last-observed Git topology. True when this workspace's Git directory is
   * distinct from the repository's common directory, including worktrees
   * created outside Cairnly. Optional for compatibility with existing records.
   */
  isWorktree?: boolean;
  /**
   * The repository's shared Git directory, the same for a main checkout and
   * every worktree of it. Optional: older records and some callers omit it.
   */
  gitCommonDir?: string;
  upstream?: {
    remote: string;
    branch: string;
  };
  inspectedAt: string;
};

export type DesktopWorkspaceSummary = WorkspaceSummary & {
  /** Internal storage for no-project conversations, not a user project. */
  is_projectless?: boolean;
  /**
   * Desktop-owned classification. Undefined only when talking to an older
   * preload that predates this field; null means explicitly not Exploration.
   */
  exploration_category?: ExplorationWorkspaceCategory | null;
  git_identity?: WorkspaceGitIdentity | null;
  git_error?: string | null;
  /**
   * Whether the project is a Git repository, as the runtime reported it.
   * `null` while that has not been answered yet — a plain folder is
   * indistinguishable from "not inspected" until the query settles, and
   * Git-only actions must not be offered on a guess.
   */
  is_git_repository?: boolean | null;
  /** User-chosen sidebar icon/color; null or undefined means the default. */
  appearance?: WorkspaceAppearance | null;
};

/** A deleted local workspace, waiting in the recycle bin. */
export type DesktopRemovedWorkspaceSummary = DesktopWorkspaceSummary & {
  /** When it was deleted (ISO). */
  removed_at: string;
  /** False once the folder is gone from disk: then it cannot come back. */
  folder_exists: boolean;
};

export type DeleteLocalWorkspaceRequest = {
  force?: boolean;
};

export type DeleteLocalWorkspaceResult =
  | { status: 'removed' }
  | {
      status: 'requires_confirmation';
      reason: 'active_agents';
      activeAgentCount: number;
    };

export const EXPLORATION_WORKSPACE_CATEGORY_LABELS: Record<string, string> = {
  general: 'General',
  'academic-research': 'Academic Research',
  presentation: 'Presentation',
  writing: 'Writing',
};

export function isExplorationWorkspaceCategory(
  value: unknown,
): value is ExplorationWorkspaceCategory {
  return (
    typeof value === 'string' &&
    /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(value) &&
    value.length <= 128
  );
}

export type WorkspaceRepositoryState = import('cairnly-runtime-bindings/git').RuntimeWorkspaceRepositoryState & { runtimeUrl: string | null };
