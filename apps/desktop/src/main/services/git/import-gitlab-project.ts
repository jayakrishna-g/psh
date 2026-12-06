import type { GitLabCloneRequest } from 'cairnly-runtime-bindings/git';
import type { SSHService } from '../../ssh/service.js';
import type { Orchestrator } from '../../workspaces/orchestrator.js';
import type { RuntimeHostGitTransport } from './runtime.js';

export type ImportGitlabProjectRequest = GitLabCloneRequest & {
  target: { kind: 'local' } | { kind: 'ssh'; hostId: string };
  projectName: string;
  owner: { accountId: string; runtimeUrl: string; generation: number };
};

/** Runtime creates and registers the clone; Electron attaches its presentation. */
export class GitlabProjectImportService {
  constructor(
    private readonly runtime: RuntimeHostGitTransport,
    private readonly orchestrator: Pick<Orchestrator, 'attachLocalWorkspace' | 'captureWorkspaceAttachmentScope' | 'getLocalRuntimeConnection'>,
    private readonly ssh: Pick<SSHService, 'listHosts' | 'addWorkspace'>,
  ) {}

  async create(request: ImportGitlabProjectRequest): Promise<{ workspaceId: string; kind: 'local' | 'ssh' }> {
    const { target, projectName, owner, ...clone } = request;
    const accountIsCurrent = this.orchestrator.captureWorkspaceAttachmentScope(target.kind, owner.accountId);
    const host = target.kind === 'ssh'
      ? this.ssh.listHosts().find((candidate) => candidate.id === target.hostId)
      : undefined;
    if (target.kind === 'ssh' && !host) throw new Error(`Unknown SSH host: ${target.hostId}`);
    // Import is authorized by a verified picker, not a request to reconnect an
    // old target. A queued click must stop if that connection has since closed.
    const client = await this.runtime.client(host?.id);
    const generation = host ? this.ssh.listHosts().find(candidate => candidate.id === host.id)?.generation : null;
    const isCurrent = () => {
      if (!accountIsCurrent() || client.runtimeUrl !== owner.runtimeUrl) return false;
      if (!host) {
        const current = this.orchestrator.getLocalRuntimeConnection();
        return current.runtimeUrl === owner.runtimeUrl && current.generation === owner.generation;
      }
      const current = this.ssh.listHosts().find(candidate => candidate.id === host.id);
      return Boolean(current?.connected && current.runtimeUrl === client.runtimeUrl
        && current.generation === generation && generation === owner.generation);
    };
    if (!isCurrent()) throw new Error('Project import target was superseded.');
    const result = await client.clone(clone);
    try {
      if (!isCurrent()) throw new Error('Project import target was superseded.');
      if (host) {
        const attached = await this.ssh.addWorkspace({
          label: projectName, host: host.host, user: host.user, port: host.port,
          remoteRoot: result.workspaceRoot, identityFile: host.identityFile, configAlias: host.configAlias,
        }, { shouldPersist: isCurrent });
        if (!isCurrent()) throw new Error('Project import target was superseded.');
        return { workspaceId: attached.id, kind: 'ssh' };
      }
      const attached = await this.orchestrator.attachLocalWorkspace(result.workspaceRoot, client.runtimeUrl, projectName, isCurrent);
      return { workspaceId: attached.workspaceId, kind: 'local' };
    } catch {
      throw new Error(`Repository was cloned at ${result.workspaceRoot}, but Desktop could not open it. Reopen that folder to attach it.`);
    }
  }
}
