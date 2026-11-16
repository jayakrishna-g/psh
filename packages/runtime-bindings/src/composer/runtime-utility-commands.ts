import type {
  SkillInfo,
  Todo,
  WorkspaceMemoryFileResponse,
  WorkspaceMemoryIndexResponse,
} from '../core/types.js';
import {
  acceptChatPlan,
  fetchChatTodos,
  getChatPlan,
  getWorkspaceMemoryFile,
  listChatPlans,
  listWorkspaceMemory,
  requestPlanFeedback,
  type PlanDetailResponse,
  type PlanSummaryResponse,
} from '../runtime-api/api.js';
import {
  fetchCatalogAifPlugins,
  fetchCatalogMcpServers,
  fetchMarketplaceSkills,
  fetchGlobalMcpConfig,
  fetchInstalledSkills,
  fetchWorkspaceMcpConfig,
  type CatalogAifPlugin,
  type CatalogAifSkill,
  type CatalogCommunitySkill,
  type CatalogMcpServer,
  type McpConfigResponse,
  type StoreSkill,
} from '../runtime-api/runtime-queries.js';
import { matchesSearchQuery, withoutUploadedSkills } from '../catalog/catalog.js';
import {
  installRuntimeMcpServer,
  installRuntimeSkill,
  refreshRuntimeStore,
  type RuntimeInstallDestination,
} from '../runtime-api/runtime-mutations.js';

export type RuntimeCatalogKind = 'skills' | 'mcp' | 'plugins';

export type RuntimeCatalogSkillSource = 'aif' | 'community' | 'yaml';

export type RuntimeMcpConfigScope = 'workspace' | 'global';

export type RuntimeCatalogSkillItem = {
  source: RuntimeCatalogSkillSource;
  item_id: string;
  display_name: string;
  description?: string | null;
  installable: boolean;
};

export type RuntimeUtilityCommand =
  | { kind: 'workspaceStatus' }
  | { kind: 'todos' }
  | { kind: 'plans' }
  | { kind: 'planDetail'; slug: string }
  | { kind: 'planAccept'; slug: string | null }
  | { kind: 'planFeedback'; slug: string; feedback: string }
  | { kind: 'skills' }
  | { kind: 'mcpConfig'; scope: RuntimeMcpConfigScope }
  | { kind: 'memoryIndex' }
  | { kind: 'memoryFile'; path: string }
  | { kind: 'catalog'; catalogKind: RuntimeCatalogKind; query: string | null }
  | { kind: 'catalogRefresh' }
  | {
      kind: 'installSkill';
      source: RuntimeCatalogSkillSource;
      itemId: string;
      destination: RuntimeInstallDestination;
    }
  | {
      kind: 'installMcp';
      serverId: string;
      destination: RuntimeInstallDestination;
    };

export type RuntimeUtilityContinuation = {
  prompt: string;
  harnessMode: string | null;
};

export type RuntimeUtilityCommandResult = {
  message: string;
  continuation?: RuntimeUtilityContinuation;
};

export type RuntimeUtilityCommandSuggestion = {
  label: string;
  value: string;
  description?: string;
  keepOpen?: boolean;
};

export type RunRuntimeUtilityCommandInput = {
  runtimeUrl: string;
  workspaceId: string;
  chatId: string;
  command: RuntimeUtilityCommand;
  workspaceLabel?: string | null;
  workspaceRoot?: string | null;
};

export const runtimeUtilityHelpLines = [
  '/workspace                Show active workspace, runtime, and chat ids',
  '/todos                    Show current chat todos',
  '/plans                    List saved plans',
  '/plan <slug>              Show a plan',
  '/plan accept [slug]       Accept a plan',
  '/plan feedback <slug> <text>  Request plan changes',
  '/skills                   Show installed runtime skills',
  '/mcp [workspace|global]   Show configured MCP servers',
  '/memory                   List workspace memory files',
  '/memory <path>            Show a memory file',
  '/catalog [skills|mcp|plugins] [query]  Browse runtime catalog',
  '/catalog refresh          Refresh runtime catalog cache',
  '/install skill <source> <item_id> [workspace|global]  Install a skill',
  '/install mcp <server_id> [workspace|global]  Install an MCP server',
] as const;

export const runtimeUtilityCommandSuggestions: RuntimeUtilityCommandSuggestion[] = [
  { label: '/workspace', value: '/workspace', description: 'Show active workspace and chat session' },
  { label: '/todos', value: '/todos', description: 'Show current chat todos' },
  { label: '/plans', value: '/plans', description: 'List saved plans' },
  { label: '/plan', value: '/plan ', description: 'Show, accept, or revise a plan', keepOpen: true },
  { label: '/skills', value: '/skills', description: 'Show installed runtime skills' },
  { label: '/mcp', value: '/mcp ', description: 'Show workspace or global MCP config', keepOpen: true },
  { label: '/memory', value: '/memory ', description: 'List or show workspace memory', keepOpen: true },
  { label: '/catalog', value: '/catalog ', description: 'Browse or refresh the runtime catalog', keepOpen: true },
  { label: '/install', value: '/install ', description: 'Install catalog skills or MCP servers', keepOpen: true },
];

const runtimeUtilityArgumentSuggestions: Record<string, RuntimeUtilityCommandSuggestion[]> = {
  mcp: [
    { label: 'workspace', value: '/mcp workspace', description: 'Show workspace MCP config' },
    { label: 'global', value: '/mcp global', description: 'Show global MCP config' },
  ],
  plan: [
    { label: 'accept', value: '/plan accept ', description: 'Accept the active or named plan', keepOpen: true },
    { label: 'feedback', value: '/plan feedback ', description: 'Request changes for a plan', keepOpen: true },
  ],
  catalog: [
    { label: 'skills', value: '/catalog skills ', description: 'Browse skill catalog entries', keepOpen: true },
    { label: 'mcp', value: '/catalog mcp ', description: 'Browse MCP server catalog entries', keepOpen: true },
    { label: 'plugins', value: '/catalog plugins ', description: 'Browse plugin catalog entries', keepOpen: true },
    { label: 'refresh', value: '/catalog refresh', description: 'Refresh runtime catalog cache' },
  ],
  install: [
    { label: 'skill', value: '/install skill ', description: 'Install a catalog skill', keepOpen: true },
    { label: 'mcp', value: '/install mcp ', description: 'Install an MCP server', keepOpen: true },
  ],
};

function normalizeArg(value: string | undefined): string {
  return (value ?? '').trim();
}

function filterRuntimeUtilitySuggestions(
  suggestions: RuntimeUtilityCommandSuggestion[],
  query: string,
): RuntimeUtilityCommandSuggestion[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return suggestions;
  }
  return suggestions.filter(
    (suggestion) =>
      suggestion.label.toLowerCase().includes(normalized) ||
      suggestion.value.toLowerCase().includes(normalized),
  );
}

export function buildRuntimeUtilityCommandSuggestions(input: string): RuntimeUtilityCommandSuggestion[] {
  if (!input.startsWith('/')) return [];
  const lowerInput = input.toLowerCase();
  const match = input.match(/^\/(\S+)(\s.*)?$/);
  const commandToken = match?.[1];
  if (commandToken) {
    const command = commandToken.toLowerCase();
    const argumentSuggestions = runtimeUtilityArgumentSuggestions[command];
    if (argumentSuggestions && (lowerInput === `/${command}` || lowerInput.startsWith(`/${command} `))) {
      return filterRuntimeUtilitySuggestions(argumentSuggestions, input.slice(command.length + 1));
    }
  }
  return filterRuntimeUtilitySuggestions(runtimeUtilityCommandSuggestions, input.slice(1));
}

function parseDestination(value: string | undefined): RuntimeInstallDestination | null {
  const normalized = normalizeArg(value).toLowerCase();
  if (!normalized) return 'workspace';
  if (normalized === 'workspace' || normalized === 'global') return normalized;
  return null;
}

function isRuntimeCatalogKind(value: string): value is RuntimeCatalogKind {
  return value === 'skills' || value === 'mcp' || value === 'plugins';
}

function isRuntimeCatalogSkillSource(value: string): value is RuntimeCatalogSkillSource {
  return value === 'aif' || value === 'community' || value === 'yaml';
}

function isRuntimeMcpConfigScope(value: string): value is RuntimeMcpConfigScope {
  return value === 'workspace' || value === 'global';
}

export function parseRuntimeUtilityCommand(input: string): RuntimeUtilityCommand | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith('/')) return null;

  const parts = trimmed.slice(1).split(/\s+/).filter(Boolean);
  const [command = '', ...args] = parts;

  switch (command.toLowerCase()) {
    case 'workspace':
      return args.length === 0 ? { kind: 'workspaceStatus' } : null;
    case 'todos':
      return args.length === 0 ? { kind: 'todos' } : null;
    case 'plans':
      return args.length === 0 ? { kind: 'plans' } : null;
    case 'skills':
      return args.length === 0 ? { kind: 'skills' } : null;
    case 'mcp': {
      const scope = normalizeArg(args[0]).toLowerCase();
      if (!scope) return { kind: 'mcpConfig', scope: 'workspace' };
      return args.length === 1 && isRuntimeMcpConfigScope(scope)
        ? { kind: 'mcpConfig', scope }
        : null;
    }
    case 'plan': {
      const action = normalizeArg(args[0]);
      if (!action) return null;
      if (action === 'accept') {
        return args.length <= 2
          ? { kind: 'planAccept', slug: normalizeArg(args[1]) || null }
          : null;
      }
      if (action === 'feedback') {
        const slug = normalizeArg(args[1]);
        const feedback = args.slice(2).join(' ').trim();
        return slug && feedback ? { kind: 'planFeedback', slug, feedback } : null;
      }
      return args.length === 1 ? { kind: 'planDetail', slug: action } : null;
    }
    case 'memory': {
      const path = args.join(' ').trim();
      return path ? { kind: 'memoryFile', path } : { kind: 'memoryIndex' };
    }
    case 'catalog': {
      const action = normalizeArg(args[0]).toLowerCase();
      if (action === 'refresh') return args.length === 1 ? { kind: 'catalogRefresh' } : null;
      const catalogKind = isRuntimeCatalogKind(action) ? action : 'skills';
      const query = (isRuntimeCatalogKind(action) ? args.slice(1) : args).join(' ').trim();
      return { kind: 'catalog', catalogKind, query: query || null };
    }
    case 'install': {
      const targetKind = normalizeArg(args[0]).toLowerCase();
      if (targetKind === 'skill') {
        const source = normalizeArg(args[1]).toLowerCase();
        const itemId = normalizeArg(args[2]);
        const destination = parseDestination(args[3]);
        return isRuntimeCatalogSkillSource(source) && itemId && destination && args.length <= 4
          ? { kind: 'installSkill', source, itemId, destination }
          : null;
      }
      if (targetKind === 'mcp') {
        const serverId = normalizeArg(args[1]);
        const destination = parseDestination(args[2]);
        return serverId && destination && args.length <= 3
          ? { kind: 'installMcp', serverId, destination }
          : null;
      }
      return null;
    }
    default:
      return null;
  }
}

function todoStatusLabel(status: Todo['status']): string {
  switch (status) {
    case 'in_progress':
      return 'in progress';
    case 'completed':
      return 'done';
    case 'blocked':
      return 'blocked';
    case 'pending':
    default:
      return 'pending';
  }
}

export function formatRuntimeTodos(todos: Todo[]): string {
  if (todos.length === 0) return 'No todos for this chat.';
  return todos
    .map((todo) => `[${todoStatusLabel(todo.status)}] ${todo.content}`)
    .join('\n');
}

export function formatRuntimePlanList(plans: PlanSummaryResponse[]): string {
  if (plans.length === 0) return 'No saved plans for this chat.';
  return plans
    .map((plan) => `${plan.is_active ? '[active]' : '[saved]'} ${plan.slug} - ${plan.name}`)
    .join('\n');
}

export function resolveRuntimePlanSlug(
  plans: PlanSummaryResponse[],
  requestedSlug: string | null,
): string | null {
  if (requestedSlug) return requestedSlug;
  return plans.find((plan) => plan.is_active)?.slug ?? plans[0]?.slug ?? null;
}

export function formatRuntimePlanDetail(plan: PlanDetailResponse): string {
  const title = `${plan.is_active ? '[active] ' : ''}${plan.name || plan.slug}`;
  const body = plan.content.trim() || '(empty plan)';
  return `${title}\n\n${body}`;
}

export function formatInstalledSkills(skills: SkillInfo[]): string {
  if (skills.length === 0) return 'No installed skills.';
  return skills
    .map((skill) => {
      const description = skill.description?.trim();
      const details = description ? ` - ${description}` : '';
      return `[${skill.scope}] ${skill.name}${details}`;
    })
    .join('\n');
}

function configServerLabel(name: string, entry: unknown): string {
  if (!entry || typeof entry !== 'object') return name;
  const record = entry as Record<string, unknown>;
  const command = cleanText(record.command);
  const url = cleanText(record.url) ?? cleanText(record.endpoint_url);
  const transport = cleanText(record.transport);
  const details = [transport, command, url].filter(Boolean).join(' ');
  return details ? `${name} - ${details}` : name;
}

export function formatRuntimeMcpConfig(config: McpConfigResponse, scope: RuntimeMcpConfigScope): string {
  const configured = Object.entries(config.mcp_servers ?? {})
    .map(([name, entry]) => configServerLabel(name, entry));
  const enabled = (config.enabled_mcp_servers ?? [])
    .map((server) => server.display_name || server.name || server.server_id)
    .filter(Boolean);
  const runtimeManaged = (config.runtime_mcp_servers ?? [])
    .map((server) => server.display_name || server.name || server.server_id)
    .filter(Boolean);

  const lines: string[] = [];
  if (configured.length > 0) {
    lines.push(`${scope} MCP config:`);
    lines.push(...configured.map((line) => `  ${line}`));
  }
  if (enabled.length > 0) {
    lines.push('Enabled runtime MCP servers:');
    lines.push(...enabled.map((line) => `  ${line}`));
  }
  if (runtimeManaged.length > 0) {
    lines.push('Runtime-managed MCP servers:');
    lines.push(...runtimeManaged.map((line) => `  ${line}`));
  }
  return lines.join('\n') || `No ${scope} MCP servers configured.`;
}

export function formatRuntimeMemoryIndex(index: WorkspaceMemoryIndexResponse): string {
  if (index.files.length === 0) return 'No workspace memory files.';
  return index.files
    .map((file) => {
      const details = [
        file.type ?? null,
        file.description ?? null,
      ].filter(Boolean).join(' - ');
      return details ? `${file.path} - ${details}` : file.path;
    })
    .join('\n');
}

export function formatRuntimeMemoryFile(file: WorkspaceMemoryFileResponse): string {
  const name = file.metadata.name || file.path;
  const description = file.metadata.description ? `\n${file.metadata.description}` : '';
  const markdown = file.markdown.trim() || '(empty memory file)';
  return `${name}${description}\n\n${markdown}`;
}

export function formatRuntimeWorkspaceStatus({
  runtimeUrl,
  workspaceId,
  chatId,
  workspaceRoot,
  workspaceLabel,
}: {
  runtimeUrl: string;
  workspaceId: string;
  chatId: string;
  workspaceRoot?: string | null;
  workspaceLabel?: string | null;
}): string {
  const lines = [
    'Active runtime session:',
    `  Workspace: ${workspaceLabel?.trim() || workspaceRoot?.trim() || workspaceId}`,
    `  Workspace ID: ${workspaceId}`,
    `  Chat ID: ${chatId}`,
    `  Runtime: ${runtimeUrl}`,
  ];
  if (workspaceRoot?.trim() && workspaceRoot.trim() !== workspaceLabel?.trim()) {
    lines.splice(2, 0, `  Workspace path: ${workspaceRoot.trim()}`);
  }
  return lines.join('\n');
}

function cleanText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function matchesCatalogQuery(
  query: string,
  fields: Array<string | null | undefined>,
): boolean {
  return matchesSearchQuery(query, fields);
}

function skillFolderName(itemId: string, displayName: string): string {
  const fromId = itemId.split('/').pop()?.split('@').pop() ?? displayName;
  const slug = (fromId || displayName)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || itemId.replace(/[^a-z0-9]+/g, '-');
}

export function runtimeCatalogSkillItems({
  aifSkills = [],
  storeSkills = [],
  communitySkills = [],
  query = '',
}: {
  aifSkills?: CatalogAifSkill[];
  storeSkills?: StoreSkill[];
  communitySkills?: CatalogCommunitySkill[];
  query?: string;
}): RuntimeCatalogSkillItem[] {
  const items: RuntimeCatalogSkillItem[] = [
    ...aifSkills.map((skill) => ({
      source: 'aif' as const,
      item_id: skill.id,
      display_name: skill.display_name ?? skill.name ?? skill.id,
      description: skill.description ?? null,
      installable: true,
    })),
    // Uploaded skills install only by skill_id, from the desktop Store.
    ...withoutUploadedSkills(storeSkills).map((skill) => {
      const source = skill.install_source ?? 'yaml';
      const itemId = cleanText(skill.item_id) ?? cleanText(skill.vercel_repo) ?? skill.skill_id;
      const installable = source === 'aif'
        ? Boolean(itemId)
        : source === 'community'
          ? itemId.includes('@') || itemId.split('/').filter(Boolean).length >= 3
          : itemId.includes('@') && itemId.split('@', 1)[0].includes('/');
      return {
        source,
        item_id: itemId,
        display_name: skill.display_name,
        description: skill.description ?? null,
        installable,
      };
    }),
    ...communitySkills.map((skill) => ({
      source: 'community' as const,
      item_id: skill.id,
      display_name: skill.name,
      description: skill.description ?? null,
      installable: skill.id.split('/').filter(Boolean).length >= 3,
    })),
  ];
  return items
    .filter((item) => matchesCatalogQuery(query, [
      item.source,
      item.item_id,
      item.display_name,
      item.description,
    ]))
    .sort((a, b) => a.display_name.localeCompare(b.display_name));
}

export async function loadRuntimeSkillCatalog(
  runtimeUrl: string,
  query = '',
): Promise<RuntimeCatalogSkillItem[]> {
  const [officialSkills, communitySkills] = await Promise.all([
    fetchMarketplaceSkills(runtimeUrl, 'in_house', query, 0, 200),
    fetchMarketplaceSkills(runtimeUrl, 'community', query, 0, 20),
  ]);
  return runtimeCatalogSkillItems({
    storeSkills: [...officialSkills.items, ...communitySkills.items],
    query,
  });
}

export async function loadRuntimeMcpCatalog(
  runtimeUrl: string,
  query = '',
): Promise<CatalogMcpServer[]> {
  const servers = await fetchCatalogMcpServers(runtimeUrl);
  return servers.filter((server) => matchesCatalogQuery(query, [
    server.server_id,
    server.id ?? null,
    server.name ?? null,
    server.display_name ?? null,
    server.description ?? null,
    server.category ?? null,
  ]));
}

export async function loadRuntimePluginCatalog(
  runtimeUrl: string,
  query = '',
): Promise<CatalogAifPlugin[]> {
  const plugins = await fetchCatalogAifPlugins(runtimeUrl);
  return plugins.items.filter((plugin) => matchesCatalogQuery(query, [
    plugin.id,
    plugin.display_name ?? null,
    plugin.name ?? null,
    plugin.description ?? null,
    plugin.path ?? null,
  ]));
}

export function formatRuntimeSkillCatalog(items: RuntimeCatalogSkillItem[], limit = 20): string {
  const visible = items.slice(0, limit);
  if (visible.length === 0) return 'No skills matched the catalog query.';
  const lines = visible.map((item) => {
    const install = item.installable
      ? `install: /install skill ${item.source} ${item.item_id}`
      : 'install unavailable';
    return `${item.source}:${item.item_id} - ${item.display_name} (${install})`;
  });
  if (items.length > visible.length) lines.push(`...and ${String(items.length - visible.length)} more.`);
  return lines.join('\n');
}

export function formatRuntimeMcpCatalog(items: CatalogMcpServer[], limit = 20): string {
  const visible = items.slice(0, limit);
  if (visible.length === 0) return 'No MCP servers matched the catalog query.';
  const lines = visible.map((item) => {
    const id = item.server_id || item.id || item.name || item.display_name || 'mcp-server';
    const label = item.display_name || item.name || id;
    const install = item.runtime_managed || item.readonly || item.enabled_by_default
      ? 'runtime-managed'
      : `install: /install mcp ${id}`;
    return `${id} - ${label} (${install})`;
  });
  if (items.length > visible.length) lines.push(`...and ${String(items.length - visible.length)} more.`);
  return lines.join('\n');
}

export function formatRuntimePluginCatalog(items: CatalogAifPlugin[], limit = 20): string {
  const visible = items.slice(0, limit);
  if (visible.length === 0) return 'No plugins matched the catalog query.';
  const lines = visible.map((item) => {
    const label = item.display_name || item.name || item.id;
    return `${item.id} - ${label}`;
  });
  if (items.length > visible.length) lines.push(`...and ${String(items.length - visible.length)} more.`);
  return lines.join('\n');
}

export async function refreshRuntimeCatalog(runtimeUrl: string): Promise<void> {
  await refreshRuntimeStore(runtimeUrl);
}

export async function installRuntimeCatalogSkill({
  runtimeUrl,
  source,
  itemId,
  destination,
  workspaceId,
  workspaceRoot,
}: {
  runtimeUrl: string;
  source: RuntimeCatalogSkillSource;
  itemId: string;
  destination: RuntimeInstallDestination;
  workspaceId?: string | null;
  workspaceRoot?: string | null;
}): Promise<void> {
  const displayName = skillFolderName(itemId, itemId);
  await installRuntimeSkill(runtimeUrl, {
    source,
    item_id: itemId,
    display_name: displayName,
    target: destination,
    ...(destination === 'workspace'
      ? { workspace_id: workspaceId, workspace_root: workspaceRoot }
      : {}),
  });
}

function findRuntimeMcpServer(
  servers: CatalogMcpServer[],
  serverId: string,
): CatalogMcpServer | null {
  return servers.find((server) => {
    const ids = [
      server.server_id,
      server.id ?? null,
      server.name ?? null,
      server.display_name ?? null,
    ].filter(Boolean);
    return ids.includes(serverId);
  }) ?? null;
}

export async function installRuntimeCatalogMcpServer({
  runtimeUrl,
  serverId,
  destination,
  workspaceRoot,
}: {
  runtimeUrl: string;
  serverId: string;
  destination: RuntimeInstallDestination;
  workspaceRoot?: string | null;
}): Promise<void> {
  const server = findRuntimeMcpServer(await fetchCatalogMcpServers(runtimeUrl), serverId);
  if (!server) throw new Error(`Unknown MCP server '${serverId}'.`);
  if (server.runtime_managed || server.readonly || server.enabled_by_default) {
    throw new Error('This MCP server is enabled by the runtime.');
  }
  const alias = server.server_id || server.id || server.name || serverId;
  await installRuntimeMcpServer(runtimeUrl, {
    destination,
    workspace_root: destination === 'workspace' ? workspaceRoot : null,
    alias,
    entry: {
      command: server.command ?? undefined,
      args: server.args ?? [],
      env: server.env ?? {},
      url: server.url ?? server.endpoint_url ?? undefined,
    },
  });
}

const defaultRuntimeUtilityCommandDeps = {
  acceptChatPlan,
  fetchChatTodos,
  fetchGlobalMcpConfig,
  fetchInstalledSkills,
  fetchWorkspaceMcpConfig,
  getChatPlan,
  getWorkspaceMemoryFile,
  installRuntimeCatalogMcpServer,
  installRuntimeCatalogSkill,
  listChatPlans,
  listWorkspaceMemory,
  loadRuntimeMcpCatalog,
  loadRuntimePluginCatalog,
  loadRuntimeSkillCatalog,
  refreshRuntimeCatalog,
  requestPlanFeedback,
};

export type RuntimeUtilityCommandDeps = typeof defaultRuntimeUtilityCommandDeps;

export async function runRuntimeUtilityCommand(
  input: RunRuntimeUtilityCommandInput,
  depsOverrides: Partial<RuntimeUtilityCommandDeps> = {},
): Promise<RuntimeUtilityCommandResult> {
  const deps = { ...defaultRuntimeUtilityCommandDeps, ...depsOverrides };
  const { runtimeUrl, workspaceId, chatId, command, workspaceRoot, workspaceLabel } = input;

  if (command.kind === 'workspaceStatus') {
    return {
      message: formatRuntimeWorkspaceStatus({
        runtimeUrl,
        workspaceId,
        chatId,
        workspaceRoot,
        workspaceLabel,
      }),
    };
  }

  if (command.kind === 'todos') {
    return {
      message: formatRuntimeTodos(await deps.fetchChatTodos(runtimeUrl, workspaceId, chatId)),
    };
  }

  if (command.kind === 'plans') {
    return {
      message: formatRuntimePlanList(await deps.listChatPlans(runtimeUrl, workspaceId, chatId)),
    };
  }

  if (command.kind === 'skills') {
    return {
      message: formatInstalledSkills(await deps.fetchInstalledSkills(runtimeUrl, workspaceId)),
    };
  }

  if (command.kind === 'mcpConfig') {
    if (command.scope === 'global') {
      return {
        message: formatRuntimeMcpConfig(await deps.fetchGlobalMcpConfig(runtimeUrl), command.scope),
      };
    }
    if (!workspaceRoot) {
      return { message: 'No workspace path is available for MCP config.' };
    }
    return {
      message: formatRuntimeMcpConfig(
        await deps.fetchWorkspaceMcpConfig(runtimeUrl, workspaceRoot),
        command.scope,
      ),
    };
  }

  if (command.kind === 'planDetail') {
    return {
      message: formatRuntimePlanDetail(
        await deps.getChatPlan(runtimeUrl, workspaceId, chatId, command.slug),
      ),
    };
  }

  if (command.kind === 'planAccept') {
    const plans = await deps.listChatPlans(runtimeUrl, workspaceId, chatId);
    const slug = resolveRuntimePlanSlug(plans, command.slug);
    if (!slug) {
      return { message: 'No plan is available to accept.' };
    }
    const result = await deps.acceptChatPlan(runtimeUrl, workspaceId, chatId, slug);
    return {
      message: `Accepted plan ${slug}.`,
      continuation: {
        prompt: result.next_prompt,
        harnessMode: result.harness_mode || 'edit',
      },
    };
  }

  if (command.kind === 'planFeedback') {
    const result = await deps.requestPlanFeedback(
      runtimeUrl,
      workspaceId,
      chatId,
      command.slug,
      command.feedback,
    );
    return {
      message: `Sent feedback for plan ${command.slug}.`,
      continuation: {
        prompt: result.next_prompt,
        harnessMode: result.harness_mode ?? null,
      },
    };
  }

  if (command.kind === 'memoryIndex') {
    return {
      message: formatRuntimeMemoryIndex(await deps.listWorkspaceMemory(runtimeUrl, workspaceId)),
    };
  }

  if (command.kind === 'memoryFile') {
    return {
      message: formatRuntimeMemoryFile(
        await deps.getWorkspaceMemoryFile(runtimeUrl, workspaceId, command.path),
      ),
    };
  }

  if (command.kind === 'catalogRefresh') {
    await deps.refreshRuntimeCatalog(runtimeUrl);
    return { message: 'Catalog refreshed.' };
  }

  if (command.kind === 'catalog') {
    const query = command.query ?? '';
    if (command.catalogKind === 'skills') {
      return {
        message: formatRuntimeSkillCatalog(await deps.loadRuntimeSkillCatalog(runtimeUrl, query)),
      };
    }
    if (command.catalogKind === 'mcp') {
      return {
        message: formatRuntimeMcpCatalog(await deps.loadRuntimeMcpCatalog(runtimeUrl, query)),
      };
    }
    return {
      message: formatRuntimePluginCatalog(await deps.loadRuntimePluginCatalog(runtimeUrl, query)),
    };
  }

  if (command.kind === 'installSkill') {
    await deps.installRuntimeCatalogSkill({
      runtimeUrl,
      source: command.source,
      itemId: command.itemId,
      destination: command.destination,
      workspaceId,
      workspaceRoot,
    });
    return { message: `Installed skill ${command.itemId} to ${command.destination}.` };
  }

  await deps.installRuntimeCatalogMcpServer({
    runtimeUrl,
    serverId: command.serverId,
    destination: command.destination,
    workspaceRoot,
  });
  return { message: `Installed MCP server ${command.serverId} to ${command.destination}.` };
}
