import { useCallback, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { SkillInfo } from 'cairnly-runtime-bindings/types';
import { runtimeJson } from 'cairnly-runtime-bindings/api';
import { queryKeys } from '@/lib/query-keys';
import { spaceCachedInfiniteQueryOptions, spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { useSpaceCachedInfiniteQuery, useSpaceCachedQuery } from '@/lib/use-space-cached-query';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import type { CatalogErrors } from '../lib/catalog-status';
import { fetchInstalledMcpSummary } from '../lib/installed-mcp-summary';
export { catalogErrorsForSelection, type CatalogErrors } from '../lib/catalog-status';
import {
  installedMcpItems,
  installedSkillItems,
  normalizeStoreSkill,
  type CatalogMcpItem,
  type CatalogKindFilter,
  type CatalogSkillItem,
  type InstalledCatalogItem,
  type McpInstallRecipe,
  type StoreMetadata,
  type StoreSkill,
} from '@/features/marketplace/lib/catalog';

/** One page from the runtime's Store routes (skills.sh, the MCP Registry). */
type StorePage<T> = {
  items: T[];
  page?: number;
  total?: number | null;
  has_more?: boolean;
  /** The MCP Registry pages by cursor. */
  cursor?: string | null;
};

export type CatalogMcpServer = {
  id?: string;
  server_id?: string;
  name?: string;
  display_name?: string;
  description?: string;
  category?: string;
  tags?: string[];
  icon?: string;
  author?: string;
  source?: string;
  server_type?: string;
  service_category?: string;
  transport?: string;
  endpoint_url?: string;
  install_hint?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  enabled?: boolean;
  enabled_by_default?: boolean;
  runtime_managed?: boolean;
  readonly?: boolean;
  unavailable_reason?: string | null;
  listed_in_marketplace?: boolean;
  version?: string;
  is_official?: boolean;
  installable?: boolean;
  install_recipe?: McpInstallRecipe | null;
  registry_name?: string;
  registry_source?: string;
  registry_status?: string;
  repository_url?: string;
  website_url?: string;
  published_at?: string;
  updated_at?: string;
} & StoreMetadata;

/** skills.sh needs two characters to search. */
export const SKILLS_MIN_QUERY = 2;

function errorMessage(error: unknown): string | undefined {
  if (!error) return undefined;
  return error instanceof Error ? error.message : String(error);
}

function cleanText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isOpaqueMcpLabel(value: string | null | undefined): boolean {
  if (!value) return true;
  const normalized = value.trim();
  return /^[a-f0-9]{16,}$/i.test(normalized) || /^[0-9a-f-]{24,}$/i.test(normalized);
}

export function normalizeMcpServer(server: CatalogMcpServer): CatalogMcpItem {
  const serverId = cleanText(server.server_id);
  const explicitId = cleanText(server.id);
  const id = server.source === 'mcp-registry' && explicitId
    ? explicitId
    : serverId ?? explicitId ?? cleanText(server.name) ?? cleanText(server.url) ?? cleanText(server.endpoint_url) ?? cleanText(server.command) ?? cleanText(server.description) ?? 'mcp-server';
  const name = cleanText(server.name);
  const description = cleanText(server.description);
  const explicitDisplayName = cleanText(server.display_name);
  const displayName = explicitDisplayName ?? (!isOpaqueMcpLabel(name)
    ? name!
    : description ?? cleanText(server.url) ?? cleanText(server.endpoint_url) ?? cleanText(server.command) ?? serverId ?? cleanText(server.id) ?? 'mcp-server');
  return {
    ...server,
    kind: 'mcp-server',
    id,
    server_id: serverId ?? id,
    name: name ?? displayName,
    display_name: displayName,
    url: server.url ?? server.endpoint_url,
  };
}

/** Each item once, in the order pages arrived, so rows don't reshuffle as more load. */
function uniqueById<T extends { id: string }>(pages: Array<{ items: T[] }>): T[] {
  const byId = new Map<string, T>();
  for (const page of pages) for (const item of page.items) if (!byId.has(item.id)) byId.set(item.id, item);
  return Array.from(byId.values());
}

export function useCatalog({
  runtimeUrl,
  workspaceId,
  workspacePath,
  query,
  pageSize,
  kindFilter,
}: {
  runtimeUrl: string | null;
  workspaceId: string | null;
  workspacePath: string | null;
  /** Searched by skills.sh and the MCP Registry themselves. */
  query: string;
  pageSize: number;
  kindFilter: CatalogKindFilter;
}) {
  const queryClient = useQueryClient();
  const { activeSpace } = useActiveSpace();
  const user = useUser();
  const accountId = user?.id ?? user?.email ?? user?.username ?? user?.open_id;
  const connected = Boolean(accountId && runtimeUrl && activeSpace.connected && runtimeUrl === activeSpace.runtimeUrl);
  const cacheScope = (resource: readonly unknown[], enabled = true) => ({
    queryClient,
    scope: accountId ? { accountId, spaceId: activeSpace.id, resource: ['marketplace', ...resource] } : null,
    generation: activeSpace.generation,
    enabled: connected && enabled,
  });
  const trimmedQuery = query.trim();
  // A one-letter search would only list everything again.
  const skillsEnabled = kindFilter === 'skills' && (trimmedQuery.length === 0 || trimmedQuery.length >= SKILLS_MIN_QUERY);
  const mcpEnabled = kindFilter === 'mcp';

  const skillsQuery = useSpaceCachedInfiniteQuery({
    ...spaceCachedInfiniteQueryOptions({
      ...cacheScope(['skills-sh', trimmedQuery, pageSize], skillsEnabled),
      queryKey: queryKeys.catalogSkillsSh(runtimeUrl, trimmedQuery, pageSize),
      queryFn: (_signal, pageParam: number) => {
        const params = new URLSearchParams({ limit: String(pageSize), page: String(pageParam) });
        if (trimmedQuery) params.set('q', trimmedQuery);
        return runtimeJson<StorePage<StoreSkill>>(runtimeUrl!, `/api/store/community/skills?${params.toString()}`);
      },
      initialPageParam: 0,
      getNextPageParam: (lastPage: StorePage<StoreSkill>) => lastPage.has_more ? (lastPage.page ?? 0) + 1 : undefined,
    }),
    staleTime: 60_000,
    retry: 0,
  });

  const mcpQuery = useSpaceCachedInfiniteQuery({
    ...spaceCachedInfiniteQueryOptions({
      ...cacheScope(['mcp-registry', trimmedQuery, pageSize], mcpEnabled),
      queryKey: queryKeys.catalogMcpRegistry(runtimeUrl, trimmedQuery, pageSize),
      queryFn: (_signal, pageParam: string) => {
        const params = new URLSearchParams({ limit: String(pageSize) });
        if (trimmedQuery) params.set('q', trimmedQuery);
        if (pageParam) params.set('cursor', pageParam);
        return runtimeJson<StorePage<CatalogMcpServer>>(runtimeUrl!, `/api/store/community/mcp-servers?${params.toString()}`);
      },
      initialPageParam: '',
      getNextPageParam: (lastPage: StorePage<CatalogMcpServer>) => lastPage.has_more && lastPage.cursor ? lastPage.cursor : undefined,
    }),
    staleTime: 60_000,
    retry: 0,
  });

  const installedSkillsQuery = useSpaceCachedQuery<SkillInfo[]>({
    ...spaceCachedQueryOptions({
      ...cacheScope(['installed-skills', workspaceId]),
      queryKey: queryKeys.installedSkills(runtimeUrl, workspaceId),
      queryFn: () => {
        const path = workspaceId
          ? `/api/skills?workspace_id=${encodeURIComponent(workspaceId)}`
          : '/api/skills';
        return runtimeJson<SkillInfo[]>(runtimeUrl!, path);
      },
    }),
    staleTime: 10_000,
    retry: 1,
  });

  const globalMcpQuery = useSpaceCachedQuery({
    ...spaceCachedQueryOptions({
      ...cacheScope(['mcp-global']),
      queryKey: [...queryKeys.mcpConfigGlobal(runtimeUrl), 'catalog-summary'],
      queryFn: () => fetchInstalledMcpSummary(runtimeUrl!, '/api/mcp/config/global'),
    }),
    staleTime: 10_000,
    retry: 1,
  });

  const workspaceMcpQuery = useSpaceCachedQuery({
    ...spaceCachedQueryOptions({
      ...cacheScope(['mcp-workspace', workspaceId, workspacePath], Boolean(workspacePath)),
      queryKey: [...queryKeys.mcpConfig(runtimeUrl, workspacePath), 'catalog-summary'],
      queryFn: () => fetchInstalledMcpSummary(
        runtimeUrl!,
        `/api/mcp/config?workspace_root=${encodeURIComponent(workspacePath!)}`,
      ),
    }),
    staleTime: 10_000,
    retry: 1,
  });

  const skills = useMemo<CatalogSkillItem[]>(
    () => uniqueById((skillsQuery.presentationData?.pages ?? []).map((page) => ({ items: page.items.map(normalizeStoreSkill) }))),
    [skillsQuery.presentationData],
  );
  const mcpServers = useMemo<CatalogMcpItem[]>(
    () => uniqueById((mcpQuery.presentationData?.pages ?? []).map((page) => ({ items: page.items.map(normalizeMcpServer) }))),
    [mcpQuery.presentationData],
  );

  const installed = useMemo<InstalledCatalogItem[]>(() => {
    const runtimeById = new Map<string, CatalogMcpItem>();
    for (const server of [
      ...(globalMcpQuery.presentationData?.runtimeServers ?? []).map(normalizeMcpServer),
      ...(workspaceMcpQuery.presentationData?.runtimeServers ?? []).map(normalizeMcpServer),
    ]) {
      if (server.runtime_managed || server.enabled_by_default || server.source === 'runtime') {
        runtimeById.set(server.server_id || server.id, server);
      }
    }
    return [
      ...installedSkillItems(installedSkillsQuery.presentationData ?? []),
      ...installedMcpItems(
        globalMcpQuery.presentationData?.aliases ?? [],
        workspaceMcpQuery.presentationData?.aliases ?? [],
        Array.from(runtimeById.values()),
      ),
    ];
  }, [globalMcpQuery.presentationData, installedSkillsQuery.presentationData, workspaceMcpQuery.presentationData]);

  const errors: CatalogErrors = {
    skills: errorMessage(skillsQuery.error),
    mcp: errorMessage(mcpQuery.error),
    installed: errorMessage(installedSkillsQuery.error ?? globalMcpQuery.error ?? workspaceMcpQuery.error),
  };

  const listQuery = kindFilter === 'skills' ? skillsQuery : mcpQuery;
  const listEnabled = kindFilter === 'skills' ? skillsEnabled : mcpEnabled;
  const installedQueries = kindFilter === 'skills'
    ? [installedSkillsQuery]
    : [globalMcpQuery, ...(workspacePath ? [workspaceMcpQuery] : [])];
  const selectedQueries = [...(listEnabled ? [listQuery] : []), ...installedQueries];
  const hasCachedData = selectedQueries.some(query => query.presentationData !== undefined
    && (query.isCachedData || !connected || query.isError));
  const readOnly = !connected || selectedQueries.some(query => !query.isSuccess || query.isCachedData);
  const isRefreshing = selectedQueries.some(query => query.isFetching);

  const { fetchNextPage, isFetching: listFetching } = listQuery;
  const listLive = connected && listQuery.isSuccess && !listQuery.isCachedData;
  // Never cancel an in-flight refetch (Refresh) to load a page.
  const loadMore = useCallback(() => {
    if (!listLive || listFetching) return;
    void fetchNextPage({ cancelRefetch: false });
  }, [listFetching, listLive, fetchNextPage]);

  return {
    skills,
    mcpServers,
    installed,
    connected,
    readOnly,
    hasCachedData,
    refreshingCache: hasCachedData && isRefreshing,
    refreshFailed: selectedQueries.some(query => query.isError),
    retryRefresh: () => {
      if (!connected || isRefreshing) return;
      void Promise.all(selectedQueries.map(query => query.refetch()));
    },
    /** The active category's list hasn't arrived yet. */
    listLoading: listEnabled && listQuery.isLoading && listQuery.presentationData === undefined,
    fetchingNextPage: listQuery.isFetchingNextPage,
    hasMore: listLive && Boolean(listQuery.hasNextPage),
    // A failed page stops auto-loading until the user retries.
    loadMoreFailed: listQuery.isFetchNextPageError,
    loadMore,
    /** skills.sh's catalog size while browsing; unknown for searches and the Registry. */
    total: listQuery.presentationData?.pages[0]?.total ?? null,
    skippedForShortQuery: kindFilter === 'skills' && trimmedQuery.length > 0 && trimmedQuery.length < SKILLS_MIN_QUERY,
    errors,
  };
}
