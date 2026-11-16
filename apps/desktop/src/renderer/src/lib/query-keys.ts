/**
 * Centralized query key factories — ensures consistent cache keys across hooks.
 * Mirrors the web client's config/query-keys.ts pattern.
 *
 * Use the narrowest factory available:
 *   - workspaceChats(url, key, generation, limit) for a specific endpoint page
 *   - workspaceChatsForWorkspace(key)              for one workspace
 *   - crossProjectChatsAll()                       for every cross-project list
 *   - workspaceChatsAll()                          for all chat list queries
 */

/** Where a workspace id sits in a chat list key, for lists spanning projects. */
const CROSS_PROJECT_CHATS = 'cross-project';

export const queryKeys = {
  workspaces: () => ['workspaces'] as const,
  terminalSessions: (workspaceId: string) => ['terminal-sessions', workspaceId] as const,
  remoteWorkspaces: () => ['remoteWorkspaces'] as const,
  remoteHosts: () => ['remoteHosts'] as const,
  spaces: () => ['spaces'] as const,
  accountSpaces: (accountId: string | null | undefined) => ['spaces', accountId ?? null] as const,
  remoteHostConnectionLog: (hostId: string, path: string) =>
    ['remoteHostConnectionLog', hostId, path] as const,
  profile: () => ['profile'] as const,

  /** Full key for a specific paginated chat list query. */
  workspaceChats: (
    runtimeUrl: string | null,
    cacheKey: string,
    endpointGeneration: number,
    limit: number,
  ) => ['workspaceChats', cacheKey, runtimeUrl, endpointGeneration, limit] as const,
  /** Prefix key for every endpoint and page belonging to one workspace. */
  workspaceChatsForWorkspace: (cacheKey: string) =>
    ['workspaceChats', cacheKey] as const,
  /**
   * One runtime's chats across the listed projects, for the flat Projects
   * list. It sits under workspaceChatsAll(), so every chat list refresh
   * reaches it too.
   */
  crossProjectChats: (
    runtimeUrl: string,
    workspaceIds: readonly string[],
    endpointGenerations: string,
    limit: number,
    sort: string,
  ) => [
    'workspaceChats',
    CROSS_PROJECT_CHATS,
    runtimeUrl,
    workspaceIds.join(','),
    endpointGenerations,
    limit,
    sort,
  ] as const,
  /** Prefix key for every runtime's cross-project chat list. */
  crossProjectChatsAll: () => ['workspaceChats', CROSS_PROJECT_CHATS] as const,
  /** Prefix key — invalidates ALL workspaceChats queries across all workspaces. */
  workspaceChatsAll: () => ['workspaceChats'] as const,
  /** Prefix key for everything the Settings recycle bin lists. */
  recycleBin: () => ['recycleBin'] as const,
  /** The desktop's deleted projects. */
  recycleBinProjects: () => ['recycleBin', 'projects'] as const,
  /** A page of the runtime's archived chats across the given projects. */
  recycleBinChats: (runtimeUrl: string | null, workspaceIds: readonly string[], limit: number) =>
    ['recycleBin', 'chats', runtimeUrl, workspaceIds.join(','), limit] as const,
  chatVariants: (
    runtimeUrl: string | null,
    workspaceId: string,
    chatId: string,
    messageId: string,
  ) => ['chatVariants', runtimeUrl, workspaceId, chatId, messageId] as const,
  /** The suggested next prompt after one reply (`replyId`) of a chat. */
  promptSuggestion: (
    runtimeUrl: string | null,
    workspaceId: string,
    chatId: string,
    replyId: string,
  ) => ['promptSuggestion', runtimeUrl, workspaceId, chatId, replyId] as const,
  scratchpadProviders: (runtimeUrl: string | null, workspaceId: string | null) =>
    ['scratchpad-providers', runtimeUrl, workspaceId] as const,
  scratchpadConversations: (
    runtimeUrl: string | null,
    workspaceId: string | null,
    query: string,
  ) => ['scratchpad-conversations', runtimeUrl, workspaceId, query] as const,

  gitStatus: (workspaceId: string | null) =>
    ['git-status', workspaceId] as const,
  gitBranches: (workspaceId: string | null) =>
    ['git-branches', workspaceId] as const,
  gitBranchInfo: (workspaceId: string | null) =>
    ['git-branch-info', workspaceId] as const,
  gitDiff: (
    workspaceId: string | null,
    filePath: string,
    status: string,
    comparisonRef = 'HEAD',
  ) => ['git-diff', workspaceId, filePath, status, comparisonRef] as const,
  gitAllChangesPatch: (workspaceId: string | null) =>
    ['git-all-changes-patch', workspaceId] as const,
  gitWorktrees: (workspaceId: string | null) =>
    ['git-worktrees', workspaceId] as const,
  gitlabStatus: (workspaceId: string | null) =>
    ['gitlab-status', workspaceId] as const,

  workspaceFileIndex: (workspaceId: string | null, includeHidden: boolean) =>
    ['workspace-file-index', workspaceId, includeHidden] as const,
  workspaceFilePreview: (workspaceId: string | null, path: string | null) =>
    ['workspace-file-preview', workspaceId, path] as const,
  globalMemoryIndex: (runtimeUrl: string | null) =>
    ['global-memory-index', runtimeUrl] as const,
  globalMemoryFile: (runtimeUrl: string | null, path: string | null) =>
    ['global-memory-file', runtimeUrl, path] as const,
  workspaceMemoryIndex: (runtimeUrl: string | null, workspaceId: string | null) =>
    ['workspace-memory-index', runtimeUrl, workspaceId] as const,
  workspaceMemoryFile: (runtimeUrl: string | null, workspaceId: string | null, path: string | null) =>
    ['workspace-memory-file', runtimeUrl, workspaceId, path] as const,
  fsChildren: (scopeKey: string, path: string, includeHidden: boolean) =>
    ['fs-children', scopeKey, path, includeHidden] as const,

  // Catalog (store)
  storeLlms: (runtimeUrl: string | null, userKey: string | null, incognito: boolean) =>
    ['store-llms', runtimeUrl, userKey, incognito ? 'incognito' : 'standard'] as const,
  executionHarnesses: (runtimeUrl: string | null) => ['execution-harnesses', runtimeUrl] as const,
  executionHarnessOptions: (
    runtimeUrl: string | null,
    harnessId: string,
    workspaceId: string | null,
    chatId: string | null,
    picks: Record<string, string | boolean>,
  ) => ['execution-harness-options', runtimeUrl, harnessId, workspaceId, chatId, picks] as const,
  /** The Store's skills.sh list (browse or search); ``catalogSkillsSh(url)`` matches them all. */
  catalogSkillsSh: (runtimeUrl: string | null, query?: string, limit?: number) =>
    query === undefined ? ['catalog-skills-sh', runtimeUrl] as const : ['catalog-skills-sh', runtimeUrl, query, limit] as const,
  /** The Store's Official MCP Registry list (browse or search); ``catalogMcpRegistry(url)`` matches them all. */
  catalogMcpRegistry: (runtimeUrl: string | null, query?: string, limit?: number) =>
    query === undefined ? ['catalog-mcp-registry', runtimeUrl] as const : ['catalog-mcp-registry', runtimeUrl, query, limit] as const,
  workspaceTemplates: (runtimeUrl: string | null) =>
    ['workspace-templates', runtimeUrl] as const,

  // MCP workspace config
  mcpConfigAll: () => ['mcp-config'] as const,
  mcpConfig: (runtimeUrl: string | null, workspacePath: string | null) =>
    ['mcp-config', runtimeUrl, workspacePath] as const,
  mcpConfigGlobalAll: () => ['mcp-config-global'] as const,
  mcpConfigGlobal: (runtimeUrl: string | null) =>
    ['mcp-config-global', runtimeUrl] as const,

  customization: (runtimeUrl: string | null) =>
    ['customization', runtimeUrl] as const,

  // Installed skills (powers the `/` slash picker)
  installedSkillsAll: () => ['installed-skills'] as const,
  installedSkills: (runtimeUrl: string | null, workspaceId: string | null) =>
    ['installed-skills', runtimeUrl, workspaceId] as const,
  // Which Marketplace revision owns each installed skill (skills.lock.json)
  installedSkillRevisionsAll: () => ['installed-skill-revisions'] as const,
  installedSkillRevisions: (runtimeUrl: string | null, workspaceRoot: string | null) =>
    ['installed-skill-revisions', runtimeUrl, workspaceRoot] as const,

  // AI app detection
  aiApps: () => ['ai-apps'] as const,

  // Developer page
  debugInfo: () => ['debug-info'] as const,
  runtimeHealth: () => ['runtime-health'] as const,
  sshTunnels: () => ['ssh-tunnels'] as const,
};
