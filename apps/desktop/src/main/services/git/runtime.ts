import { RuntimeGitClient, RuntimeRepositoriesClient } from 'cairnly-runtime-bindings/git';
import type { SSHService } from '../../ssh/service.js';
import type { Orchestrator } from '../../workspaces/orchestrator.js';
import type { WorkspaceRuntimeResolver } from '../filesystem/runtime.js';
import type { GitTarget } from './types.js';
import type { SpaceRuntimeOwner } from '../../../shared/space-types.js';

/** Resolve the current authority on every operation, including after SSH reconnect. */
export class RuntimeGitTransport {
  constructor(private readonly resolveRuntime: WorkspaceRuntimeResolver) {}

  async client(target: Pick<GitTarget, 'workspaceId'>): Promise<RuntimeGitClient> {
    const session = await this.resolveRuntime(target.workspaceId);
    if (!session.connected || !session.runtimeUrl) {
      throw new Error('Workspace Runtime is disconnected. Reconnect to access Git.');
    }
    return new RuntimeGitClient(session.runtimeUrl, target.workspaceId);
  }
}

/** Host operations also work before a destination workspace is registered. */
export class RuntimeHostGitTransport {
  constructor(
    private readonly orchestrator: Pick<Orchestrator, 'getLocalRuntimeUrl' | 'isRuntimeTrulyReady' | 'assertExperimentalFeatureEnabled' | 'captureWorkspaceAttachmentScope' | 'getLocalRuntimeConnection'>,
    private readonly ssh: Pick<SSHService, 'listHosts' | 'connectHost'>,
  ) {}

  /** A verified action is not permission to reconnect or retarget a queued click. */
  async ownedClient(owner: SpaceRuntimeOwner, hostId?: string) {
    if (!owner || typeof owner.accountId !== 'string' || !owner.accountId
      || typeof owner.runtimeUrl !== 'string' || !owner.runtimeUrl
      || !Number.isSafeInteger(owner.generation) || owner.generation < 0) {
      throw new Error('Runtime action owner is missing or invalid. Refresh this Space and try again.');
    }
    // Capture before the async resolution: logging out and back into the same
    // account must not revive an action queued by the previous session.
    let accountIsCurrent: () => boolean;
    try {
      accountIsCurrent = this.orchestrator.captureWorkspaceAttachmentScope(hostId === undefined ? 'local' : 'ssh', owner.accountId);
    } catch {
      throw new Error('Runtime action account was superseded. Refresh this Space and try again.');
    }
    const client = await this.client(hostId);
    const isCurrent = () => {
      if (!accountIsCurrent() || client.runtimeUrl !== owner.runtimeUrl) return false;
      const connection = hostId === undefined
        ? this.orchestrator.getLocalRuntimeConnection()
        : this.ssh.listHosts().find(host => host.id === hostId);
      return Boolean(connection?.connected && connection.runtimeUrl === owner.runtimeUrl && connection.generation === owner.generation);
    };
    if (!isCurrent()) throw new Error('Runtime action target was superseded. Refresh this Space and try again.');
    return { client, isCurrent };
  }

  async client(hostId?: string, connect = false): Promise<RuntimeRepositoriesClient> {
    let runtimeUrl: string | null | undefined;
    if (hostId !== undefined) {
      const host = this.ssh.listHosts().find((candidate) => candidate.id === hostId);
      if (!host) throw new Error(`Unknown SSH host: ${hostId}`);
      runtimeUrl = connect
        ? (await this.ssh.connectHost(hostId)).runtimeUrl
        : host.connected ? host.runtimeUrl : null;
    } else {
      runtimeUrl = this.orchestrator.isRuntimeTrulyReady()
        ? this.orchestrator.getLocalRuntimeUrl()
        : null;
    }
    if (!runtimeUrl) throw new Error('Runtime is disconnected. Reconnect to access repositories.');
    return new RuntimeRepositoriesClient(runtimeUrl);
  }
}
