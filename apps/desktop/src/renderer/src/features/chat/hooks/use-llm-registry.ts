import { useCallback, useMemo } from 'react';
import { fetchStoreLlms, refreshLlmCatalogAssets } from 'cairnly-runtime-bindings/api';
import type { StoreLlm } from 'cairnly-runtime-bindings/types';
import { queryKeys } from '@/lib/query-keys';
import { spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';
import { useSpaceQueryTarget } from '@/features/spaces/use-space-query-target';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';

export {
  isLlmIdInRegistry,
  resolveDefaultLlmId,
  resolveValidLlmId,
} from 'cairnly-runtime-bindings/llm-selection';

const LLM_REGISTRY_REFETCH_MS = 30_000;
const EMPTY_STORE_LLMS: StoreLlm[] = [];

export function useStoreLlms(runtimeUrlOverride?: string | null, incognito = false, workspaceId?: string) {
  const visible = useConversationVisible();
  const target = useSpaceQueryTarget(runtimeUrlOverride, workspaceId);
  const { queryClient, accountId, space, runtimeUrl, connected, assertCurrent, isCurrent } = target;
  const spaceId = space?.id;
  const generation = space?.generation ?? 0;
  const fetchModels = useCallback(async (signal: AbortSignal, force = false) => {
    assertCurrent(signal);
    if (!force) {
      const llms = await fetchStoreLlms(runtimeUrl!, incognito);
      assertCurrent(signal);
      if (llms.length > 0) return llms;
    }
    await refreshLlmCatalogAssets(runtimeUrl!);
    assertCurrent(signal);
    const llms = await fetchStoreLlms(runtimeUrl!, incognito);
    assertCurrent(signal);
    return llms;
  }, [assertCurrent, incognito, runtimeUrl]);
  const options = useMemo(() => ({
    ...spaceCachedQueryOptions({
      queryClient,
      scope: accountId && spaceId ? { accountId, spaceId, resource: ['store-llms', incognito] } : null,
      generation,
      queryKey: queryKeys.storeLlms(runtimeUrl, accountId, incognito),
      enabled: connected && visible,
      queryFn: signal => fetchModels(signal),
    }),
    staleTime: LLM_REGISTRY_REFETCH_MS,
    refetchInterval: connected && visible ? LLM_REGISTRY_REFETCH_MS : false as const,
    refetchOnWindowFocus: true,
  }), [accountId, connected, fetchModels, generation, incognito, queryClient, runtimeUrl, spaceId, visible]);
  const query = useSpaceCachedQuery(options);
  const canUseLlms = connected && query.isSuccess && !query.isCachedData;
  const refreshLlms = useCallback(async () => {
    if (!visible || !isCurrent() || queryClient.getQueryState(options.queryKey)?.fetchStatus === 'fetching') return;
    try {
      await queryClient.fetchQuery({ ...options, staleTime: 0, queryFn: ({ signal }) => fetchModels(signal, true) });
    } catch {
      // The query owns errors and retained presentation. A superseded request
      // cannot dispatch again or publish into the replacement machine's cache.
    }
  }, [fetchModels, isCurrent, options, queryClient, visible]);

  return {
    ...query,
    data: canUseLlms ? query.data : undefined,
    verifiedLlms: canUseLlms ? query.data ?? EMPTY_STORE_LLMS : EMPTY_STORE_LLMS,
    llms: query.presentationData ?? EMPTY_STORE_LLMS,
    canUseLlms,
    canRefreshLlms: connected && visible && !query.isFetching,
    refreshLlms,
    isRefreshing: query.isFetching,
  };
}
