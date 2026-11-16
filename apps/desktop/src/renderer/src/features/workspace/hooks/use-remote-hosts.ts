import { useCallback } from 'react';
import type { WorkspaceRepositoryState } from '@shared/workspace-types';
import { useQueries, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { getElectronAPI, type RemoteHostWithStatus } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import { repositoryStateFor } from '../lib/repository-state';
import { workspaceRepositoryQuery } from './use-workspaces';

const EMPTY_HOSTS: RemoteHostWithStatus[] = [];

/** Reading navigation never starts SSH; only connected hosts query Runtime Git. */
export function useRemoteHosts(enabled: boolean) {
  const hosts = useQuery<RemoteHostWithStatus[]>({
    queryKey: queryKeys.remoteHosts(),
    queryFn: () => getElectronAPI().listRemoteHosts(),
    enabled,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const current = enabled ? hosts.data ?? EMPTY_HOSTS : EMPTY_HOSTS;
  // useQueries structurally shares this combined result. Stable navigation
  // arrays keep consumers' selection effects quiet between actual updates.
  const combine = useCallback((states: UseQueryResult<Record<string, WorkspaceRepositoryState>>[]) => current.map((host, index) => ({
    ...host,
    workspaces: host.workspaces.map((workspace) => {
      const state = repositoryStateFor(states[index]?.data, workspace.id, host.connected ? host.runtimeUrl : null);
      return {
        ...workspace,
        gitIdentity: state?.identity ?? null,
        worktree: state?.worktree ?? null,
        gitError: state?.error ?? null,
      };
    }),
  })), [current]);
  const data = useQueries({
    queries: current.map((host) => workspaceRepositoryQuery(
      host.workspaces.map((workspace) => workspace.id), host.connected ? host.runtimeUrl : null,
    )),
    combine,
  });
  return { ...hosts, data };
}
