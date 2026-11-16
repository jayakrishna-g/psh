import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import type { WorktreeCreateRequest, WorktreeRemoveRequest } from '../../shared/git-types.js';
import type { GitServices } from '../services/git.js';
import { resolveGitTarget } from './git-utils.js';

export function registerGitWorktreeIpc(git: GitServices): void {
  ipcMain.handle(IPC.gitWorktreeList, async (_e, { workspaceId }: { workspaceId: string }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.worktree.list(target);
  });

  ipcMain.handle(IPC.gitWorktreeCreate, async (_e, { workspaceId, request }: {
    workspaceId: string;
    request: WorktreeCreateRequest;
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.worktree.create(target, request);
  });

  ipcMain.handle(IPC.gitWorktreeRemove, async (_e, { workspaceId, request }: {
    workspaceId: string;
    request: WorktreeRemoveRequest;
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.worktree.remove(target, request);
  });
}

