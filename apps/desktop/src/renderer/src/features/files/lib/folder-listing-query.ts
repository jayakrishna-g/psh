import { queryOptions } from '@tanstack/react-query';
import { getElectronAPI } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import type { FileSystemScope, WorkspaceFileListResult } from '@/lib/rpc';

export function folderScopeKey(scope: FileSystemScope): string {
  if (scope.kind === 'workspace') return `workspace:${scope.workspaceId}`;
  if (scope.kind === 'ssh-picker') return `ssh-picker:${scope.sessionId}`;
  return 'local-picker';
}

/**
 * One folder's listing for the folder picker. Its tree, path field and places
 * share these, so a folder listed by one opens at once in another. A remote
 * listing crosses the network, so it stays fresh for longer.
 */
export function folderListingQuery(scope: FileSystemScope, path: string, includeHidden: boolean) {
  const remote = scope.kind === 'ssh-picker';
  return queryOptions<WorkspaceFileListResult>({
    queryKey: queryKeys.fsChildren(folderScopeKey(scope), path, includeHidden),
    queryFn: () => getElectronAPI().fsListChildren({
      scope,
      path,
      includeHidden,
      limit: 5_000,
    }),
    staleTime: remote ? 30_000 : 5_000,
    gcTime: remote ? 5 * 60_000 : 30_000,
    refetchOnWindowFocus: false,
  });
}
