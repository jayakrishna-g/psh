import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { SkillInfo } from 'cairnly-runtime-bindings/types';
import { queryKeys } from '@/lib/query-keys';
import { useSpaceQueryTarget } from '@/features/spaces/use-space-query-target';
import { applyInstalledSkillToSpaceCache } from '../lib/installed-skill-cache';
import {
  installMarketplaceTarget,
  type InstallDestination,
  type InstallMutationMessages,
  type InstallTarget,
  type McpInstallValues,
} from '../lib/install-target';
export { installMarketplaceTarget, resolveMcpInstallEntry } from '../lib/install-target';
export type { InstallDestination, InstallMutationMessages, InstallTarget, McpInstallValues } from '../lib/install-target';

export function useInstallMutation({
  runtimeUrl,
  workspaceId,
  workspaceRoot,
  messages,
}: {
  runtimeUrl: string | null;
  workspaceId: string | null;
  workspaceRoot: string | null;
  messages: InstallMutationMessages;
}) {
  const queryClient = useQueryClient();
  const target = useSpaceQueryTarget(runtimeUrl, workspaceId ?? undefined);

  return useMutation({
    onMutate: () => {
      if (!target.isCurrent() || !target.accountId || !target.space || !target.runtimeUrl) throw new Error(messages.runtimeNotConnected);
      return { isCurrent: target.isCurrent, owner: { accountId: target.accountId, spaceId: target.space.id,
        generation: target.space.generation, runtimeUrl: target.runtimeUrl, workspaceId } };
    },
    mutationFn: ({ target, destination, mcpValues }: { target: InstallTarget; destination: InstallDestination; mcpValues?: McpInstallValues }) =>
      installMarketplaceTarget({
        runtimeUrl,
        workspaceId,
        workspaceRoot,
        messages,
        target,
        destination,
        mcpValues,
      }),
    onSuccess: async (result, variables, admission) => {
      if (!admission?.isCurrent()) return;
      if (variables.target.kind === 'skill') {
        const installedPath = result && typeof result === 'object' && 'installed_path' in result
          ? String(result.installed_path)
          : null;
        const installed: SkillInfo = {
          name: variables.target.item.reviewed?.install_name ?? variables.target.item.display_name,
          description: variables.target.item.description,
          source_path: installedPath,
          scope: variables.destination,
        };
        applyInstalledSkillToSpaceCache(queryClient, admission.owner, installed);
        if (variables.target.item.reviewed) {
          // Before "Updated" shows, so the row behind the dialog is current too.
          await queryClient.invalidateQueries({ queryKey: queryKeys.installedSkillRevisionsAll() });
        }
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['installed-skills'] }),
        queryClient.invalidateQueries({ queryKey: queryKeys.installedSkills(runtimeUrl, workspaceId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.mcpConfigGlobal(runtimeUrl) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.mcpConfig(runtimeUrl, workspaceRoot) }),
      ]);
    },
  });
}
