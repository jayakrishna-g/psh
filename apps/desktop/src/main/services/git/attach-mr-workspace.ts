import type { SpaceRuntimeOwner } from '../../../shared/space-types.js';
import type { SSHService } from '../../ssh/service.js';
import type { Orchestrator } from '../../workspaces/orchestrator.js';
import type { RuntimeHostGitTransport } from './runtime.js';

export type AttachMrWorkspaceRequest = {
  owner: SpaceRuntimeOwner;
  hostId?: string;
  workspaceRoot: string;
  label: string;
};

/** Attach navigation metadata without reconnecting or taking project focus. */
export class MrWorkspaceAttachmentService {
  constructor(
    private readonly runtime: RuntimeHostGitTransport,
    private readonly orchestrator: Pick<Orchestrator, 'attachLocalWorkspace'>,
    private readonly ssh: Pick<SSHService, 'listHosts' | 'addWorkspace'>,
  ) {}

  async attach(request: AttachMrWorkspaceRequest): Promise<{ workspaceId: string; runtimeUrl: string }> {
    if (!request || typeof request.workspaceRoot !== 'string' || !request.workspaceRoot.trim()
      || request.workspaceRoot.includes('\0') || typeof request.label !== 'string' || !request.label.trim()) {
      throw new Error('A checkout folder and project name are required.');
    }
    const { client, isCurrent } = await this.runtime.ownedClient(request.owner, request.hostId);
    if (!isCurrent()) throw new Error('MR workspace attachment was superseded.');
    let workspaceId: string;
    if (request.hostId !== undefined) {
      const host = this.ssh.listHosts().find(candidate => candidate.id === request.hostId);
      if (!host) throw new Error('The selected Space is no longer configured.');
      const attached = await this.ssh.addWorkspace({
        host: host.host, user: host.user, port: host.port, identityFile: host.identityFile,
        configAlias: host.configAlias, remoteRoot: request.workspaceRoot, label: request.label.trim(),
      }, { shouldPersist: isCurrent });
      workspaceId = attached.id;
    } else {
      const attached = await this.orchestrator.attachLocalWorkspace(request.workspaceRoot, client.runtimeUrl, request.label.trim(), isCurrent);
      workspaceId = attached.workspaceId;
    }
    if (!isCurrent()) throw new Error('MR workspace attachment was superseded.');
    return { workspaceId, runtimeUrl: client.runtimeUrl };
  }
}
