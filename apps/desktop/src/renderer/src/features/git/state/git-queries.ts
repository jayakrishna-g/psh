import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { getElectronAPI } from '@/lib/rpc';
import type { BranchList, GitLabStatus, GitStatus, GitWorktree } from '@shared/git-types';

export type GitResources = {
  status: GitStatus;
  branches: BranchList;
  gitlabStatus: GitLabStatus;
  worktrees: GitWorktree[];
};
export type GitResourceName = keyof GitResources;

export function gitQueryOptions<K extends GitResourceName>(workspaceId: string, runtimeUrl: string | null, resource: K) {
  return queryOptions({
    queryKey: ['git', workspaceId, resource, runtimeUrl] as const,
    queryFn: async ({ signal }): Promise<GitResources[K]> => {
      signal.throwIfAborted();
      if (!runtimeUrl) throw new Error('Workspace Runtime is disconnected. Reconnect to access Git.');
      const rpc = getElectronAPI();
      const loaders = {
        status: () => rpc.gitStatus(workspaceId),
        branches: () => rpc.gitBranches(workspaceId),
        gitlabStatus: () => rpc.gitlabStatus(workspaceId),
        worktrees: () => rpc.gitWorktreeList(workspaceId),
      };
      const result = await loaders[resource]();
      signal.throwIfAborted();
      return result as GitResources[K];
    },
    staleTime: resource === 'status' ? 5_000 : 30_000,
    gcTime: 5 * 60_000,
    retry: 1,
  });
}

/** QueryObserver owns polling and stops it while the outer conversation is hidden. */
export function gitResourceQueryOptions<K extends GitResourceName>(
  workspaceId: string | null,
  runtimeUrl: string | null,
  resource: K,
  { enabled = true, poll = false, visible = true }: { enabled?: boolean; poll?: boolean | number; visible?: boolean } = {},
) {
  const active = Boolean(enabled && visible && workspaceId && runtimeUrl);
  return {
    ...gitQueryOptions(workspaceId ?? '', runtimeUrl, resource),
    enabled: active,
    refetchOnWindowFocus: true,
    refetchInterval: poll && active ? (typeof poll === 'number' ? poll : 10_000) : false as const,
    refetchIntervalInBackground: false,
  };
}

type GitMutationScope = 'all' | 'index';
const endpointFamilies = new Set(['source-control', 'source-control-repositories', 'commit-files', 'commit-diff']);
function belongsToWorkspace(key: readonly unknown[], workspaceId: string): boolean {
  return endpointFamilies.has(String(key[0])) ? key[2] === workspaceId :
    ['git', 'git-diff', 'git-all-changes-patch', 'workspace-mr-lookup'].includes(String(key[0])) && key[1] === workspaceId;
}

/** Refresh mutable state across all Runtime endpoint generations. */
export async function invalidateGitWorkspace(queryClient: QueryClient, workspaceId: string, scope: GitMutationScope = 'all', runtimeUrl?: string): Promise<void> {
  const predicate = ({ queryKey: key }: { queryKey: readonly unknown[] }) => {
    if (runtimeUrl && endpointFamilies.has(String(key[0])) && key[1] !== runtimeUrl) return false;
    if (runtimeUrl && key[0] === 'git' && key[3] !== runtimeUrl) return false;
    if (runtimeUrl && key[0] === 'git-diff' && key[7] !== runtimeUrl) return false;
    if (runtimeUrl && key[0] === 'git-all-changes-patch' && key[2] !== runtimeUrl) return false;
    if (!belongsToWorkspace(key, workspaceId)) return scope === 'all' && key[0] === 'workspace-git-identities';
    if (key[0] === 'commit-files' || key[0] === 'commit-diff') return false; // Immutable commit hashes.
    if (scope === 'all') return true;
    return key[0] === 'git-diff' || key[0] === 'git-all-changes-patch' ||
      (key[0] === 'git' && key[2] === 'status') || (key[0] === 'source-control' && key[4] === 'status');
  };
  await queryClient.cancelQueries({ predicate });
  if (scope === 'all') {
    // History changed. Keep the newest loaded page on screen and refetch only
    // that page; older pages reload on demand instead of one request per page.
    const graph = ({ queryKey: key }: { queryKey: readonly unknown[] }) =>
      predicate({ queryKey: key }) && key[0] === 'source-control' && key[4] === 'graph';
    for (const query of queryClient.getQueryCache().findAll({ predicate: graph })) {
      const data = query.state.data as { pages?: unknown[]; pageParams?: unknown[] } | undefined;
      if (Array.isArray(data?.pages) && Array.isArray(data.pageParams) && data.pages.length > 1) {
        queryClient.setQueryData(query.queryKey, { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) });
      }
    }
  }
  await queryClient.invalidateQueries({ predicate });
}

export function clearGitWorkspace(queryClient: QueryClient, workspaceId: string): void {
  queryClient.removeQueries({ predicate: ({ queryKey }) => belongsToWorkspace(queryKey, workspaceId) || queryKey[0] === 'workspace-git-identities' });
}
