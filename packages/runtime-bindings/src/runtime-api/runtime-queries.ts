import { httpFetch } from '../core/http.js';
import {
  fetchChat,
  fetchChatTodos,
  fetchModels,
  fetchPinnedChats,
  fetchStoreLlms,
  fetchStoreMcpServers,
  getGlobalMemoryFile,
  getChatPlan,
  getWorkspaceMemoryFile,
  listChatPlans,
  listChats,
  listGlobalMemory,
  listWorkspaceMemory,
  listWorkspaces,
  resolveComposerPreferences,
  runtimeJson,
} from './api.js';
import { WORKSPACE_HISTORY_PAGE_SIZE } from '../chat/chat-history.js';
import type { RuntimeHealth } from './runtime.js';
import type {
  AuthUser,
  ChatRecord,
  ChatSummary,
  ComposerPreferences,
  ModelInfo,
  ResolveComposerPayload,
  SkillInfo,
  StoreLlm,
  StoreMcpServer,
  Todo,
  WorkspaceMemoryFileResponse,
  WorkspaceMemoryIndexResponse,
} from '../core/types.js';
import type {
  PlanDetailResponse,
  PlanSummaryResponse,
  WorkspaceSummaryResponse,
} from './api.js';

export const RUNTIME_QUERY_STALE_TIMES = {
  runtimeHealth: 5_000,
  workspaces: 10_000,
  workspaceChats: 10_000,
  storeRegistry: 30_000,
  catalog: 60_000,
  installedCapabilities: 10_000,
  workspaceMemory: 10_000,
  chatTodos: 5_000,
  chatPlans: 5_000,
} as const;

export const RUNTIME_QUERY_PAGE_SIZES = {
  workspaceChats: WORKSPACE_HISTORY_PAGE_SIZE,
  communityCatalog: 24,
} as const;

export type WorkspaceChatData = {
  pinnedChats: ChatSummary[];
  recentChats: ChatSummary[];
  hasMore: boolean;
};

export type RuntimeRegistryData = {
  models: ModelInfo[];
  llms: StoreLlm[];
  mcpServers: StoreMcpServer[];
};

export type StoreEnvelope<T> = {
  items: T[];
  warning?: string | null;
  stale?: boolean;
  fetched_at?: number | null;
  page?: number;
  limit?: number;
  total?: number | null;
  has_more?: boolean;
};

export type CatalogMcpServer = StoreMcpServer & {
  icon?: string;
  install_hint?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  listed_in_marketplace?: boolean;
};

export type CatalogAifSkill = {
  id: string;
  skill_id?: string;
  display_name?: string;
  name?: string;
  description?: string;
  author?: string;
  path?: string;
  entrypoint?: string | null;
  dependsOn?: string[];
};

export type CatalogCommunitySkill = {
  id: string;
  slug: string;
  name: string;
  source: string;
  installs?: number;
  isOfficial?: boolean;
  sourceType?: string | null;
  installUrl?: string | null;
  url?: string;
  description?: string | null;
  isDuplicate?: boolean;
};

export type CatalogAifPlugin = {
  id: string;
  display_name?: string;
  name?: string;
  description?: string;
  path?: string;
  manifest?: string | null;
  agentManifests?: Record<string, string>;
  related_skills?: string[];
  install_supported: false;
};

export type StoreSkill = {
  catalog_id?: string;
  /** Imported and approved by Marketplace admins: install by skill_id at this revision. */
  reviewed?: boolean;
  revision_id?: string;
  install_name?: string;
  approved_at?: string | null;
  skill_id: string;
  display_name: string;
  description?: string;
  version?: string;
  category?: string;
  tags?: string[];
  icon?: string;
  author?: string;
  package?: string;
  install_method?: string;
  install_source?: 'yaml' | 'aif' | 'community' | 'upload';
  item_id?: string | null;
  listed_in_marketplace?: boolean;
  vercel_repo?: string | null;
  store_type?: 'in_house' | 'community';
  setup_instructions?: string;
  recommended?: boolean;
  downloads?: number;
  rating_average?: number;
  rating_count?: number;
};

export type McpConfigResponse = {
  mcp_servers: Record<string, unknown>;
  runtime_mcp_servers?: CatalogMcpServer[];
  enabled_mcp_servers?: CatalogMcpServer[];
};

export function authUserCacheKey(user: AuthUser | null): string | null {
  return user?.id ?? user?.email ?? user?.username ?? user?.open_id ?? null;
}

export function composerPreferencesSignature(preferences: ComposerPreferences): string {
  return JSON.stringify({
    mode: preferences.mode ?? null,
    llm_id: preferences.llm_id ?? null,
    extra_tool_server_ids: [...preferences.extra_tool_server_ids].sort(),
    disabled_mcp_server_ids: [...(preferences.disabled_mcp_server_ids ?? [])].sort(),
  });
}

export async function fetchWorkspaceChats(
  runtimeUrl: string,
  workspaceId: string,
  limit: number,
): Promise<WorkspaceChatData> {
  const [pinnedChats, allChats] = await Promise.all([
    fetchPinnedChats(runtimeUrl, workspaceId),
    listChats(runtimeUrl, workspaceId, { limit }),
  ]);

  const pinnedIds = new Set(pinnedChats.map((chat) => chat.chat_id));
  const recentChats = allChats.filter((chat) => !pinnedIds.has(chat.chat_id) && !chat.is_pinned);
  return {
    pinnedChats,
    recentChats,
    hasMore: allChats.length >= limit,
  };
}

export async function fetchRuntimeRegistry(runtimeUrl: string): Promise<RuntimeRegistryData> {
  const [models, llms, mcpServers] = await Promise.all([
    fetchModels(runtimeUrl),
    fetchStoreLlms(runtimeUrl),
    fetchStoreMcpServers(runtimeUrl),
  ]);
  return { models, llms, mcpServers };
}

export async function fetchRuntimeHealthSnapshot(
  runtimeUrl: string,
  fetchImpl: typeof fetch = httpFetch,
): Promise<RuntimeHealth | null> {
  try {
    const response = await fetchImpl(`${runtimeUrl}/health`);
    if (!response.ok) return null;
    return await response.json() as RuntimeHealth;
  } catch {
    return null;
  }
}

export async function fetchInstalledSkills(
  runtimeUrl: string,
  workspaceId: string | null | undefined,
): Promise<SkillInfo[]> {
  const path = workspaceId
    ? `/api/skills?workspace_id=${encodeURIComponent(workspaceId)}`
    : '/api/skills';
  return runtimeJson<SkillInfo[]>(runtimeUrl, path);
}

export async function fetchGlobalMcpConfig(runtimeUrl: string): Promise<McpConfigResponse> {
  return runtimeJson<McpConfigResponse>(runtimeUrl, '/api/mcp/config/global');
}

export async function fetchWorkspaceMcpConfig(
  runtimeUrl: string,
  workspacePath: string,
): Promise<McpConfigResponse> {
  return runtimeJson<McpConfigResponse>(
    runtimeUrl,
    `/api/mcp/config?workspace_root=${encodeURIComponent(workspacePath)}`,
  );
}

export async function fetchCatalogAifSkills(
  runtimeUrl: string,
): Promise<StoreEnvelope<CatalogAifSkill>> {
  return runtimeJson<StoreEnvelope<CatalogAifSkill>>(runtimeUrl, '/api/store/aif/skills');
}

export async function fetchCatalogStoreSkills(runtimeUrl: string): Promise<StoreSkill[]> {
  return runtimeJson<StoreSkill[]>(runtimeUrl, '/api/store/skills');
}

export async function fetchMarketplaceSkills(
  runtimeUrl: string,
  storeType: 'in_house' | 'community',
  query = '',
  page = 0,
  limit = 50,
): Promise<StoreEnvelope<StoreSkill>> {
  const params = new URLSearchParams({
    store_type: storeType,
    limit: String(limit),
    page: String(page),
  });
  if (query) params.set('q', query);
  return runtimeJson<StoreEnvelope<StoreSkill>>(
    runtimeUrl,
    `/api/store/skills/catalog?${params.toString()}`,
  );
}

export async function fetchCatalogAifPlugins(
  runtimeUrl: string,
): Promise<StoreEnvelope<CatalogAifPlugin>> {
  return runtimeJson<StoreEnvelope<CatalogAifPlugin>>(runtimeUrl, '/api/store/aif/plugins');
}

export async function fetchCatalogCommunitySkills(
  runtimeUrl: string,
  query: string,
  page: number,
  limit: number,
): Promise<StoreEnvelope<CatalogCommunitySkill>> {
  const params = new URLSearchParams({
    limit: String(limit),
    page: String(page),
  });
  if (query) params.set('q', query);
  return runtimeJson<StoreEnvelope<CatalogCommunitySkill>>(
    runtimeUrl,
    `/api/store/community/skills?${params.toString()}`,
  );
}

export async function fetchCatalogMcpServers(runtimeUrl: string): Promise<CatalogMcpServer[]> {
  return runtimeJson<CatalogMcpServer[]>(runtimeUrl, '/api/store/mcp-servers');
}

export type RuntimeQueryApi = {
  health: (runtimeUrl: string) => Promise<RuntimeHealth | null>;
  workspaces: (runtimeUrl: string) => Promise<WorkspaceSummaryResponse[]>;
  chat: (runtimeUrl: string, workspaceId: string, chatId: string) => Promise<ChatRecord>;
  chatTodos: (runtimeUrl: string, workspaceId: string, chatId: string) => Promise<Todo[]>;
  chatPlans: (runtimeUrl: string, workspaceId: string, chatId: string) => Promise<PlanSummaryResponse[]>;
  chatPlan: (
    runtimeUrl: string,
    workspaceId: string,
    chatId: string,
    slug: string,
  ) => Promise<PlanDetailResponse>;
  workspaceChats: (runtimeUrl: string, workspaceId: string, limit: number) => Promise<WorkspaceChatData>;
  registry: (runtimeUrl: string) => Promise<RuntimeRegistryData>;
  resolveComposer: (
    runtimeUrl: string,
    preferences: ComposerPreferences,
  ) => Promise<ResolveComposerPayload>;
  installedSkills: (runtimeUrl: string, workspaceId?: string | null) => Promise<SkillInfo[]>;
  globalMcpConfig: (runtimeUrl: string) => Promise<McpConfigResponse>;
  workspaceMcpConfig: (runtimeUrl: string, workspacePath: string) => Promise<McpConfigResponse>;
  globalMemoryIndex: (runtimeUrl: string) => Promise<WorkspaceMemoryIndexResponse>;
  globalMemoryFile: (
    runtimeUrl: string,
    path: string,
  ) => Promise<WorkspaceMemoryFileResponse>;
  workspaceMemoryIndex: (runtimeUrl: string, workspaceId: string) => Promise<WorkspaceMemoryIndexResponse>;
  workspaceMemoryFile: (
    runtimeUrl: string,
    workspaceId: string,
    path: string,
  ) => Promise<WorkspaceMemoryFileResponse>;
};

export const runtimeQueryApi: RuntimeQueryApi = {
  health: fetchRuntimeHealthSnapshot,
  workspaces: listWorkspaces,
  chat: fetchChat,
  chatTodos: fetchChatTodos,
  chatPlans: listChatPlans,
  chatPlan: getChatPlan,
  workspaceChats: fetchWorkspaceChats,
  registry: fetchRuntimeRegistry,
  resolveComposer: resolveComposerPreferences,
  installedSkills: fetchInstalledSkills,
  globalMcpConfig: fetchGlobalMcpConfig,
  workspaceMcpConfig: fetchWorkspaceMcpConfig,
  globalMemoryIndex: listGlobalMemory,
  globalMemoryFile: getGlobalMemoryFile,
  workspaceMemoryIndex: listWorkspaceMemory,
  workspaceMemoryFile: getWorkspaceMemoryFile,
};
