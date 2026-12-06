import { useQueryClient } from '@tanstack/react-query';
import { runtimeJson } from 'cairnly-runtime-bindings/api';
import { isExplorationWorkspaceCategory, type ExplorationWorkspaceCategory } from '@shared/workspace-types';
import { useUser } from '@/providers/host-state-provider';
import { useActiveSpace } from '@/providers/space-provider';
import { useSpaceActionOwner } from '@/features/spaces/use-space-action-owner';
import { queryKeys } from '@/lib/query-keys';
import { spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';

type CachedWorkspaceTemplate = {
  category: string;
  display_name: string;
  description: string;
  version: string;
  cached: boolean;
};

type WorkspaceTemplateResponse = {
  items: CachedWorkspaceTemplate[];
  stale: boolean;
  warning?: string | null;
};

export type WorkspaceStarterPack = CachedWorkspaceTemplate & { category: ExplorationWorkspaceCategory };

/** Add Project and New Chat borrow the same machine-owned catalogue. */
export function useWorkspaceTemplates(enabled: boolean) {
  const queryClient = useQueryClient();
  const accountId = useUser()?.id;
  const { activeSpace: space, runtimeUrl, isReady } = useActiveSpace();
  const connected = Boolean(isReady && accountId && space.kind === 'local' && space.connected && runtimeUrl);
  const refreshOwner = useSpaceActionOwner(['workspace-templates'], enabled && connected);
  const options = {
    ...spaceCachedQueryOptions({
      queryClient,
      scope: accountId ? { accountId, spaceId: space.id, resource: ['workspace-templates'] } : null,
      generation: space.generation,
      queryKey: queryKeys.workspaceTemplates(runtimeUrl),
      enabled: enabled && connected,
      queryFn: () => runtimeJson<WorkspaceTemplateResponse>(runtimeUrl!, '/api/workspace-templates/exploration'),
    }),
    staleTime: 60 * 60 * 1_000,
    retry: false,
  };
  const query = useSpaceCachedQuery(options);
  const templates = (query.presentationData?.items ?? []).filter(
    (template): template is WorkspaceStarterPack => template.cached && isExplorationWorkspaceCategory(template.category),
  );
  const canUseTemplates = connected && query.isSuccess && !query.isCachedData && !query.isFetching;
  const noticeKey = !connected
    ? query.presentationData ? 'starter_packs_cached' : 'starter_packs_connect'
    : query.isError ? 'starter_packs_refresh_failed'
      : query.isCachedData || query.isFetching ? 'starter_packs_verifying' : null;

  const getVerifiedTemplate = (category: ExplorationWorkspaceCategory) => {
    // Event handlers can run before React observes a refresh or replacement.
    // Read the authoritative catalogue, never the borrowed presentation rows.
    if (!refreshOwner.tryCapture()) return null;
    const current = queryClient.getQueryState<WorkspaceTemplateResponse>(options.queryKey);
    if (current?.status !== 'success' || current.fetchStatus !== 'idle' || current.isInvalidated) return null;
    return current.data?.items.find(template => template.category === category && template.cached) ?? null;
  };

  const refresh = async () => {
    const lease = refreshOwner.tryCapture();
    // Check the shared query synchronously: rapid clicks and multiple mounted
    // consumers must not dispatch competing refreshes before React re-renders.
    if (!lease || queryClient.getQueryState(options.queryKey)?.fetchStatus === 'fetching') return;
    try {
      await queryClient.fetchQuery({
        ...options,
        staleTime: 0,
        queryFn: async ({ signal }) => {
          const result = await runtimeJson<WorkspaceTemplateResponse>(lease.owner.runtimeUrl, '/api/workspace-templates/exploration?refresh=true');
          signal.throwIfAborted();
          if (!lease.isCurrent()) throw new Error('The starter-pack refresh was superseded.');
          return result;
        },
      });
    } catch {
      // The query owns failure feedback and retains its last-known data.
      // Superseded queries cannot write into a new account/Space/generation.
    }
  };

  return { ...query, templates, canUseTemplates, getVerifiedTemplate, canRefresh: refreshOwner.enabled && !query.isFetching, noticeKey, refresh };
}
