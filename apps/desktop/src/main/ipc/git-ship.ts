import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import type { GitPushRequest, GitShipRequest } from '../../shared/git-types.js';
import type { GitServices } from '../services/git.js';
import { resolveGitTarget } from './git-utils.js';

export function registerGitShipIpc(git: GitServices): void {
  ipcMain.handle(IPC.gitPush, async (_e, { workspaceId, request }: {
    workspaceId: string;
    request?: GitPushRequest;
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    await git.ship.push(target, request);
  });

  ipcMain.handle(IPC.gitShip, async (_e, { workspaceId, request }: {
    workspaceId: string;
    request: GitShipRequest;
  }) => {
    const target = resolveGitTarget(git, workspaceId);
    const result = await git.ship.run(target, request);
    return result;
  });
}
