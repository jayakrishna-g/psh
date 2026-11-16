import { useQuery } from '@tanstack/react-query';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import type { GitPatchSummary } from '@shared/git-types';
import { queryKeys } from '@/lib/query-keys';
import { getElectronAPI } from '@/lib/rpc';

export function useGitAllChangesPatch(workspaceId: string | null, enabled: boolean) {
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  return useQuery<GitPatchSummary>({
    queryKey: [...queryKeys.gitAllChangesPatch(workspaceId), runtimeUrl],
    queryFn: () => getElectronAPI().gitAllChangesPatch(workspaceId!),
    enabled: Boolean(runtimeUrl && workspaceId && enabled),
    staleTime: 5_000,
  });
}

