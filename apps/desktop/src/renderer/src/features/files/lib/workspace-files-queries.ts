import { queryOptions } from '@tanstack/react-query';
import { getElectronAPI } from '@/lib/rpc';
import type { WorkspaceFileIndexResult, WorkspaceFileListResult } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import { isWorkspaceFilesUnavailable } from '@shared/filesystem-errors';

const FILE_LIMIT = 25_000;

// A failed read needs another chance even when a reconnect keeps the same URL.
// QueryObserver suspends this timer while disabled or while the app is unfocused.
function recoveryInterval(query: { state: { error: unknown } }): number | false {
  return isWorkspaceFilesUnavailable(query.state.error) ? 10_000 : false;
}

export function workspaceFileIndexQueryOptions(
  workspaceId: string | null,
  runtimeUrl: string | null,
  visible = true,
) {
  return queryOptions<WorkspaceFileIndexResult, Error>({
    queryKey: [...queryKeys.workspaceFileIndex(workspaceId, false), runtimeUrl],
    queryFn: async ({ signal }) => {
      signal.throwIfAborted();
      if (!workspaceId || !runtimeUrl) throw new Error('Workspace Runtime is disconnected.');
      const result = await getElectronAPI().fsIndexWorkspace({
        workspaceId, includeHidden: false, limit: FILE_LIMIT,
      });
      signal.throwIfAborted();
      return result;
    },
    enabled: Boolean(workspaceId && runtimeUrl && visible),
    staleTime: 15_000,
    gcTime: 60_000,
    retry: 2,
    refetchOnWindowFocus: true,
    refetchInterval: recoveryInterval,
    refetchIntervalInBackground: false,
  });
}

export function workspaceTreeQueryKey(workspaceId: string, path: string) {
  return queryKeys.fsChildren(`workspace:${workspaceId}`, path, true);
}

export function workspaceDirectoryQueryOptions(
  workspaceId: string,
  runtimeUrl: string | null,
  path: string,
  visible = true,
) {
  return queryOptions<WorkspaceFileListResult, Error>({
    queryKey: [...workspaceTreeQueryKey(workspaceId, path), runtimeUrl],
    queryFn: async ({ signal }) => {
      signal.throwIfAborted();
      if (!runtimeUrl) throw new Error('Workspace Runtime is disconnected.');
      const result = await getElectronAPI().fsListChildren({
        scope: { kind: 'workspace', workspaceId },
        path, includeHidden: true, limit: FILE_LIMIT,
      });
      signal.throwIfAborted();
      return result;
    },
    enabled: Boolean(runtimeUrl && visible),
    staleTime: 5_000,
    gcTime: 60_000,
    refetchOnWindowFocus: true,
    refetchInterval: recoveryInterval,
    refetchIntervalInBackground: false,
    retry: 2,
  });
}
