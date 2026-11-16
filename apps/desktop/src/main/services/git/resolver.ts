import type { WorkspaceManager } from '../../workspaces/workspace-manager.js';
import type { GitTarget } from './types.js';

export class GitWorkspaceResolver {
  constructor(private readonly ws: WorkspaceManager) {}

  resolve(workspaceId: string): GitTarget | null {
    return this.ws.getLocalWorkspaceById(workspaceId) || this.ws.getRemoteWorkspaceById(workspaceId)
      ? { workspaceId }
      : null;
  }
}
