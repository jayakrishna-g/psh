import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { GitDiscardFile, GitShipRequest } from '@shared/git-types';
import { getElectronAPI } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import { invalidateGitWorkspace } from '@/features/git/state/git-queries';

function invalidateGitDiffs(queryClient: ReturnType<typeof useQueryClient>, workspaceId: string): Promise<unknown[]> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ['git-diff', workspaceId] }),
    queryClient.invalidateQueries({ queryKey: queryKeys.gitAllChangesPatch(workspaceId) }),
  ]);
}

async function refreshGitAfterMutation(queryClient: ReturnType<typeof useQueryClient>, workspaceId: string): Promise<unknown[]> {
  await invalidateGitWorkspace(queryClient, workspaceId);
  return invalidateGitDiffs(queryClient, workspaceId);
}

export function useGitStageMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (files: string[]) => getElectronAPI().gitStageFiles(workspaceId, files),
    onSuccess: () => refreshGitAfterMutation(queryClient, workspaceId),
  });
}

export function useGitUnstageMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (files: string[]) => getElectronAPI().gitUnstageFiles(workspaceId, files),
    onSuccess: () => refreshGitAfterMutation(queryClient, workspaceId),
  });
}

export function useGitDiscardMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (files: GitDiscardFile[]) => getElectronAPI().gitDiscardFiles(workspaceId, files),
    onSuccess: () => refreshGitAfterMutation(queryClient, workspaceId),
  });
}

export function useGitShipMutation(workspaceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (request: GitShipRequest) => getElectronAPI().gitShip(workspaceId, request),
    onSettled: () => refreshGitAfterMutation(queryClient, workspaceId),
  });
}
