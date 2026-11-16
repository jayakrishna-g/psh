export type RemoteWorkspaceHostState = {
  id: string;
  status: 'idle' | 'connecting' | 'connected' | 'unreachable' | 'runtime_failed';
  attempts?: number;
  generation?: number;
  error?: string | null;
  failure?: RemoteWorkspaceHostFailure | null;
  workspaces: ReadonlyArray<{ id: string }>;
};

export type RemoteWorkspaceHostFailure = {
  kind:
    | 'network'
    | 'runtime_install'
    | 'runtime_authentication'
    | 'runtime_startup'
    | 'runtime_incompatible'
    | 'unknown';
  code: string;
  phase: 'check' | 'install' | 'auth' | 'start';
  message: string;
  retryable: boolean;
  requestId?: string;
};

export type RemoteWorkspaceConnectionNoticeState =
  | {
      kind: 'connecting';
      hostId: string;
      attempts: number;
      reconnecting: boolean;
    }
  | {
      kind: 'disconnected';
      hostId: string;
    }
  | {
      kind: 'failed';
      hostId: string;
      failure: RemoteWorkspaceHostFailure;
    }
  | null;

export function resolveRemoteWorkspaceConnectionNoticeState(
  workspaceId: string,
  hosts: readonly RemoteWorkspaceHostState[],
  disconnectedWorkspaceIds: readonly string[],
): RemoteWorkspaceConnectionNoticeState {
  const host = hosts.find(
    (candidate) => candidate.workspaces.some((workspace) => workspace.id === workspaceId),
  );
  if (!host) return null;

  const explicitlyDisconnected = disconnectedWorkspaceIds.includes(workspaceId);
  if (host.status === 'connected') return null;
  if (host.status === 'runtime_failed') {
    return {
      kind: 'failed',
      hostId: host.id,
      failure: host.failure ?? {
        kind: 'runtime_startup',
        code: 'runtime_start_failed',
        phase: 'start',
        message: 'The remote runtime could not start.',
        retryable: true,
      },
    };
  }
  if (host.status === 'unreachable' || (host.status === 'idle' && explicitlyDisconnected)) {
    return { kind: 'disconnected', hostId: host.id };
  }
  if (host.status === 'connecting' || host.status === 'idle') {
    const attempts = host.attempts ?? 0;
    return {
      kind: 'connecting',
      hostId: host.id,
      attempts,
      reconnecting: explicitlyDisconnected || (host.generation ?? 0) > 0 || attempts > 1,
    };
  }
  return explicitlyDisconnected ? { kind: 'disconnected', hostId: host.id } : null;
}

export type RemoteWorkspaceConnectionStage =
  | 'contacting'
  | 'checking'
  | 'downloading'
  | 'copying'
  | 'installing'
  | 'authenticating'
  | 'starting'
  | 'opening';

export function resolveRemoteWorkspaceConnectionStage(
  phase: string | null | undefined,
): { stage: RemoteWorkspaceConnectionStage; step: 0 | 1 | 2 | 3 } {
  switch (phase) {
    case 'detecting_platform':
    case 'checking':
      return { stage: 'checking', step: 0 };
    case 'resolving_artifact':
    case 'downloading_binary':
      return { stage: 'downloading', step: 1 };
    case 'transferring_binary':
      return { stage: 'copying', step: 1 };
    case 'verifying_binary':
    case 'configuring':
    case 'warming_runtime':
      return { stage: 'installing', step: 1 };
    case 'authenticating':
      return { stage: 'authenticating', step: 2 };
    case 'starting':
      return { stage: 'starting', step: 3 };
    case 'ready':
      return { stage: 'opening', step: 3 };
    default:
      return { stage: 'contacting', step: 0 };
  }
}
