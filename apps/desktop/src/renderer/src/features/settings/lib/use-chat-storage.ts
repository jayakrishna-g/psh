import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';
import { useRemoteHosts } from '@/features/workspace/hooks/use-remote-hosts';
import { queryKeys } from '@/lib/query-keys';
import { getElectronAPI } from '@/lib/rpc';
import { useActiveSpace } from '@/providers/space-provider';
import type { SpaceProjects } from '@/features/settings/lib/storage-breakdown';

/** The projects the app shows for the active Space: this computer's, or the SSH host's. */
export function useSpaceProjects(): SpaceProjects {
  const { activeSpace } = useActiveSpace();
  const local = activeSpace.kind === 'local';
  const { data: workspaces } = useWorkspaces();
  const removedQuery = useQuery({
    queryKey: queryKeys.recycleBinProjects(),
    queryFn: () => getElectronAPI().listRemovedLocalWorkspaces(),
    enabled: local,
  });
  const { data: hosts } = useRemoteHosts(!local);
  return useMemo<SpaceProjects>(() => {
    if (local) {
      return {
        listed: workspaces?.map((workspace) => ({ id: workspace.id, label: workspace.label, root: workspace.workspace_root })) ?? null,
        removed: (removedQuery.data ?? []).map((workspace) => ({ id: workspace.id, label: workspace.label, root: workspace.workspace_root })),
      };
    }
    const host = hosts?.find((candidate) => candidate.id === activeSpace.hostId);
    return {
      listed: host ? host.workspaces.map((workspace) => ({ id: workspace.id, label: workspace.label, root: workspace.remoteRoot })) : null,
      removed: [],
    };
  }, [activeSpace.hostId, hosts, local, removedQuery.data, workspaces]);
}
