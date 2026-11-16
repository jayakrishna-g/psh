import type { GitServices } from '../services/git.js';
import { registerGitBranchIpc } from './git-branch.js';
import { registerGitDiffIpc } from './git-diff.js';
import { registerGitIndexIpc } from './git-index.js';
import { registerGitShipIpc } from './git-ship.js';
import { registerGitStatusIpc } from './git-status.js';
import { registerGitWorktreeIpc } from './git-worktree.js';
import { registerGitLabIpc } from './gitlab.js';

export function registerGitIpc(git: GitServices): void {
  registerGitStatusIpc(git);
  registerGitDiffIpc(git);
  registerGitBranchIpc(git);
  registerGitIndexIpc(git);
  registerGitWorktreeIpc(git);
  registerGitShipIpc(git);
  registerGitLabIpc(git);
}
