import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import type { GitServices } from '../services/git.js';
import { resolveGitTarget } from './git-utils.js';

export function registerGitBranchIpc(git: GitServices): void {
  ipcMain.handle(IPC.gitBranches, async (_e, { workspaceId }: { workspaceId: string }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.branch.branches(target);
  });

  ipcMain.handle(IPC.gitCheckout, async (_e, { workspaceId, branch }: {
    workspaceId: string;
    branch: string;
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    await git.branch.checkout(target, branch);
  });

  ipcMain.handle(IPC.gitCreateBranch, async (_e, { workspaceId, branch, baseRef }: {
    workspaceId: string;
    branch: string;
    baseRef?: string;
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.branch.create(target, branch, baseRef);
  });

  ipcMain.handle(IPC.gitLog, async (_e, { workspaceId, count }: {
    workspaceId: string;
    count?: number;
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.branch.log(target, count);
  });
}
