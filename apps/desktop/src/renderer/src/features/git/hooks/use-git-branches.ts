import { useMutation, useQueryClient } from '@tanstack/react-query';
import { getElectronAPI } from '@/lib/rpc';
import { invalidateGitWorkspace } from '@/features/git/state/git-queries';
export function useCheckoutBranch(workspaceId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (branch: string) => {
      if (!workspaceId) throw new Error('No workspace');
      return getElectronAPI().gitCheckout(workspaceId, branch);
    },
    onSuccess: () => workspaceId ? invalidateGitWorkspace(queryClient, workspaceId) : undefined,
  });
}
