import { queryOptions, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { getElectronAPI } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import { useRuntimeUrl } from '@/providers/host-state-provider';
import { STALE_TIMES } from '@/lib/constants';
import type { DesktopWorkspaceSummary } from '@shared/workspace-types';
import { isGitRepository, repositoryStateFor } from '../lib/repository-state';

export function workspaceRepositoryQuery(workspaceIds: string[], runtimeUrl: string | null) {
  const ids = [...new Set(workspaceIds)].sort();
  return queryOptions({
    queryKey: ['workspace-git-identities', runtimeUrl, ids],
    queryFn: async ({ signal }) => {
      signal.throwIfAborted();
      const result = await getElectronAPI().refreshWorkspaceGitStates(ids);
      signal.throwIfAborted();
      return result;
    },
    enabled: Boolean(runtimeUrl && ids.length),
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });
}

/** Desktop owns navigation; Runtime supplies live Git identity and provenance. */
export function useWorkspaces() {
  const runtimeUrl = useRuntimeUrl();
  const workspaces = useQuery<DesktopWorkspaceSummary[]>({
    queryKey: queryKeys.workspaces(),
    queryFn: () => getElectronAPI().listLocalWorkspaces(),
    staleTime: STALE_TIMES.WORKSPACES,
    refetchOnWindowFocus: true,
    retry: 2,
  });
  const states = useQuery(workspaceRepositoryQuery((workspaces.data ?? []).map((workspace) => workspace.id), runtimeUrl));
  // Whether the Git inspection actually answered, so a caller can tell "not a
  // repository" apart from "not looked yet". Both read as a null identity, and
  // treating them the same offered Git-only actions on a plain folder.
  //
  // Success only: a query that failed knows nothing, and calling that "not a
  // repository" turns an unreachable runtime into a silent no -- which, on a
  // task that already has a worktree, reads as the user asking to give it up.
  const statesSettled = states.isSuccess;
  const data = useMemo(() => workspaces.data?.map((workspace) => {
    const state = repositoryStateFor(states.data, workspace.id, runtimeUrl);
    return {
      ...workspace,
      git_identity: state?.identity ?? null,
      worktree: state?.worktree ?? null,
      git_error: state?.error ?? null,
      // null while the answer is unknown, which covers both a question not yet
      // answered and one that failed; `isGitRepository` says why that matters.
      is_git_repository: isGitRepository(state, statesSettled),
    };
  }), [workspaces.data, states.data, statesSettled, runtimeUrl]);
  return { ...workspaces, data };
}
