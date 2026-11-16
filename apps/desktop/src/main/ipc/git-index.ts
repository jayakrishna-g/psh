import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import type { GitCommitRequest, GitDiscardFile } from '../../shared/git-types.js';
import type { GitServices } from '../services/git.js';
import { resolveGitTarget } from './git-utils.js';

export function registerGitIndexIpc(git: GitServices): void {
  ipcMain.handle(IPC.gitStageFiles, async (_e, { workspaceId, files }: {
    workspaceId: string;
    files: string[];
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.index.stage(target, files);
  });

  ipcMain.handle(IPC.gitUnstageFiles, async (_e, { workspaceId, files }: {
    workspaceId: string;
    files: string[];
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.index.unstage(target, files);
  });

  ipcMain.handle(IPC.gitDiscardFiles, async (_e, { workspaceId, files }: {
    workspaceId: string;
    files: GitDiscardFile[];
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.index.discard(target, files);
  });

  ipcMain.handle(IPC.gitStageHunk, async (_e, { workspaceId, hunkPatch, reverse }: {
    workspaceId: string;
    hunkPatch: string;
    reverse?: boolean;
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    return reverse
      ? git.index.unstageHunk(target, hunkPatch)
      : git.index.stageHunk(target, hunkPatch);
  });

  ipcMain.handle(IPC.gitCommit, async (_e, { workspaceId, request }: {
    workspaceId: string;
    request: GitCommitRequest;
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.index.commit(target, request);
  });
}
