/**
 * Fetch the unified-patch string for a single git file. Used by the
 * `@pierre/diffs` renderer (chat-native diff viewer).
 */

import { useQuery } from '@tanstack/react-query';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { queryKeys } from '@/lib/query-keys';
import { RuntimeGitClient } from 'cairnly-runtime-bindings/git';

export function useGitFilePatch(
  workspaceId: string | null,
  filePath: string | null,
  status: string,
  fullContext: boolean,
  comparisonRef = 'HEAD',
  repositoryPath = '.',
  area: 'all' | 'staged' | 'unstaged' = 'all',
) {
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  return useQuery<string>({
    enabled: Boolean(runtimeUrl && workspaceId && filePath),
    queryKey: [...queryKeys.gitDiff(workspaceId ?? '', filePath ?? '', status, comparisonRef), 'patch', fullContext, runtimeUrl, repositoryPath, area],
    queryFn: async () => {
      if (!runtimeUrl) throw new Error('Workspace Runtime is disconnected.');
      return (await new RuntimeGitClient(runtimeUrl, workspaceId!, repositoryPath).filePatch(filePath!, status, fullContext, comparisonRef, area)).patch;
    },
    staleTime: 5_000,
  });
}
