import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import type { GitServices } from '../services/git.js';
import { resolveGitTarget } from './git-utils.js';

export function registerGitStatusIpc(git: GitServices): void {
  ipcMain.handle(
    IPC.refreshWorkspaceGitStates,
    async (_e, { workspaceIds }: { workspaceIds: string[] }) => (
      git.repositoryIdentity.statesMany(workspaceIds)
    ),
  );

  ipcMain.handle(
    IPC.refreshWorkspaceGitIdentity,
    async (_e, { workspaceId }: { workspaceId: string }) => git.repositoryIdentity.refresh(workspaceId),
  );

  ipcMain.handle(
    IPC.refreshWorkspaceGitIdentities,
    async (_e, { workspaceIds }: { workspaceIds: string[] }) => (
      git.repositoryIdentity.refreshMany(workspaceIds)
    ),
  );

  ipcMain.handle(IPC.gitStatus, async (_e, { workspaceId }: { workspaceId: string }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.status.status(target);
  });

  ipcMain.handle(IPC.gitBranchInfo, async (_e, { workspaceId }: { workspaceId: string }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.status.branchInfo(target);
  });
}
