import type { RuntimeInstallDestination } from '../runtime-api/runtime-mutations.js';
import type {
  CatalogAifPlugin,
  CatalogAifSkill,
  CatalogCommunitySkill,
  CatalogMcpServer,
  StoreSkill,
} from '../runtime-api/runtime-queries.js';
import type { SkillInfo } from '../core/types.js';

/** ``upload``: skills users uploaded to the Marketplace, installed only by skill_id from its copy. */
export type SkillSource = 'aif' | 'community' | 'yaml' | 'upload';
export type CatalogKind = 'skill' | 'mcp-server' | 'plugin';
export type CatalogKindFilter = 'skills' | 'mcp' | 'plugins';
export type CatalogStatusFilter = 'official' | 'community' | 'installed';

export type CatalogSkillItem = {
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
  store_type?: 'in_house' | 'community';
  setup_instructions?: string;
  recommended?: boolean;
  downloads?: number;
  rating_average?: number;
  rating_count?: number;
  /** Reviewed imports: the Marketplace skill, approved revision and folder name. */
  reviewed?: { skill_id: string; revision_id: string; install_name: string; approved_at: string | null };
  is_official: boolean;
  installable: boolean;
};

export type CatalogPluginItem = {
  kind: 'plugin';
  id: string;
  display_name: string;
  description: string;
  path?: string;
  manifest?: string | null;
  agentManifests?: Record<string, string>;
  related_skills: string[];
  install_supported: false;
};

export type CatalogMcpItem = {
  kind: 'mcp-server';
  id: string;
  server_id?: string;
  name: string;
  display_name: string;
  description?: string | null;
  category?: string | null;
  tags?: string[];
  icon?: string;
  author?: string | null;
  version?: string;
  source?: string | null;
  server_type?: string | null;
  service_category?: string | null;
  transport?: string | null;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string | null;
  endpoint_url?: string | null;
  install_hint?: string;
  enabled?: boolean;
  enabled_by_default?: boolean;
  runtime_managed?: boolean;
  readonly?: boolean;
  unavailable_reason?: string | null;
};

export type CatalogItem = CatalogSkillItem | CatalogMcpItem | CatalogPluginItem;

export type InstalledCatalogItem = {
  kind: 'installed-skill' | 'installed-mcp';
  id: string;
  display_name: string;
  description?: string;
  scope: string;
  source_path?: string | null;
};

export type CatalogInstallTarget =
  | { kind: 'skill'; item: CatalogSkillItem }
  | { kind: 'mcp-server'; item: CatalogMcpItem };

export type RuntimeCatalogInstallInput =
  | {
      kind: 'skill';
      destination: RuntimeInstallDestination;
      request:
        | { skill_id: string; display_name: string }
        | { source: string; item_id: string; display_name: string };
    }
  | {
      kind: 'mcp-server';
      destination: RuntimeInstallDestination;
      request: {
        alias: string;
        entry: {
          command?: string;
          args?: string[];
          env?: Record<string, string>;
          url?: string;
        };
      };
    };

export type FilterCatalogInput = {
  kindFilter: CatalogKindFilter;
  statusFilter: CatalogStatusFilter;
  query: string;
  selectedCategories: Set<string>;
  skills: CatalogSkillItem[];
  mcpServers: CatalogMcpItem[];
  plugins: CatalogPluginItem[];
  installed: InstalledCatalogItem[];
};

export type FilteredCatalog = {
  skills: CatalogSkillItem[];
  officialSkills: CatalogSkillItem[];
  communitySkills: CatalogSkillItem[];
  mcpServers: CatalogMcpItem[];
  plugins: CatalogPluginItem[];
  installed: InstalledCatalogItem[];
};

function cleanText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function slugKey(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function isOpaqueMcpLabel(value: string | null | undefined): boolean {
  if (!value) return true;
  const normalized = value.trim();
  return /^[a-f0-9]{16,}$/i.test(normalized) || /^[0-9a-f-]{24,}$/i.test(normalized);
}

function matchesText(
  item: {
    display_name?: string;
    name?: string;
    description?: string | null;
    category?: string | null;
    tags?: string[];
    author?: string | null;
    publisher?: string | null;
    source?: string | null;
  },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return Boolean(
    item.display_name?.toLowerCase().includes(q)
      || item.name?.toLowerCase().includes(q)
      || item.description?.toLowerCase().includes(q)
      || item.category?.toLowerCase().includes(q)
      || item.author?.toLowerCase().includes(q)
      || item.publisher?.toLowerCase().includes(q)
      || item.source?.toLowerCase().includes(q)
      || item.tags?.some((tag) => tag.toLowerCase().includes(q)),
  );
}

function matchesCategory(item: { category?: string | null }, selected: Set<string>): boolean {
  return selected.size === 0 || Boolean(item.category && selected.has(item.category));
}

export function installedSkillKey(name: string): string {
  return slugKey(name);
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

export function catalogSkillFolderName(
  item: Pick<CatalogSkillItem, 'id' | 'item_id' | 'display_name' | 'reviewed'>,
): string {
  if (item.reviewed) return item.reviewed.install_name;
  const fromId = item.item_id.split('/').pop()?.split('@').pop() ?? item.display_name;
  const slug = (fromId || item.display_name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || item.id.replace(/[^a-z0-9]+/g, '-');
}

export function dedupeSkills(
  community: CatalogSkillItem[],
  aif: CatalogSkillItem[],
): CatalogSkillItem[] {
  const byKey = new Map<string, CatalogSkillItem>();
  for (const item of [...community, ...aif]) {
    byKey.set(slugKey(item.display_name || item.item_id), item);
  }
  return Array.from(byKey.values()).sort((a, b) => a.display_name.localeCompare(b.display_name));
}

export function categoryList(items: Array<{ category?: string | null }>): string[] {
  return Array.from(new Set(items.map((item) => item.category).filter((value): value is string => Boolean(value)))).sort();
}

const SEARCH_SEPARATORS = /[\s\-_/.]+/;

/** Search words of a value: lowercase, split on whitespace, hyphens, underscores, slashes and dots. */
export function searchTokens(value: string | null | undefined): string[] {
  return (value ?? '').toLowerCase().split(SEARCH_SEPARATORS).filter(Boolean);
}

/**
 * Store search, the same as the Marketplace's: every query word is part of
 * some word of some field, in any order, so "submit-skill" finds
 * "skill-submit". An empty query matches everything.
 */
export function matchesSearchQuery(query: string, fields: Array<string | null | undefined>): boolean {
  const wanted = searchTokens(query);
  if (wanted.length === 0) return true;
  const words = fields.flatMap((field) => searchTokens(field));
  return wanted.every((part) => words.some((word) => word.includes(part)));
}

/**
 * How well names match a search, for sorting: 0 when a name is the query
 * (ignoring case and separators), 1 when every query word starts a word of a
 * name, 2 otherwise.
 */
export function searchNameRank(query: string, names: Array<string | null | undefined>): 0 | 1 | 2 {
  const wanted = searchTokens(query);
  if (wanted.length === 0) return 0;
  const named = names.filter(Boolean).map((name) => searchTokens(name));
  if (named.some((tokens) => tokens.length === wanted.length && tokens.every((token, index) => token === wanted[index]))) {
    return 0;
  }
  if (named.some((tokens) => wanted.every((part) => tokens.some((token) => token.startsWith(part))))) return 1;
  return 2;
}

/**
 * Publisher shown for AIF skills that name no author. Clients match on this
 * constant to localize or hide it, never on the literal.
 */
export const AIF_CATALOG_PUBLISHER = 'AIF catalog';

export function normalizeAifSkill(skill: CatalogAifSkill): CatalogSkillItem {
  const name = skill.display_name ?? skill.name ?? skill.id;
  const author = cleanText(skill.author);
  return {
    kind: 'skill',
    id: `aif:${skill.id}`,
    source: 'aif',
    item_id: skill.id,
    display_name: name,
    description: skill.description ?? '',
    author: author ?? undefined,
    publisher: author ?? AIF_CATALOG_PUBLISHER,
    path: skill.path,
    entrypoint: skill.entrypoint,
    dependsOn: skill.dependsOn,
    tags: [],
    is_official: true,
    installable: true,
  };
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

/**
 * Store rows a client that installs by source and item_id can install:
 * uploaded skills install only by skill_id (the desktop Store), so they are
 * left out rather than listed as unavailable.
 */
export function withoutUploadedSkills<T extends Pick<StoreSkill, 'install_source'>>(
  skills: T[],
): Array<T & { install_source?: Exclude<StoreSkill['install_source'], 'upload'> }> {
  return skills.filter(
    (skill): skill is T & { install_source?: Exclude<StoreSkill['install_source'], 'upload'> } =>
      skill.install_source !== 'upload',
  );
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
    // Uploads install only by skill_id, which this normalizer's clients don't send.
    installable: source !== 'upload' && isStoreSkillInstallable(source, itemId),
  };
}

export function normalizeCommunitySkill(skill: CatalogCommunitySkill): CatalogSkillItem {
  const githubInstallable = skill.id.split('/').filter(Boolean).length >= 3;
  return {
    kind: 'skill',
    id: `community:${skill.id}`,
    source: 'community',
    item_id: skill.id,
    display_name: skill.name,
    description: skill.description ?? '',
    author: skill.source,
    publisher: skill.source,
    tags: [],
    sourceType: skill.sourceType,
    installUrl: skill.installUrl,
    url: skill.url,
    isDuplicate: skill.isDuplicate,
    installs: skill.installs,
    is_official: Boolean(skill.isOfficial),
    installable: githubInstallable,
  };
}

export function normalizeMcpServer(server: CatalogMcpServer): CatalogMcpItem {
  const serverId = cleanText(server.server_id);
  const id = serverId
    ?? cleanText(server.id)
    ?? cleanText(server.name)
    ?? cleanText(server.url)
    ?? cleanText(server.endpoint_url)
    ?? cleanText(server.command)
    ?? cleanText(server.description)
    ?? 'mcp-server';
  const name = cleanText(server.name);
  const description = cleanText(server.description);
  const explicitDisplayName = cleanText(server.display_name);
  const displayName = explicitDisplayName
    ?? (!isOpaqueMcpLabel(name)
      ? name!
      : description
        ?? cleanText(server.url)
        ?? cleanText(server.endpoint_url)
        ?? cleanText(server.command)
        ?? serverId
        ?? cleanText(server.id)
        ?? 'MCP server');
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

export function normalizePlugin(plugin: CatalogAifPlugin): CatalogPluginItem {
  return {
    kind: 'plugin',
    id: plugin.id,
    display_name: plugin.display_name ?? plugin.name ?? plugin.id,
    description: plugin.description ?? '',
    related_skills: plugin.related_skills ?? [],
    path: plugin.path,
    manifest: plugin.manifest,
    agentManifests: plugin.agentManifests,
    install_supported: false,
  };
}

export function filterCatalog(input: FilterCatalogInput): FilteredCatalog {
  const selected = input.selectedCategories;
  const query = input.query;
  const officialSkills = input.skills.filter((item) => item.is_official && item.source !== 'community');
  const communitySkills = input.skills.filter((item) => item.source === 'community');
  const installed = input.installed.filter((item) => {
    if (input.kindFilter === 'skills') return item.kind === 'installed-skill';
    if (input.kindFilter === 'mcp') return item.kind === 'installed-mcp';
    return false;
  });

  const filterItems = <T extends {
    display_name?: string;
    name?: string;
    description?: string | null;
    category?: string | null;
    tags?: string[];
    author?: string | null;
    publisher?: string | null;
    source?: string | null;
  }>(items: T[]) =>
    items.filter((item) => matchesText(item, query) && matchesCategory(item, selected));

  return {
    skills: [],
    officialSkills: input.kindFilter === 'skills' && input.statusFilter === 'official'
      ? filterItems(officialSkills)
      : [],
    communitySkills: input.kindFilter === 'skills' && input.statusFilter === 'community'
      ? filterItems(communitySkills)
      : [],
    mcpServers: input.kindFilter === 'mcp' && input.statusFilter === 'official'
      ? filterItems(input.mcpServers)
      : [],
    plugins: input.kindFilter === 'plugins' && input.statusFilter === 'official'
      ? filterItems(input.plugins)
      : [],
    installed: input.statusFilter === 'installed'
      ? installed.filter((item) => matchesText(item, query))
      : [],
  };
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
    id?: string | null;
    server_id?: string | null;
    display_name?: string | null;
    name?: string | null;
    description?: string | null;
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
      description: server.description || 'Runtime-managed MCP server',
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

export function catalogItemToRuntimeInstallInput({
  target,
  destination,
}: {
  target: CatalogInstallTarget;
  destination: RuntimeInstallDestination;
}): RuntimeCatalogInstallInput {
  if (target.kind === 'skill') {
    const item = target.item;
    if (!item.installable) {
      throw new Error("This skill doesn't include an install reference yet.");
    }
    return {
      kind: 'skill',
      destination,
      request: {
        ...(item.reviewed ? { skill_id: item.reviewed.skill_id } : { source: item.source, item_id: item.item_id }),
        display_name: catalogSkillFolderName(item),
      },
    };
  }

  const item = target.item;
  if (item.runtime_managed || item.readonly || item.enabled_by_default) {
    throw new Error('This MCP server is enabled by the runtime.');
  }
  return {
    kind: 'mcp-server',
    destination,
    request: {
      alias: item.id || item.name.toLowerCase().replace(/\s+/g, '-'),
      entry: {
        command: item.command ?? undefined,
        args: item.args ?? [],
        env: item.env ?? {},
        url: item.url ?? item.endpoint_url ?? undefined,
      },
    },
  };
}
