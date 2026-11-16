import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import type { GitMergeRequestRequest } from '../../shared/git-types.js';
import type { GitServices } from '../services/git.js';
import { resolveGitTarget } from './git-utils.js';

export function registerGitLabIpc(git: GitServices): void {
  ipcMain.handle(IPC.gitlabStatus, async (_e, { workspaceId }: { workspaceId: string }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.gitlab.status(target);
  });

  ipcMain.handle(IPC.gitlabCreateMergeRequest, async (_e, { workspaceId, request }: {
    workspaceId: string;
    request: GitMergeRequestRequest;
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.gitlab.create(target, request);
  });
}

