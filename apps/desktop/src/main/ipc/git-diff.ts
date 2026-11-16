import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import type { GitServices } from '../services/git.js';
import { resolveGitTarget } from './git-utils.js';

export function registerGitDiffIpc(git: GitServices): void {
  ipcMain.handle(IPC.gitFilePatch, async (_e, { workspaceId, filePath, status, fullContext, comparisonRef }: {
    workspaceId: string;
    filePath: string;
    status: string;
    fullContext?: boolean;
    comparisonRef?: string;
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.diff.filePatch(target, filePath, status, Boolean(fullContext), comparisonRef);
  });

  ipcMain.handle(IPC.gitFilePatchInfo, async (_e, { workspaceId, filePath, status, fullContext, comparisonRef }: {
    workspaceId: string;
    filePath: string;
    status: string;
    fullContext?: boolean;
    comparisonRef?: string;
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.diff.filePatchInfo(target, filePath, status, Boolean(fullContext), comparisonRef);
  });

  ipcMain.handle(IPC.gitAllChangesPatch, async (_e, { workspaceId }: { workspaceId: string }) => {
    const target = resolveGitTarget(git, workspaceId);
    return git.diff.allChangesPatch(target);
  });
}
