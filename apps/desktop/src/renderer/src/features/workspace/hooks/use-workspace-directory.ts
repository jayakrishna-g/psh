import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { WorkspaceAppearance } from '@shared/workspace-appearance';
import { getElectronAPI, type RemoteWorkspaceWithStatus } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';

import { useWorkspaces } from './use-workspaces';

export type WorkspaceDirectoryEntry = {
  id: string;
  label: string;
  appearance: WorkspaceAppearance | null;
  kind: 'local' | 'ssh';
  /** Folder, or `host:path` for SSH projects. */
  location: string;
};

/**
 * Every known project by id, local and SSH, for surfaces that show chats from
 * many projects at once (chat tabs, the New chat inbox). Reads the same
 * queries the sidebar and ChatShell already keep warm.
 */
export function useWorkspaceDirectory(): ReadonlyMap<string, WorkspaceDirectoryEntry> {
  const { data: local = [] } = useWorkspaces();
  const { data: remote = [] } = useQuery<RemoteWorkspaceWithStatus[]>({
    queryKey: queryKeys.remoteWorkspaces(),
    queryFn: () => getElectronAPI().listRemoteWorkspaces(),
    staleTime: 60_000,
  });
  return useMemo(() => {
    const directory = new Map<string, WorkspaceDirectoryEntry>();
    for (const workspace of local) {
      directory.set(workspace.id, {
        id: workspace.id,
        label: workspace.label,
        appearance: workspace.appearance ?? null,
        kind: 'local',
        location: workspace.workspace_root,
      });
    }
    for (const workspace of remote) {
      directory.set(workspace.id, {
        id: workspace.id,
        label: workspace.label,
        appearance: workspace.appearance ?? null,
        kind: 'ssh',
        location: `${workspace.host}:${workspace.remoteRoot}`,
      });
    }
    return directory;
  }, [local, remote]);
}
