import { createElement, useCallback, useState, type ReactNode } from 'react';
import {
  keepPreviousData,
  QueryClient,
  QueryClientProvider,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

import {
  acceptChatPlan,
  createChat,
  deleteChat,
  forkChat,
  fetchStoreLlms,
  requestPlanFeedback,
  selectVariant,
  updateChat,
  type PlanActionResponse,
  type PlanAcceptMode,
} from '../runtime-api/api.js';
import { runtimeQueryKeys } from '../state/query-keys.js';
import {
  installRuntimeMcpServer,
  installRuntimeSkill,
  refreshRuntimeStore,
  type RuntimeInstallDestination,
  type RuntimeInstallMcpServerRequest,
  type RuntimeInstallSkillRequest,
} from '../runtime-api/runtime-mutations.js';
import {
  authUserCacheKey,
  composerPreferencesSignature,
  fetchCatalogAifPlugins,
  fetchCatalogAifSkills,
  fetchCatalogCommunitySkills,
  fetchCatalogMcpServers,
  fetchCatalogStoreSkills,
  fetchMarketplaceSkills,
  RUNTIME_QUERY_PAGE_SIZES,
  RUNTIME_QUERY_STALE_TIMES,
  runtimeQueryApi,
  type CatalogAifPlugin,
  type CatalogAifSkill,
  type CatalogCommunitySkill,
  type CatalogMcpServer,
  type McpConfigResponse,
  type StoreEnvelope,
  type StoreSkill,
  type WorkspaceChatData,
} from '../runtime-api/runtime-queries.js';
import type {
  AuthUser,
  ChatRecord,
  ComposerPreferences,
  ResolveComposerPayload,
  SkillInfo,
  StoreLlm,
  ChatSummary,
  ClientContext,
  Todo,
  WorkspaceMemoryFileResponse,
  WorkspaceMemoryIndexResponse,
} from '../core/types.js';
import type { RuntimeHealth } from '../runtime-api/runtime.js';
import type {
  PlanDetailResponse,
  PlanSummaryResponse,
  WorkspaceSummaryResponse,
} from '../runtime-api/api.js';

export type {
  CatalogAifPlugin,
  CatalogAifSkill,
  CatalogCommunitySkill,
  CatalogMcpServer,
  McpConfigResponse,
  StoreEnvelope,
  StoreSkill,
  WorkspaceChatData,
} from '../runtime-api/runtime-queries.js';

export type {
  RuntimeInstallDestination,
  RuntimeInstallMcpServerRequest,
  RuntimeInstallSkillRequest,
} from '../runtime-api/runtime-mutations.js';

type RuntimeQueryOptions = {
  enabled?: boolean;
  staleTime?: number;
  gcTime?: number;
  refetchInterval?: number | false;
  refetchOnWindowFocus?: boolean;
};

export type RuntimeQueryProviderProps = {
  children: ReactNode;
  client?: QueryClient;
};

export function createRuntimeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: 1,
        refetchOnWindowFocus: false,
      },
      mutations: {
        retry: 0,
      },
    },
  });
}

export function RuntimeQueryProvider({ children, client }: RuntimeQueryProviderProps) {
  const [ownedClient] = useState(createRuntimeQueryClient);
  return createElement(QueryClientProvider, { client: client ?? ownedClient }, children);
}

export type RuntimeInstallMutationInput =
  | {
      kind: 'skill';
      destination: RuntimeInstallDestination;
      request: Omit<RuntimeInstallSkillRequest, 'target' | 'workspace_id' | 'workspace_root'>;
    }
  | {
      kind: 'mcp-server';
      destination: RuntimeInstallDestination;
      request: Pick<RuntimeInstallMcpServerRequest, 'alias' | 'entry'>;
    };

export type RuntimePlanAcceptInput = {
  slug: string;
  harnessMode?: PlanAcceptMode;
};

export type RuntimePlanFeedbackInput = {
  slug: string;
  feedback: string;
};

type RuntimeMutationScope = {
  runtimeUrl?: string | null;
  workspaceId?: string | null;
};

type RuntimeChatMutationScope = RuntimeMutationScope & {
  chatId?: string | null;
};

export type RuntimeCreateChatInput = RuntimeMutationScope & {
  title?: string | null;
  composerPreferences: ComposerPreferences;
  clientContext?: ClientContext | null;
};

export type RuntimeUpdateChatInput = RuntimeChatMutationScope & {
  title?: string | null;
  isPinned?: boolean | null;
  composerPreferences?: ComposerPreferences | null;
};

export type RuntimeDeleteChatInput = RuntimeChatMutationScope;

export type RuntimeForkChatInput = RuntimeChatMutationScope & {
  messageId: string;
};

export type RuntimeSelectVariantInput = RuntimeChatMutationScope & {
  messageId: string;
};

function requireRuntimeUrl(scope: RuntimeMutationScope, runtimeUrl?: string | null): string {
  const value = runtimeUrl ?? scope.runtimeUrl;
  if (!value) throw new Error('Runtime not connected.');
  return value;
}

function requireWorkspaceId(scope: RuntimeMutationScope, workspaceId?: string | null): string {
  const value = workspaceId ?? scope.workspaceId;
  if (!value) throw new Error('No active workspace is available.');
  return value;
}

function requireChatId(scope: RuntimeChatMutationScope, chatId?: string | null): string {
  const value = chatId ?? scope.chatId;
  if (!value) throw new Error('Chat is not ready.');
  return value;
}

export function useRuntimeHealth(runtimeUrl: string | null) {
  return useQuery<RuntimeHealth | null>({
    queryKey: runtimeQueryKeys.runtimeHealth(runtimeUrl),
    queryFn: () => runtimeQueryApi.health(runtimeUrl!),
    enabled: Boolean(runtimeUrl),
    staleTime: RUNTIME_QUERY_STALE_TIMES.runtimeHealth,
    refetchInterval: RUNTIME_QUERY_STALE_TIMES.runtimeHealth,
  });
}

export function useRuntimeWorkspaces(runtimeUrl: string | null) {
  return useQuery<WorkspaceSummaryResponse[]>({
    queryKey: runtimeQueryKeys.runtimeWorkspaces(runtimeUrl),
    queryFn: () => runtimeQueryApi.workspaces(runtimeUrl!),
    enabled: Boolean(runtimeUrl),
    staleTime: RUNTIME_QUERY_STALE_TIMES.workspaces,
    retry: 1,
  });
}

export function useRuntimeWorkspaceChats({
  runtimeUrl,
  workspaceId,
  cacheKey,
  enabled = true,
  pageSize = RUNTIME_QUERY_PAGE_SIZES.workspaceChats,
  staleTime = RUNTIME_QUERY_STALE_TIMES.workspaceChats,
}: {
  runtimeUrl: string | null;
  workspaceId: string | null;
  cacheKey: string;
  enabled?: boolean;
  pageSize?: number;
  staleTime?: number;
}) {
  const [limit, setLimit] = useState<number>(pageSize);

  const query = useQuery<WorkspaceChatData>({
    queryKey: runtimeQueryKeys.workspaceChats(runtimeUrl, cacheKey, limit),
    queryFn: () => runtimeQueryApi.workspaceChats(runtimeUrl!, workspaceId!, limit),
    enabled: enabled && Boolean(runtimeUrl && workspaceId),
    staleTime,
    gcTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    placeholderData: keepPreviousData,
  });

  const loadMore = useCallback(() => {
    setLimit((previous) => previous + pageSize);
  }, [pageSize]);

  return {
    ...query,
    loadMore,
    hasMore: query.data?.hasMore ?? false,
    isFetchingMore: query.isFetching && query.isPlaceholderData,
  };
}

export function useRuntimeChat(
  runtimeUrl: string | null,
  workspaceId: string | null,
  chatId: string | null,
) {
  return useQuery<ChatRecord>({
    queryKey: runtimeQueryKeys.chat(runtimeUrl, workspaceId, chatId),
    queryFn: () => runtimeQueryApi.chat(runtimeUrl!, workspaceId!, chatId!),
    enabled: Boolean(runtimeUrl && workspaceId && chatId),
    staleTime: RUNTIME_QUERY_STALE_TIMES.workspaceChats,
  });
}

export function useRuntimeChatTodos(
  runtimeUrl: string | null,
  workspaceId: string | null,
  chatId: string | null,
  options: RuntimeQueryOptions = {},
) {
  return useQuery<Todo[]>({
    queryKey: runtimeQueryKeys.chatTodos(runtimeUrl, workspaceId, chatId),
    queryFn: () => runtimeQueryApi.chatTodos(runtimeUrl!, workspaceId!, chatId!),
    enabled: (options.enabled ?? true) && Boolean(runtimeUrl && workspaceId && chatId),
    staleTime: options.staleTime ?? RUNTIME_QUERY_STALE_TIMES.chatTodos,
    gcTime: options.gcTime,
    refetchInterval: options.refetchInterval,
    refetchOnWindowFocus: options.refetchOnWindowFocus,
    retry: 1,
  });
}

export function useRuntimeChatPlans(
  runtimeUrl: string | null,
  workspaceId: string | null,
  chatId: string | null,
) {
  return useQuery<PlanSummaryResponse[]>({
    queryKey: runtimeQueryKeys.chatPlans(runtimeUrl, workspaceId, chatId),
    queryFn: () => runtimeQueryApi.chatPlans(runtimeUrl!, workspaceId!, chatId!),
    enabled: Boolean(runtimeUrl && workspaceId && chatId),
    staleTime: RUNTIME_QUERY_STALE_TIMES.chatPlans,
    retry: 1,
  });
}

export function useRuntimeChatPlan(
  runtimeUrl: string | null,
  workspaceId: string | null,
  chatId: string | null,
  slug: string | null,
) {
  return useQuery<PlanDetailResponse>({
    queryKey: runtimeQueryKeys.chatPlan(runtimeUrl, workspaceId, chatId, slug),
    queryFn: () => runtimeQueryApi.chatPlan(runtimeUrl!, workspaceId!, chatId!, slug!),
    enabled: Boolean(runtimeUrl && workspaceId && chatId && slug),
    staleTime: RUNTIME_QUERY_STALE_TIMES.chatPlans,
    retry: 1,
  });
}

export function useRuntimeStoreLlms(
  runtimeUrl: string | null,
  user: AuthUser | null,
) {
  const userKey = authUserCacheKey(user);
  const query = useQuery<StoreLlm[]>({
    queryKey: runtimeQueryKeys.storeLlms(runtimeUrl, userKey),
    queryFn: () => fetchStoreLlms(runtimeUrl!),
    enabled: Boolean(runtimeUrl),
    staleTime: RUNTIME_QUERY_STALE_TIMES.storeRegistry,
    refetchInterval: RUNTIME_QUERY_STALE_TIMES.storeRegistry,
    refetchOnWindowFocus: true,
  });

  return {
    ...query,
    llms: query.data ?? [],
  };
}

export function useRuntimeComposerResolve(
  runtimeUrl: string | null,
  preferences: ComposerPreferences | null,
) {
  const signature = preferences ? composerPreferencesSignature(preferences) : 'none';
  return useQuery<ResolveComposerPayload>({
    queryKey: runtimeQueryKeys.composerResolve(runtimeUrl, signature),
    queryFn: () => runtimeQueryApi.resolveComposer(runtimeUrl!, preferences!),
    enabled: Boolean(runtimeUrl && preferences),
    staleTime: RUNTIME_QUERY_STALE_TIMES.storeRegistry,
  });
}

export function useRuntimeInstalledSkills(
  runtimeUrl: string | null,
  workspaceId: string | null | undefined,
) {
  return useQuery<SkillInfo[]>({
    queryKey: runtimeQueryKeys.installedSkills(runtimeUrl, workspaceId ?? null),
    queryFn: () => runtimeQueryApi.installedSkills(runtimeUrl!, workspaceId),
    enabled: Boolean(runtimeUrl),
    staleTime: RUNTIME_QUERY_STALE_TIMES.installedCapabilities,
    retry: 1,
  });
}

export function useRuntimeMcpConfigGlobal(runtimeUrl: string | null) {
  return useQuery<McpConfigResponse>({
    queryKey: runtimeQueryKeys.mcpConfigGlobal(runtimeUrl),
    queryFn: () => runtimeQueryApi.globalMcpConfig(runtimeUrl!),
    enabled: Boolean(runtimeUrl),
    staleTime: RUNTIME_QUERY_STALE_TIMES.installedCapabilities,
    retry: 1,
  });
}

export function useRuntimeMcpConfig(
  runtimeUrl: string | null,
  workspacePath: string | null,
) {
  return useQuery<McpConfigResponse>({
    queryKey: runtimeQueryKeys.mcpConfig(runtimeUrl, workspacePath),
    queryFn: () => runtimeQueryApi.workspaceMcpConfig(runtimeUrl!, workspacePath!),
    enabled: Boolean(runtimeUrl && workspacePath),
    staleTime: RUNTIME_QUERY_STALE_TIMES.installedCapabilities,
    retry: 1,
  });
}

export function useRuntimeWorkspaceMemoryIndex(
  runtimeUrl: string | null,
  workspaceId: string | null,
  options: RuntimeQueryOptions = {},
) {
  return useQuery<WorkspaceMemoryIndexResponse>({
    queryKey: runtimeQueryKeys.workspaceMemoryIndex(runtimeUrl, workspaceId),
    queryFn: () => runtimeQueryApi.workspaceMemoryIndex(runtimeUrl!, workspaceId!),
    enabled: (options.enabled ?? true) && Boolean(runtimeUrl && workspaceId),
    staleTime: options.staleTime ?? RUNTIME_QUERY_STALE_TIMES.workspaceMemory,
    gcTime: options.gcTime,
    refetchInterval: options.refetchInterval,
    refetchOnWindowFocus: options.refetchOnWindowFocus,
    retry: 1,
  });
}

export function useRuntimeGlobalMemoryIndex(
  runtimeUrl: string | null,
  options: RuntimeQueryOptions = {},
) {
  return useQuery<WorkspaceMemoryIndexResponse>({
    queryKey: runtimeQueryKeys.globalMemoryIndex(runtimeUrl),
    queryFn: () => runtimeQueryApi.globalMemoryIndex(runtimeUrl!),
    enabled: (options.enabled ?? true) && Boolean(runtimeUrl),
    staleTime: options.staleTime ?? RUNTIME_QUERY_STALE_TIMES.workspaceMemory,
    gcTime: options.gcTime,
    refetchInterval: options.refetchInterval,
    refetchOnWindowFocus: options.refetchOnWindowFocus,
    retry: 1,
  });
}

export function useRuntimeGlobalMemoryFile(
  runtimeUrl: string | null,
  path: string | null,
  options: RuntimeQueryOptions = {},
) {
  return useQuery<WorkspaceMemoryFileResponse>({
    queryKey: runtimeQueryKeys.globalMemoryFile(runtimeUrl, path),
    queryFn: () => runtimeQueryApi.globalMemoryFile(runtimeUrl!, path!),
    enabled: (options.enabled ?? true) && Boolean(runtimeUrl && path),
    staleTime: options.staleTime ?? RUNTIME_QUERY_STALE_TIMES.workspaceMemory,
    gcTime: options.gcTime,
    refetchInterval: options.refetchInterval,
    refetchOnWindowFocus: options.refetchOnWindowFocus,
    retry: 1,
  });
}

export function useRuntimeWorkspaceMemoryFile(
  runtimeUrl: string | null,
  workspaceId: string | null,
  path: string | null,
  options: RuntimeQueryOptions = {},
) {
  return useQuery<WorkspaceMemoryFileResponse>({
    queryKey: runtimeQueryKeys.workspaceMemoryFile(runtimeUrl, workspaceId, path),
    queryFn: () => runtimeQueryApi.workspaceMemoryFile(runtimeUrl!, workspaceId!, path!),
    enabled: (options.enabled ?? true) && Boolean(runtimeUrl && workspaceId && path),
    staleTime: options.staleTime ?? RUNTIME_QUERY_STALE_TIMES.workspaceMemory,
    gcTime: options.gcTime,
    refetchInterval: options.refetchInterval,
    refetchOnWindowFocus: options.refetchOnWindowFocus,
    retry: 1,
  });
}

export function useCatalogAifSkills(runtimeUrl: string | null) {
  return useQuery<StoreEnvelope<CatalogAifSkill>>({
    queryKey: runtimeQueryKeys.catalogAifSkills(runtimeUrl),
    queryFn: () => fetchCatalogAifSkills(runtimeUrl!),
    enabled: Boolean(runtimeUrl),
    staleTime: RUNTIME_QUERY_STALE_TIMES.catalog,
    retry: 0,
  });
}

export function useCatalogStoreSkills(runtimeUrl: string | null) {
  return useQuery<StoreSkill[]>({
    queryKey: runtimeQueryKeys.catalogSkills(runtimeUrl),
    queryFn: () => fetchCatalogStoreSkills(runtimeUrl!),
    enabled: Boolean(runtimeUrl),
    staleTime: RUNTIME_QUERY_STALE_TIMES.catalog,
    retry: 0,
  });
}

export function useMarketplaceSkills({
  runtimeUrl,
  storeType,
  query = '',
  page = 0,
  limit = 50,
  enabled = true,
}: {
  runtimeUrl: string | null;
  storeType: 'in_house' | 'community';
  query?: string;
  page?: number;
  limit?: number;
  enabled?: boolean;
}) {
  const queryKey = storeType === 'in_house'
    ? runtimeQueryKeys.catalogSkills(runtimeUrl)
    : runtimeQueryKeys.catalogCommunitySkills(runtimeUrl, query, page, limit);
  return useQuery<StoreEnvelope<StoreSkill>>({
    queryKey,
    queryFn: () => fetchMarketplaceSkills(runtimeUrl!, storeType, query, page, limit),
    enabled: Boolean(runtimeUrl) && enabled,
    staleTime: RUNTIME_QUERY_STALE_TIMES.catalog,
    retry: 0,
    placeholderData: (previousData) => previousData,
  });
}

export function useCatalogAifPlugins(runtimeUrl: string | null) {
  return useQuery<StoreEnvelope<CatalogAifPlugin>>({
    queryKey: runtimeQueryKeys.catalogAifPlugins(runtimeUrl),
    queryFn: () => fetchCatalogAifPlugins(runtimeUrl!),
    enabled: Boolean(runtimeUrl),
    staleTime: RUNTIME_QUERY_STALE_TIMES.catalog,
    retry: 0,
  });
}

export function useCatalogCommunitySkills({
  runtimeUrl,
  query,
  page,
  limit,
  enabled,
}: {
  runtimeUrl: string | null;
  query: string;
  page: number;
  limit: number;
  enabled: boolean;
}) {
  return useQuery<StoreEnvelope<CatalogCommunitySkill>>({
    queryKey: runtimeQueryKeys.catalogCommunitySkills(runtimeUrl, query, page, limit),
    queryFn: () => fetchCatalogCommunitySkills(runtimeUrl!, query, page, limit),
    enabled: Boolean(runtimeUrl) && enabled,
    staleTime: RUNTIME_QUERY_STALE_TIMES.catalog,
    retry: 0,
    placeholderData: (previousData) => previousData,
  });
}

export function useCatalogMcpServers(runtimeUrl: string | null) {
  return useQuery<CatalogMcpServer[]>({
    queryKey: runtimeQueryKeys.catalogMcpServers(runtimeUrl),
    queryFn: () => fetchCatalogMcpServers(runtimeUrl!),
    enabled: Boolean(runtimeUrl),
    staleTime: RUNTIME_QUERY_STALE_TIMES.catalog,
    retry: 1,
  });
}

export function useRuntimeInstallMutation({
  runtimeUrl,
  workspaceId,
  workspaceRoot,
}: {
  runtimeUrl: string | null;
  workspaceId: string | null;
  workspaceRoot: string | null;
}) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: RuntimeInstallMutationInput) => {
      if (!runtimeUrl) throw new Error('Runtime not connected.');
      if (input.destination === 'workspace' && !workspaceRoot) {
        throw new Error('No active workspace is available.');
      }

      if (input.kind === 'skill') {
        return installRuntimeSkill(runtimeUrl, {
          ...input.request,
          target: input.destination,
          ...(input.destination === 'workspace'
            ? {
                workspace_id: workspaceId,
                workspace_root: workspaceRoot,
              }
            : {}),
        });
      }

      return installRuntimeMcpServer(runtimeUrl, {
        ...input.request,
        destination: input.destination,
        workspace_root: input.destination === 'workspace' ? workspaceRoot : null,
      });
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.installedSkillsAll() }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.installedSkills(runtimeUrl, workspaceId) }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.mcpConfigGlobal(runtimeUrl) }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.mcpConfig(runtimeUrl, workspaceRoot) }),
      ]);
    },
  });
}

export function useRuntimeStoreRefreshMutation(runtimeUrl: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      if (!runtimeUrl) throw new Error('Runtime not connected.');
      return refreshRuntimeStore(runtimeUrl);
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.catalogSkills(runtimeUrl) }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.catalogAifSkills(runtimeUrl) }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.catalogAifPlugins(runtimeUrl) }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.catalogMcpServers(runtimeUrl) }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.catalogCommunitySkillsAll() }),
      ]);
    },
  });
}

export function useRuntimeCreateChatMutation(scope: RuntimeMutationScope = {}) {
  const queryClient = useQueryClient();

  return useMutation<ChatSummary, Error, RuntimeCreateChatInput>({
    mutationFn: async (input) => {
      const runtimeUrl = requireRuntimeUrl(scope, input.runtimeUrl);
      const workspaceId = requireWorkspaceId(scope, input.workspaceId);
      return createChat(runtimeUrl, workspaceId, {
        title: input.title,
        composerPreferences: input.composerPreferences,
        clientContext: input.clientContext,
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.workspaceChatsAll() });
    },
  });
}

export function useRuntimeUpdateChatMutation(scope: RuntimeChatMutationScope = {}) {
  const queryClient = useQueryClient();

  return useMutation<ChatSummary, Error, RuntimeUpdateChatInput>({
    mutationFn: async (input) => {
      const runtimeUrl = requireRuntimeUrl(scope, input.runtimeUrl);
      const workspaceId = requireWorkspaceId(scope, input.workspaceId);
      const chatId = requireChatId(scope, input.chatId);
      return updateChat(runtimeUrl, workspaceId, chatId, {
        title: input.title,
        isPinned: input.isPinned,
        composerPreferences: input.composerPreferences,
      });
    },
    onSuccess: async (updatedChat, input) => {
      const runtimeUrl = input.runtimeUrl ?? scope.runtimeUrl ?? null;
      const workspaceId = input.workspaceId ?? scope.workspaceId ?? null;
      const chatId = input.chatId ?? scope.chatId ?? updatedChat.chat_id;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.workspaceChatsAll() }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.chat(runtimeUrl, workspaceId, chatId) }),
      ]);
    },
  });
}

export function useRuntimeDeleteChatMutation(scope: RuntimeChatMutationScope = {}) {
  const queryClient = useQueryClient();

  return useMutation<void, Error, RuntimeDeleteChatInput>({
    mutationFn: async (input) => {
      const runtimeUrl = requireRuntimeUrl(scope, input.runtimeUrl);
      const workspaceId = requireWorkspaceId(scope, input.workspaceId);
      const chatId = requireChatId(scope, input.chatId);
      await deleteChat(runtimeUrl, workspaceId, chatId);
    },
    onSuccess: async (_result, input) => {
      const runtimeUrl = input.runtimeUrl ?? scope.runtimeUrl ?? null;
      const workspaceId = input.workspaceId ?? scope.workspaceId ?? null;
      const chatId = input.chatId ?? scope.chatId ?? null;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.workspaceChatsAll() }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.chat(runtimeUrl, workspaceId, chatId) }),
      ]);
    },
  });
}

export function useRuntimeForkChatMutation(scope: RuntimeChatMutationScope = {}) {
  const queryClient = useQueryClient();

  return useMutation<ChatSummary, Error, RuntimeForkChatInput>({
    mutationFn: async (input) => {
      const runtimeUrl = requireRuntimeUrl(scope, input.runtimeUrl);
      const workspaceId = requireWorkspaceId(scope, input.workspaceId);
      const chatId = requireChatId(scope, input.chatId);
      return forkChat(runtimeUrl, workspaceId, chatId, input.messageId);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.workspaceChatsAll() });
    },
  });
}

export function useRuntimeSelectVariantMutation(scope: RuntimeChatMutationScope = {}) {
  const queryClient = useQueryClient();

  return useMutation<void, Error, RuntimeSelectVariantInput>({
    mutationFn: async (input) => {
      const runtimeUrl = requireRuntimeUrl(scope, input.runtimeUrl);
      const workspaceId = requireWorkspaceId(scope, input.workspaceId);
      const chatId = requireChatId(scope, input.chatId);
      await selectVariant(runtimeUrl, workspaceId, chatId, input.messageId);
    },
    onSuccess: async (_result, input) => {
      const runtimeUrl = input.runtimeUrl ?? scope.runtimeUrl ?? null;
      const workspaceId = input.workspaceId ?? scope.workspaceId ?? null;
      const chatId = input.chatId ?? scope.chatId ?? null;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.workspaceChatsAll() }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.chat(runtimeUrl, workspaceId, chatId) }),
        queryClient.invalidateQueries({
          queryKey: runtimeQueryKeys.chatVariants(runtimeUrl, workspaceId ?? '', chatId ?? '', input.messageId),
        }),
      ]);
    },
  });
}

export function useRuntimePlanAcceptMutation({
  runtimeUrl,
  workspaceId,
  chatId,
}: {
  runtimeUrl: string | null;
  workspaceId: string | null;
  chatId: string | null;
}) {
  const queryClient = useQueryClient();

  return useMutation<PlanActionResponse, Error, RuntimePlanAcceptInput>({
    mutationFn: async ({ slug, harnessMode }) => {
      if (!runtimeUrl || !workspaceId || !chatId) {
        throw new Error('Chat is not ready.');
      }
      return acceptChatPlan(runtimeUrl, workspaceId, chatId, slug, harnessMode);
    },
    onSuccess: async (_result, { slug }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.chatPlans(runtimeUrl, workspaceId, chatId) }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.chatPlan(runtimeUrl, workspaceId, chatId, slug) }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.chat(runtimeUrl, workspaceId, chatId) }),
      ]);
    },
  });
}

export function useRuntimePlanFeedbackMutation({
  runtimeUrl,
  workspaceId,
  chatId,
}: {
  runtimeUrl: string | null;
  workspaceId: string | null;
  chatId: string | null;
}) {
  const queryClient = useQueryClient();

  return useMutation<PlanActionResponse, Error, RuntimePlanFeedbackInput>({
    mutationFn: async ({ slug, feedback }) => {
      if (!runtimeUrl || !workspaceId || !chatId) {
        throw new Error('Chat is not ready.');
      }
      return requestPlanFeedback(runtimeUrl, workspaceId, chatId, slug, feedback);
    },
    onSuccess: async (_result, { slug }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.chatPlans(runtimeUrl, workspaceId, chatId) }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.chatPlan(runtimeUrl, workspaceId, chatId, slug) }),
        queryClient.invalidateQueries({ queryKey: runtimeQueryKeys.chat(runtimeUrl, workspaceId, chatId) }),
      ]);
    },
  });
}
