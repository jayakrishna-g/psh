import type { SkillInfo } from 'cairnly-runtime-bindings/types';

/** ``upload``: skills users uploaded to the Marketplace, installed only by skill_id from its copy. */
export type SkillSource = 'aif' | 'community' | 'yaml' | 'upload';
export type StoreType = 'in_house' | 'community';
export type CatalogKind = 'skill' | 'mcp-server';
export type CatalogKindFilter = 'skills' | 'mcp';

export type StoreMetadata = {
  store_type?: StoreType;
  setup_instructions?: string;
  recommended?: boolean;
  downloads?: number;
  rating_average?: number;
  rating_count?: number;
};

export type StoreSkill = StoreMetadata & {
  catalog_id?: string;
  /** Verified Community: key into the page's ``avatars`` map. */
  icon_owner?: string | null;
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
  install_source?: SkillSource;
  item_id?: string | null;
  listed_in_marketplace?: boolean;
  vercel_repo?: string | null;
  installs?: number;
  sourceType?: string | null;
  installUrl?: string | null;
  url?: string | null;
  isDuplicate?: boolean;
  /** Set by the backend on community skills from verified publishers. */
  verified?: boolean;
  license?: string | null;
  /** Imported and approved by our admins: installed by skill_id at this revision. */
  reviewed?: boolean;
  revision_id?: string;
  install_name?: string;
  approved_at?: string | null;
};

export type CatalogSkillItem = StoreMetadata & {
  kind: 'skill';
  id: string;
  source: SkillSource;
  item_id: string;
  display_name: string;
  description: string;
  author?: string;
  publisher?: string;
  version?: string;
  category?: string;
  tags: string[];
  icon?: string;
  package?: string;
  install_method?: string;
  vercel_repo?: string;
  path?: string;
  entrypoint?: string | null;
  dependsOn?: string[];
  sourceType?: string | null;
  installUrl?: string | null;
  url?: string | null;
  isDuplicate?: boolean;
  installs?: number;
  verified?: boolean;
  license?: string;
  /** Reviewed imports: the Marketplace skill, approved revision and folder name. */
  reviewed?: { skill_id: string; revision_id: string; install_name: string; approved_at: string | null };
  is_official: boolean;
  installable: boolean;
};

export type McpInstallField = {
  id: string;
  label: string;
  description?: string | null;
  required: boolean;
  secret: boolean;
  default?: string | null;
  placeholder?: string | null;
  format: 'string' | 'number' | 'boolean' | 'filepath';
  choices: string[];
};

export type McpInstallTemplate = {
  template: string;
  field_bindings: Record<string, string>;
};

export type McpInstallArgument = McpInstallTemplate & {
  type: 'named' | 'positional';
  name?: string | null;
};

export type McpInstallEnvironment = McpInstallTemplate & {
  name: string;
};

export type McpInstallRecipe =
  | {
      kind: 'remote';
      transport: 'streamable-http' | 'sse';
      url: McpInstallTemplate;
      fields: McpInstallField[];
    }
  | {
      kind: 'package';
      transport: 'stdio';
      command: string;
      package: string;
      runtime_arguments: McpInstallArgument[];
      package_arguments: McpInstallArgument[];
      environment: McpInstallEnvironment[];
      fields: McpInstallField[];
    };

export type CatalogMcpItem = StoreMetadata & {
  kind: 'mcp-server';
  id: string;
  server_id?: string;
  name: string;
  display_name: string;
  description?: string;
  category?: string;
  tags?: string[];
  icon?: string;
  author?: string;
  version?: string;
  source?: string;
  server_type?: string;
  service_category?: string;
  transport?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  endpoint_url?: string;
  install_hint?: string;
  enabled?: boolean;
  enabled_by_default?: boolean;
  runtime_managed?: boolean;
  readonly?: boolean;
  unavailable_reason?: string | null;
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
};

export type CatalogItem = CatalogSkillItem | CatalogMcpItem;

export type CatalogMetricTarget = {
  resource_type: 'skill' | 'mcp_server';
  resource_id: string;
  source?: string;
  metadata?: Record<string, string>;
};

export function catalogMetricTarget(item: CatalogItem): CatalogMetricTarget | null {
  if (item.kind === 'skill') {
    return {
      resource_type: 'skill',
      resource_id: item.item_id,
      source: item.source,
    };
  }

  const resourceId = item.registry_name || item.server_id || item.id;
  const recipe = item.install_recipe;
  const metadata = Object.fromEntries(
    Object.entries({
      registry_name: item.registry_name,
      display_name: item.display_name,
      description: item.description,
      version: item.version,
      transport: item.transport || recipe?.transport,
      command: item.command || (recipe?.kind === 'package' ? recipe.command : undefined),
      author: item.author,
    }).filter((entry): entry is [string, string] => (
      typeof entry[1] === 'string' && entry[1].trim().length > 0
    )),
  );
  return {
    resource_type: 'mcp_server',
    resource_id: resourceId,
    source: item.source,
    ...(item.source === 'mcp-registry' ? { metadata } : {}),
  };
}

export type InstalledCatalogItem = {
  kind: 'installed-skill' | 'installed-mcp';
  id: string;
  display_name: string;
  description?: string;
  scope: string;
  source_path?: string | null;
};

function cleanText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isStoreSkillInstallable(source: SkillSource, itemId: string): boolean {
  if (source === 'aif') return Boolean(itemId);
  if (source === 'community') {
    if (itemId.includes('@')) {
      const [repository, skillName] = itemId.split('@', 2);
      return repository.includes('/') && Boolean(skillName);
    }
    return itemId.split('/').filter(Boolean).length >= 3;
  }
  const [repository, skillName] = itemId.split('@', 2);
  return repository?.includes('/') === true && Boolean(skillName);
}

export function normalizeStoreSkill(skill: StoreSkill): CatalogSkillItem {
  const source = skill.install_source ?? 'yaml';
  const author = cleanText(skill.author);
  const itemId = cleanText(skill.item_id) ?? cleanText(skill.vercel_repo) ?? skill.skill_id;
  return {
    kind: 'skill',
    id: skill.catalog_id ?? `${source}:${skill.skill_id}`,
    source,
    item_id: itemId,
    display_name: skill.display_name,
    description: skill.description ?? '',
    author: author ?? undefined,
    publisher: author ?? undefined,
    version: skill.version,
    category: skill.category,
    tags: skill.tags ?? [],
    icon: skill.icon,
    package: skill.package,
    install_method: skill.install_method,
    vercel_repo: cleanText(skill.vercel_repo) ?? undefined,
    store_type: skill.store_type ?? 'in_house',
    setup_instructions: skill.setup_instructions,
    recommended: skill.recommended,
    downloads: skill.downloads,
    rating_average: skill.rating_average,
    rating_count: skill.rating_count,
    installs: skill.installs,
    sourceType: skill.sourceType,
    installUrl: skill.installUrl,
    url: skill.url,
    isDuplicate: skill.isDuplicate,
    verified: skill.verified,
    license: cleanText(skill.license) ?? undefined,
    reviewed:
      skill.reviewed && skill.revision_id && skill.install_name
        ? {
            skill_id: skill.skill_id,
            revision_id: skill.revision_id,
            install_name: skill.install_name,
            approved_at: skill.approved_at ?? null,
          }
        : undefined,
    is_official: skill.store_type !== 'community',
    // Reviewed skills install by skill_id (the runtime resolves them), so
    // their item_id form doesn't matter: uploads use ``uploads/<name>``.
    installable:
      Boolean(skill.reviewed && skill.revision_id && skill.install_name) || isStoreSkillInstallable(source, itemId),
  };
}

function slugKey(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export function installedSkillKey(name: string): string {
  return slugKey(name);
}

export function catalogMcpInstallKey(item: CatalogMcpItem): string {
  const value = item.registry_name
    ? item.registry_name.replace(/^io\.github\./, '')
    : item.server_id || item.id || item.name;
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'mcp-server';
}

export function mergeInstalledSkills(current: SkillInfo[], installed: SkillInfo): SkillInfo[] {
  const installedKey = installedSkillKey(installed.name);
  return [
    ...current.filter((skill) => installedSkillKey(skill.name) !== installedKey),
    installed,
  ].sort((a, b) => a.name.localeCompare(b.name));
}

export function catalogSkillInstalledKeys(item: CatalogSkillItem): string[] {
  const tail = item.item_id.split('/').pop() ?? item.item_id;
  const atTail = tail.split('@').pop() ?? tail;
  return Array.from(new Set([
    slugKey(item.display_name),
    slugKey(item.item_id),
    slugKey(tail),
    slugKey(atTail),
  ].filter(Boolean)));
}

export function installedSkillItems(skills: SkillInfo[]): InstalledCatalogItem[] {
  return skills.map((skill) => ({
    kind: 'installed-skill',
    id: `skill:${skill.scope}:${skill.name}`,
    display_name: skill.name,
    description: skill.description,
    source_path: skill.source_path,
    scope: skill.scope,
  }));
}

export function installedMcpItems(
  globalAliases: string[],
  workspaceAliases: string[],
  runtimeServers: Array<{
    id?: string;
    server_id?: string;
    display_name?: string;
    name?: string;
    description?: string;
  }> = [],
): InstalledCatalogItem[] {
  const items: InstalledCatalogItem[] = [];
  const seenRuntime = new Set<string>();
  for (const server of runtimeServers) {
    const serverId = server.server_id || server.id;
    if (!serverId || seenRuntime.has(serverId)) continue;
    seenRuntime.add(serverId);
    items.push({
      kind: 'installed-mcp',
      id: `mcp:runtime:${serverId}`,
      display_name: server.display_name || server.name || serverId,
      description: server.description,
      scope: 'runtime',
    });
  }
  for (const alias of globalAliases) {
    items.push({ kind: 'installed-mcp', id: `mcp:global:${alias}`, display_name: alias, scope: 'global' });
  }
  for (const alias of workspaceAliases) {
    items.push({ kind: 'installed-mcp', id: `mcp:workspace:${alias}`, display_name: alias, scope: 'workspace' });
  }
  return items;
}
