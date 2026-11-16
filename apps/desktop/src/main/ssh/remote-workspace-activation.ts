import type { StoredRemoteWorkspace } from '../config/store.js';
import type { RemoteRuntimeEnvironment } from './remote-platform.js';

type RemoteWorkspaceActivator = {
  activateRemoteWorkspace(
    config: StoredRemoteWorkspace,
    runtimeUrl: string,
    options: {
      shouldPersist?: () => boolean;
      environment: RemoteRuntimeEnvironment;
    },
  ): Promise<{ workspaceId: string }>;
  getRemoteWorkspaceById(workspaceId: string): StoredRemoteWorkspace | null;
};

export type RemoteWorkspaceActivationFailure = {
  workspace: StoredRemoteWorkspace;
  error: unknown;
};

export async function activateConnectedRemoteWorkspace({
  workspaceManager,
  config,
  runtimeUrl,
  environment,
  shouldPersist,
}: {
  workspaceManager: RemoteWorkspaceActivator;
  config: StoredRemoteWorkspace;
  runtimeUrl: string;
  environment: RemoteRuntimeEnvironment;
  shouldPersist?: () => boolean;
}): Promise<StoredRemoteWorkspace> {
  const binding = await workspaceManager.activateRemoteWorkspace(config, runtimeUrl, {
    shouldPersist,
    environment,
  });
  const activated = workspaceManager.getRemoteWorkspaceById(binding.workspaceId);
  if (!activated) {
    throw new Error(`Registered remote workspace ${binding.workspaceId} was not persisted.`);
  }

  return activated;
}

export async function activateConnectedRemoteWorkspaces({
  workspaceManager,
  workspaces,
  runtimeUrl,
  environment,
  shouldPersist,
  onActivated,
  onFailed,
}: {
  workspaceManager: RemoteWorkspaceActivator;
  workspaces: StoredRemoteWorkspace[];
  runtimeUrl: string;
  environment: RemoteRuntimeEnvironment;
  shouldPersist?: (workspace: StoredRemoteWorkspace) => boolean;
  onActivated?: (
    configured: StoredRemoteWorkspace,
    activated: StoredRemoteWorkspace,
  ) => void;
  onFailed?: (failure: RemoteWorkspaceActivationFailure) => void;
}): Promise<StoredRemoteWorkspace[]> {
  const outcomes = await Promise.all(workspaces.map(async (workspace) => {
    try {
      const activated = await activateConnectedRemoteWorkspace({
        workspaceManager,
        config: workspace,
        runtimeUrl,
        environment,
        shouldPersist: shouldPersist ? () => shouldPersist(workspace) : undefined,
      });
      return { ok: true as const, workspace, activated };
    } catch (error) {
      return { ok: false as const, workspace, error };
    }
  }));

  const activated: StoredRemoteWorkspace[] = [];
  const failures: RemoteWorkspaceActivationFailure[] = [];
  for (const outcome of outcomes) {
    if (outcome.ok) {
      activated.push(outcome.activated);
      onActivated?.(outcome.workspace, outcome.activated);
    } else {
      const failure = { workspace: outcome.workspace, error: outcome.error };
      failures.push(failure);
      onFailed?.(failure);
    }
  }

  if (failures.length > 0) {
    const first = failures[0]!;
    const detail = first.error instanceof Error ? first.error.message : String(first.error);
    throw new Error(
      `Failed to register ${failures.length} remote workspace${failures.length === 1 ? '' : 's'}`
      + ` on the connected runtime. First failure (${first.workspace.id}): ${detail}`,
      { cause: first.error },
    );
  }

  return activated;
}
