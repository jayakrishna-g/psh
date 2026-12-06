import { useMemo } from 'react';
import { RuntimeGitClient } from 'cairnly-runtime-bindings/git';

import { getHostStateSnapshot } from '@/providers/host-state-provider';
import { useActiveSpace } from '@/providers/space-provider';
import { useSpaceQueryTarget } from '@/features/spaces/use-space-query-target';
import { useOptionalSpaceNavigation } from '@/features/spaces/SpaceNavigationProvider';
import { spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';
import { useSpaceIntegrationRevision } from '@/lib/use-space-integration-revision';
import { getSpaceIntegrationRevision } from '@/lib/space-integration-cache';
import { queryKeys } from '@/lib/query-keys';
import type { SpacesSnapshot } from '@shared/space-types';
import { fetchGitlabStatus, fetchOpenMrsBySource } from '../api';
import type { MergeRequestSummary } from '../types';

export type WorkspaceMrLookup = {
  projectPath: string;
  branch: string;
  gitlabHost: string;
  mergeRequests: MergeRequestSummary[];
};

export type WorkspaceMrTarget = ReturnType<typeof useSpaceQueryTarget>;

function configuredGitlabHost(gitlabUrl: string | null | undefined): string | null {
  if (!gitlabUrl) return null;
  try {
    return new URL(gitlabUrl).host.toLocaleLowerCase('en-US');
  } catch {
    return null;
  }
}

/**
 * The Space that answers MR questions for a workspace, while it is the active
 * Space: retained/background panes never resolve through the new Space. `key`
 * changes with the account, Space, workspace or GitLab identity, so owners
 * remount (and drop their drafts) only when one of those does.
 */
export function useWorkspaceMrOwner(workspaceId: string) {
  const target = useSpaceQueryTarget(undefined, workspaceId);
  const { activeSpace } = useActiveSpace();
  const revision = useSpaceIntegrationRevision('gitlab') ?? 0;
  if (!target.accountId || !target.space || target.space.id !== activeSpace.id) return null;
  return {
    target,
    revision,
    key: JSON.stringify([target.accountId, target.space.id, workspaceId, revision]),
  };
}

/**
 * Open MRs from the workspace's current branch, read through its Space's
 * GitLab. Every caller shares one cached lookup; `cached` builds further reads
 * under the same ownership checks.
 */
export function useWorkspaceMrLookup(
  workspaceId: string,
  target: WorkspaceMrTarget,
  revision: number,
  /**
   * For readers mounted once per row (the sidebar's MR badges): they share the
   * cached answer and fetch only when it is missing or five minutes old, and
   * never poll or refetch on focus; the composer and header keep it fresh.
   */
  { passive = false }: { passive?: boolean } = {},
) {
  const { queryClient, accountId, space, runtimeUrl, connected } = target;
  const scope = { accountId: accountId!, spaceId: space!.id, service: 'gitlab' as const };
  // The Pet and other auxiliary windows show chats without the main window's
  // navigation. They never select a Space, so no newer selection can supersede
  // a read there; the checks below still hold it to the active Space.
  const navigation = useOptionalSpaceNavigation();
  const git = useMemo(
    () => new RuntimeGitClient(runtimeUrl ?? '', workspaceId),
    [runtimeUrl, workspaceId],
  );
  const selectionIsCurrent = navigation ? navigation.captureSelection() : () => true;
  const viewIsCurrent = () => {
    const snapshot = queryClient.getQueryData<SpacesSnapshot>(queryKeys.accountSpaces(accountId));
    return (
      selectionIsCurrent() &&
      getHostStateSnapshot().user?.id === accountId &&
      snapshot?.activeSpaceId === space!.id &&
      snapshot.spaces
        .find((candidate) => candidate.id === space!.id)
        ?.workspaceIds.includes(workspaceId) &&
      getSpaceIntegrationRevision(queryClient, scope) === revision
    );
  };
  const assertReadCurrent = (signal: AbortSignal) => {
    target.assertCurrent(signal);
    if (!viewIsCurrent()) throw new Error('The merge request target changed.');
  };
  const cached = <T,>(
    resource: readonly unknown[],
    queryKey: readonly unknown[],
    queryFn: (signal: AbortSignal) => Promise<T>,
    enabled: boolean,
  ) =>
    spaceCachedQueryOptions({
      queryClient,
      scope: { accountId: accountId!, spaceId: space!.id, resource: ['mr-hub', ...resource] },
      generation: space!.generation,
      queryKey,
      enabled,
      queryFn: async (signal) => {
        assertReadCurrent(signal);
        const result = await queryFn(signal);
        assertReadCurrent(signal);
        return result;
      },
    });
  const lookupOptions = cached(
    ['workspace-mr', workspaceId],
    ['workspace-mr-lookup', workspaceId, runtimeUrl],
    async (signal): Promise<WorkspaceMrLookup | null> => {
      const [identity, gitlab] = await Promise.all([
        git.identity(),
        fetchGitlabStatus(runtimeUrl!),
      ]);
      assertReadCurrent(signal);
      if (!identity || identity.detached || !identity.branch || !gitlab.connected) return null;
      const origin = identity.remotes.find((remote) => remote.name === 'origin');
      if (!origin || configuredGitlabHost(gitlab.gitlab_url) !== origin.host) return null;
      const result = await fetchOpenMrsBySource(runtimeUrl!, origin.projectPath, identity.branch);
      return {
        projectPath: origin.projectPath,
        branch: identity.branch,
        gitlabHost: origin.host,
        mergeRequests: result.items,
      };
    },
    connected,
  );
  const lookup = useSpaceCachedQuery({
    ...lookupOptions,
    staleTime: passive ? 5 * 60_000 : 30_000,
    refetchInterval: connected && !passive ? 60_000 : false,
    refetchOnWindowFocus: !passive,
    retry: false,
  });
  return { git, viewIsCurrent, cached, lookupOptions, lookup };
}

/** Most recently updated first: the MR a branch is most likely about. */
export function sortMergeRequests(mergeRequests: readonly MergeRequestSummary[] | undefined): MergeRequestSummary[] {
  return [...(mergeRequests ?? [])].sort((left, right) => right.updated_at.localeCompare(left.updated_at));
}
