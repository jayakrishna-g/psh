import type { GitServices } from '../services/git.js';
import type { GitTarget } from '../services/git/types.js';

export function resolveGitTarget(git: GitServices, workspaceId: string): GitTarget {
  const target = git.resolver.resolve(workspaceId);
  if (!target) throw new Error(`Workspace ${workspaceId} not found`);
  return target;
}

