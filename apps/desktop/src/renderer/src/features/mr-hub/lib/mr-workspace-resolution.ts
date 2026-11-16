import type { WorkspaceGitIdentity, WorkspaceGitRemote } from '@shared/workspace-types';
import { workspaceGitRemoteMatches } from '@shared/workspace-git';

export type MrWorkspaceCandidate = {
  id: string;
  label: string;
  workspaceRoot: string;
  kind: 'local' | 'ssh';
  updatedAt: string;
  hostId?: string;
  hostLabel?: string;
  connected: boolean;
  gitIdentity: WorkspaceGitIdentity | null;
  isWorktree?: boolean;
};

export type MrWorkspaceResolution =
  | { kind: 'workspace'; workspace: MrWorkspaceCandidate; remote: WorkspaceGitRemote }
  | { kind: 'repository'; workspace: MrWorkspaceCandidate; remote: WorkspaceGitRemote }
  | { kind: 'checkout' };

function matchingOrigin(
  candidate: MrWorkspaceCandidate,
  repository: Pick<WorkspaceGitRemote, 'host' | 'projectPath'>,
): WorkspaceGitRemote | null {
  return candidate.gitIdentity?.remotes.find(
    (remote) => remote.name === 'origin' && workspaceGitRemoteMatches(remote, repository),
  ) ?? null;
}

function ranked(candidates: MrWorkspaceCandidate[]): MrWorkspaceCandidate[] {
  return [...candidates].sort((left, right) => {
    // A base repository is a safer source for a new worktree than another
    // managed worktree. Preserve recency within each group.
    if (Boolean(left.isWorktree) !== Boolean(right.isWorktree)) {
      return left.isWorktree ? 1 : -1;
    }
    return right.updatedAt.localeCompare(left.updatedAt);
  });
}

/** Resolve an MR into the existing workspace index; no durable MR binding. */
export function resolveMrWorkspace(
  candidates: MrWorkspaceCandidate[],
  repository: Pick<WorkspaceGitRemote, 'host' | 'projectPath'>,
  sourceBranch: string,
): MrWorkspaceResolution {
  const matches = ranked(candidates.filter((candidate) => matchingOrigin(candidate, repository)));
  const existing = matches.find(
    (candidate) => candidate.connected && candidate.gitIdentity?.branch === sourceBranch,
  );
  if (existing) {
    return { kind: 'workspace', workspace: existing, remote: matchingOrigin(existing, repository)! };
  }

  // The existing worktree lifecycle is local-only. A remote repository with
  // no workspace on the branch falls back to the current remote checkout flow.
  const repositoryWorkspace = matches.find(
    (candidate) => candidate.kind === 'local' && candidate.connected,
  );
  if (repositoryWorkspace) {
    return {
      kind: 'repository',
      workspace: repositoryWorkspace,
      remote: matchingOrigin(repositoryWorkspace, repository)!,
    };
  }
  return { kind: 'checkout' };
}
