import type { WorkspaceManager } from '../../workspaces/workspace-manager.js';
import type { WorkspaceRuntimeResolver } from '../filesystem/runtime.js';
import { RuntimeGitTransport } from './runtime.js';
import { GitBranchService } from './branch.js';
import { GitDiffReader } from './diff.js';
import { GitLabMergeRequestService } from './gitlab-mr.js';
import { GitIndexService } from './index-service.js';
import { GitWorkspaceResolver } from './resolver.js';
import { GitShipService } from './ship.js';
import { GitStatusReader } from './status.js';
import { GitWorktreeService } from './worktree.js';
import { WorkspaceRepositoryIdentityService } from './repository-identity.js';

export type GitServices = ReturnType<typeof createGitServices>;

export function createGitServices(ws: WorkspaceManager, resolveRuntime: WorkspaceRuntimeResolver) {
  const resolver = new GitWorkspaceResolver(ws);
  const runtime = new RuntimeGitTransport(resolveRuntime);
  const status = new GitStatusReader(runtime);
  const diff = new GitDiffReader(runtime);
  const index = new GitIndexService(runtime);
  const branch = new GitBranchService(runtime);
  const worktree = new GitWorktreeService(runtime);
  const gitlab = new GitLabMergeRequestService(runtime);
  const ship = new GitShipService(runtime);
  const repositoryIdentity = new WorkspaceRepositoryIdentityService(runtime, (client) => ws.migrateLegacyGitMetadata(client));

  return {
    resolver,
    runtime,
    status,
    diff,
    index,
    branch,
    worktree,
    gitlab,
    ship,
    repositoryIdentity,
  };
}
