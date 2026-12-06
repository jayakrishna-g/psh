/**
 * Shared Runtime Git contracts used by Desktop and other Runtime clients.
 * Domain routes live in local_runtime/git/http_router.py.
 */

export type GitFile = {
  /** Selected nested repository and diff area for workbench navigation. */
  repositoryPath?: string;
  area?: 'all' | 'staged' | 'unstaged';
  status: 'M' | 'A' | 'D' | 'R' | 'U' | '?';
  /** Repository-relative path used by Git mutations and diffs. */
  path: string;
  /** Explorer-relative path; null when outside a nested workspace. */
  workspacePath?: string | null;
  old_path?: string;
  indexStatus?: string;
  workingTreeStatus?: string;
  staged?: boolean;
  unstaged?: boolean;
  conflicted?: boolean;
};

export type GitDiffStats = {
  additions: number;
  deletions: number;
};

/** Repository status returned by the registered workspace Git API. */
export type GitStatus = {
  is_repo: boolean;
  branch: string;
  upstream?: string | null;
  ahead?: number;
  behind?: number;
  hasUpstream?: boolean;
  diffStats?: GitDiffStats;
  files: GitFile[];
};

/** Ahead/behind display derived from the same Runtime status snapshot. */
export type BranchInfo = {
  branch: string;
  ahead: number;
  behind: number;
  upstream: string | null;
};

/** File diff content — returned by /api/git/diff (on-demand) */
export type FileDiff = {
  original: string; // HEAD version (empty for new/untracked files)
  modified: string; // Working-tree version (empty for deleted files)
  // No language field — derived client-side via languageFromPath()
};

/** Branch list — returned by /api/git/branches */
export type BranchList = {
  current: string;
  branches: string[];
  /** Local and remote refs suitable as a diff comparison target. */
  comparisonRefs?: string[];
};

export type GitCommit = {
  hash: string;
  message: string;
  author: string;
  date: string;
};

export type GitGraphCommit = GitCommit & {
  parents: string[];
  refs: string[];
  isHead: boolean;
};
export type GitGraphPage = { commits: GitGraphCommit[]; hasMore: boolean };
export type WorkspaceGitRepositories = {
  gitAvailable: boolean;
  repositories: Array<{ path: string; name: string; root: string; branch: string | null; detached: boolean; repositoryId: string }>;
  truncated: boolean;
  errors: Array<{ path: string; message: string }>;
};

export type GitFilePatch = {
  path: string;
  patch: string;
  sizeBytes: number;
  tooLarge: boolean;
  binary: boolean;
};

export type GitPatchSummary = {
  patch: string;
  sizeBytes: number;
  tooLarge: boolean;
  fileCount: number;
};

export type GitWorktree = {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
  lockReason?: string;
  pruneReason?: string;
};

export type WorktreeCreateRequest = {
  baseRef?: string;
  branchName?: string;
  path: string;
  lock?: boolean;
  lockReason?: string;
};

export type WorktreeRemoveRequest = {
  path: string;
  force?: boolean;
};

export type CreateWorktreeWorkspaceRequest = {
  workspaceName: string;
  branchName: string;
  location?: string;
  /** Optional base used when the branch does not already exist locally. */
  baseRef?: string;
  /** Allow attaching the new worktree to an existing local branch. */
  allowExistingBranch?: boolean;
  /** Fetch this remote's branch before resolving baseRef (MR Hub flow). */
  fetchRemote?: string;
};

export type GitCommitRequest = {
  message: string;
  files?: string[];
  all?: boolean;
};

export type GitDiscardFile = {
  path: string;
  status: GitFile['status'];
};

export type GitPushRequest = {
  remote?: string;
  branch?: string;
  setUpstream?: boolean;
};

export type GitMergeRequestRequest = {
  title: string;
  description?: string;
  targetBranch?: string;
  sourceBranch?: string;
  draft?: boolean;
};

export type GitShipAction = 'commit' | 'push' | 'commit_push' | 'create_mr' | 'commit_push_mr';

export type GitShipRequest = {
  action: GitShipAction;
  commitMessage?: string;
  files?: string[];
  all?: boolean;
  push?: GitPushRequest;
  /** The title is optional here: the runtime falls back to the commit
   *  message, then the branch. */
  mergeRequest?: Omit<GitMergeRequestRequest, 'title'> & { title?: string };
};

export type GitActionStep = {
  id: string;
  label: string;
  status: 'pending' | 'running' | 'success' | 'failed' | 'skipped';
  detail?: string;
};

export type GitShipResult = {
  action: GitShipAction;
  steps: GitActionStep[];
  commitSha?: string;
  pushed?: boolean;
  mergeRequestUrl?: string;
};

export type GitLabStatus = {
  installed: boolean;
  authenticated: boolean;
  detail: string | null;
};

export type RuntimeRepositoryIdentity = {
  /** Host-local identity shared by every linked worktree. */
  repositoryId: string;
  root: string;
  gitCommonDir: string;
  remotes: Array<{ name: string; url: string; host: string; projectPath: string }>;
  branch: string | null;
  detached: boolean;
  isWorktree: boolean;
  upstream?: { remote: string; branch: string };
  inspectedAt: string;
};

export type RuntimeRepositoryCatalog = {
  workspaces: Array<{
    workspaceId: string;
    workspaceRoot: string;
    identity: RuntimeRepositoryIdentity | null;
    worktree: RuntimeWorktreeDescriptor | null;
    error: string | null;
  }>;
  repositories: Array<{
    repositoryId: string;
    gitCommonDir: string;
    remotes: RuntimeRepositoryIdentity['remotes'];
    workspaceIds: string[];
    worktrees: GitWorktree[];
  }>;
};

export type RuntimeWorktreeDescriptor = {
  sourceWorkspaceId: string | null;
  sourceWorkspaceRoot: string;
  gitCommonDir: string;
  branch: string;
  baseRef: string | null;
  path: string;
  workspaceName: string;
  worktreeId: string;
  creationId?: string;
};

export type GitLabCloneRequest = {
  configuredGitlabUrl: string;
  cloneUrl: string;
  cloneRoot: string;
  projectPath: string;
  token: string;
};

export type RuntimeCloneResult = {
  workspaceId: string;
  workspaceRoot: string;
};

export type RuntimeWorktreeWorkspaceResult = {
  workspaceId: string;
  workspaceRoot: string;
  worktree: RuntimeWorktreeDescriptor;
  gitWorktree: GitWorktree;
  warnings: string[];
};

export type GitMrCheckoutRequest = {
  projectId: number;
  mrIid: number;
  cloneUrl: string;
  sourceBranch?: string;
  token?: string;
  legacyRoot?: string;
};
export type GitMrCheckoutListRequest = { cloneUrl?: string; legacyRoot?: string };
export type GitMrCheckoutRemoveRequest = { checkoutId: string; legacyRoot?: string };

/**
 * What removing a worktree Cairnly made under `~/.cairnly-workspaces/worktrees` loses:
 * its changed and untracked files (the first few of each, with full counts)
 * and how many ignored ones. Its commits stay in the repository.
 */
export type RuntimeManagedWorktreeStatus = {
  branch: string | null;
  changedCount: number;
  changed: string[];
  untrackedCount: number;
  untracked: string[];
  ignoredCount: number;
  /** Agents working in projects in the worktree; removing it stops them. */
  activeAgentCount: number;
};
export type GitMrCheckoutLocation = {
  projectId: number;
  mrIid: number;
  worktreePath: string;
  cacheRepoPath: string;
  checkoutId: string;
  cloneUrl: string;
  exists: boolean;
};
export type GitMrCheckoutResult = GitMrCheckoutLocation & {
  warnings: string[];
  workspaceId: string;
  ref: string;
  fetchedFrom: 'mr-ref' | 'source-branch';
};

/** Import-only contract for Desktop records written before Runtime owned Git. */
export type LegacyWorktreeDescriptor = {
  sourceWorkspaceId: string;
  sourceWorkspaceRoot: string;
  gitCommonDir: string;
  path: string;
  branch: string;
  baseRef: string;
};
export type WorktreeMetadataAdoption = {
  status: 'adopted' | 'already_owned' | 'obsolete';
  worktree: RuntimeWorktreeDescriptor | null;
};
export type RuntimeWorkspaceRepositoryState = RuntimeRepositoryCatalog['workspaces'][number];

/** Automatic discovery is shallow by default; explicit paths bypass exclusions. */
export interface GitRepositoryDiscoveryOptions {
  maxDepth?: number;
  ignoredFolders?: string[];
  scanRepositories?: string[];
}

export type GitCommitFile = { path: string; status: string; oldPath?: string };
