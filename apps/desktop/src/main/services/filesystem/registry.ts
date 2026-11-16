import type { FileSystemScope } from '../../../shared/fs-types.js';
import type { SSHService } from '../../ssh/service.js';
import type { WorkspaceManager } from '../../workspaces/workspace-manager.js';
import { LocalFileSystemProvider } from './local.js';
import { OpenSshFileSystemProvider } from './openssh.js';
import type { FileSystemProvider } from './provider.js';
import { RuntimeFileSystemProvider, type WorkspaceRuntimeResolver } from './runtime.js';

export class FileSystemProviderRegistry {
  constructor(
    private readonly ws: WorkspaceManager,
    private readonly sshService: SSHService,
    private readonly resolveRuntime: WorkspaceRuntimeResolver = async () => ({ connected: false, runtimeUrl: null }),
  ) {}

  providerForScope(scope: FileSystemScope): FileSystemProvider {
    if (scope.kind === 'local-picker') {
      return new LocalFileSystemProvider(null);
    }

    if (scope.kind === 'ssh-picker') {
      const opts = this.sshService.getPickerSessionSSHOpts(scope.sessionId);
      if (!opts) throw new Error(`SSH picker session ${scope.sessionId} not found`);
      return new OpenSshFileSystemProvider(opts);
    }

    const local = this.ws.getLocalWorkspaceById(scope.workspaceId);
    if (local) {
      return new RuntimeFileSystemProvider(local.workspaceRoot, scope.workspaceId, this.resolveRuntime, { kind: 'local' });
    }

    const remote = this.ws.getRemoteWorkspaceById(scope.workspaceId);
    if (remote) {
      return new RuntimeFileSystemProvider(
        remote.remoteRoot, scope.workspaceId, this.resolveRuntime,
        {
          kind: 'ssh',
          host: remote.host,
          user: remote.user,
          port: remote.port,
          configAlias: remote.configAlias,
        },
      );
    }

    throw new Error(`Workspace ${scope.workspaceId} not found`);
  }
}
