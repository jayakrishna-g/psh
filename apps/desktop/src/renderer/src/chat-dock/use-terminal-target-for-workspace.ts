import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';

import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';
import { getElectronAPI } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import type { PtyCreateOpts } from '@/lib/rpc';
import type { RemoteWorkspaceWithStatus } from '@/lib/rpc';

/**
 * Resolve a `PtyCreateOpts` for the given workspace id, regardless of whether
 * it's the active one. Returns null while data is loading or if the workspace
 * is an SSH remote that's currently disconnected.
 */
export function useTerminalTargetForWorkspace(
  workspaceId: string | null,
): PtyCreateOpts | null {
  const { data: localWorkspaces = [] } = useWorkspaces();
  const { data: remoteWorkspaces = [] } = useQuery<RemoteWorkspaceWithStatus[]>({
    queryKey: queryKeys.remoteWorkspaces(),
    queryFn: () => getElectronAPI().listRemoteWorkspaces(),
    staleTime: 0,
  });

  return useMemo<PtyCreateOpts | null>(() => {
    if (!workspaceId) return null;
    const local = localWorkspaces.find((w) => w.id === workspaceId);
    if (local) {
      return { type: 'local', cwd: local.workspace_root };
    }
    const remote = remoteWorkspaces.find((w) => w.id === workspaceId);
    if (remote && remote.connected) {
      return {
        type: 'ssh',
        cwd: remote.remoteRoot,
        host: remote.host,
        user: remote.user,
        port: remote.port,
        identityFile: remote.identityFile ?? undefined,
        configAlias: remote.configAlias,
      };
    }
    return null;
  }, [workspaceId, localWorkspaces, remoteWorkspaces]);
}
