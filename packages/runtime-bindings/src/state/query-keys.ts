/**
 * Runtime-owned React Query key factories shared by Desktop and VS Code.
 *
 * Keep host-only domains (git, SSH tunnels, Electron filesystem IPC, updater
 * state) in the host client. Everything here is backed by the local runtime
 * HTTP/socket contract and can be reused by any runtime client.
 */

export const runtimeQueryKeys = {
  runtimeHealth: (runtimeUrl: string | null) =>
    ['runtime-health', runtimeUrl] as const,

  runtimeWorkspaces: (runtimeUrl: string | null) =>
    ['runtime-workspaces', runtimeUrl] as const,

  workspaceChats: (runtimeUrl: string | null, cacheKey: string, limit: number) =>
    ['workspaceChats', runtimeUrl, cacheKey, limit] as const,
  workspaceChatsAll: () => ['workspaceChats'] as const,

  chat: (runtimeUrl: string | null, workspaceId: string | null, chatId: string | null) =>
    ['chat', runtimeUrl, workspaceId, chatId] as const,
  chatTodos: (runtimeUrl: string | null, workspaceId: string | null, chatId: string | null) =>
    ['chat-todos', runtimeUrl, workspaceId, chatId] as const,
  chatPlans: (runtimeUrl: string | null, workspaceId: string | null, chatId: string | null) =>
    ['chat-plans', runtimeUrl, workspaceId, chatId] as const,
  chatPlan: (
    runtimeUrl: string | null,
    workspaceId: string | null,
    chatId: string | null,
    slug: string | null,
  ) => ['chat-plan', runtimeUrl, workspaceId, chatId, slug] as const,
  chatVariants: (
    runtimeUrl: string | null,
    workspaceId: string,
    chatId: string,
    messageId: string,
  ) => ['chatVariants', runtimeUrl, workspaceId, chatId, messageId] as const,
  scratchpadProviders: (runtimeUrl: string | null, workspaceId: string | null) =>
    ['scratchpad-providers', runtimeUrl, workspaceId] as const,

  storeLlms: (runtimeUrl: string | null, userKey: string | null) =>
    ['store-llms', runtimeUrl, userKey] as const,
  storeMcpServers: (runtimeUrl: string | null) =>
    ['store-mcp-servers', runtimeUrl] as const,
  storeModels: (runtimeUrl: string | null) =>
    ['store-models', runtimeUrl] as const,
  composerResolve: (runtimeUrl: string | null, signature: string) =>
    ['composer-resolve', runtimeUrl, signature] as const,

  catalogMcpServers: (runtimeUrl: string | null) =>
    ['catalog-mcp-servers', runtimeUrl] as const,
  catalogSkills: (runtimeUrl: string | null) =>
    ['catalog-skills', runtimeUrl] as const,
  catalogAifSkills: (runtimeUrl: string | null) =>
    ['catalog-aif-skills', runtimeUrl] as const,
  catalogAifPlugins: (runtimeUrl: string | null) =>
    ['catalog-aif-plugins', runtimeUrl] as const,
  catalogCommunitySkills: (
    runtimeUrl: string | null,
    query: string,
    page: number,
    limit: number,
  ) => ['catalog-community-skills', runtimeUrl, query, page, limit] as const,
  catalogCommunitySkillsAll: () => ['catalog-community-skills'] as const,

  installedSkills: (runtimeUrl: string | null, workspaceId: string | null) =>
    ['installed-skills', runtimeUrl, workspaceId] as const,
  installedSkillsAll: () => ['installed-skills'] as const,

  mcpConfigAll: () => ['mcp-config'] as const,
  mcpConfig: (runtimeUrl: string | null, workspacePath: string | null) =>
    ['mcp-config', runtimeUrl, workspacePath] as const,
  mcpConfigGlobalAll: () => ['mcp-config-global'] as const,
  mcpConfigGlobal: (runtimeUrl: string | null) =>
    ['mcp-config-global', runtimeUrl] as const,

  customization: (runtimeUrl: string | null) =>
    ['customization', runtimeUrl] as const,

  globalMemoryIndex: (runtimeUrl: string | null) =>
    ['global-memory-index', runtimeUrl] as const,
  globalMemoryFile: (runtimeUrl: string | null, path: string | null) =>
    ['global-memory-file', runtimeUrl, path] as const,
  workspaceMemoryIndex: (runtimeUrl: string | null, workspaceId: string | null) =>
    ['workspace-memory-index', runtimeUrl, workspaceId] as const,
  workspaceMemoryFile: (
    runtimeUrl: string | null,
    workspaceId: string | null,
    path: string | null,
  ) => ['workspace-memory-file', runtimeUrl, workspaceId, path] as const,
};

export const queryKeys = runtimeQueryKeys;
