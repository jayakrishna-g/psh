import { AIF_CATALOG_PUBLISHER, matchesSearchQuery } from 'cairnly-runtime-bindings/catalog';
import {
  catalogMcpInstallKey,
  catalogSkillInstalledKeys,
  installedSkillKey,
  type CatalogItem,
  type CatalogKindFilter,
  type CatalogMcpItem,
  type CatalogSkillItem,
  type InstalledCatalogItem,
} from '@/features/marketplace/lib/catalog';

type Searchable = {
  display_name?: string;
  name?: string;
  description?: string;
  category?: string;
  tags?: string[];
  author?: string;
  publisher?: string;
  source?: string;
};

/** Every query word in some field, in any order: "submit-skill" finds "skill-submit". */
export function matchesStoreQuery(item: Searchable, query: string): boolean {
  return matchesSearchQuery(query, [
    item.display_name,
    item.name,
    item.description,
    item.category,
    item.author,
    item.publisher,
    item.source,
    ...(item.tags ?? []),
  ]);
}

/**
 * Whether a category with no Store matches shows its empty state: not while a
 * search still matches installed items (the Installed list shows them).
 */
export function showsStoreEmpty({ searching, installedMatches }: { searching: boolean; installedMatches: number }): boolean {
  return !(searching && installedMatches > 0);
}

/** Only inline images are rendered; the Store never loads icons from the network. */
export function isInlineImageIcon(icon: string | null | undefined): icon is string {
  return typeof icon === 'string' && icon.startsWith('data:image/');
}

export function monogramLetter(name: string | null | undefined): string {
  const trimmed = name?.trim() ?? '';
  return trimmed ? Array.from(trimmed)[0]!.toUpperCase() : '?';
}

/** Up to two initials, one per word: ``team-calendar`` → ``TC``, ``tdd`` → ``T``. */
export function monogramInitials(name: string | null | undefined): string {
  const words = (name ?? '').trim().split(/[\s\-_./:@]+/).filter(Boolean);
  if (words.length === 0) return '?';
  return words.slice(0, 2).map((word) => Array.from(word)[0]!.toUpperCase()).join('');
}

/** A stable index into a palette of ``size`` colors, so a name always gets the same tint. */
export function monogramTone(name: string | null | undefined, size: number): number {
  let hash = 0;
  for (const char of (name ?? '').trim().toLowerCase()) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return size > 0 ? hash % size : 0;
}

/** ``1234567`` → ``1.2M`` in the given locale, or the default locale if that tag is invalid. */
export function compactCount(value: number, locale?: string): string {
  const options: Intl.NumberFormatOptions = { notation: 'compact', maximumFractionDigits: 1 };
  try {
    return new Intl.NumberFormat(locale || undefined, options).format(value);
  } catch {
    // A malformed UI language tag must not take the Store list down with it.
    return new Intl.NumberFormat(undefined, options).format(value);
  }
}

/** A row's second line when a skill has no description: who publishes it and how widely it's used. */
export function skillFallbackSubtitle(
  item: CatalogSkillItem,
  formatInstalls: (count: number) => string,
): string | null {
  const developer = skillDeveloper(item);
  const parts = [
    // Rows leave the AIF placeholder out rather than localizing it (as the
    // detail views do): "AIF catalog · 120 installs" says nothing useful.
    isAifCatalogPlaceholder(developer) ? null : developer,
    item.installs ? formatInstalls(item.installs) : null,
  ].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join(' · ') : null;
}

/** The first sentence of a description, for a one-line tagline. */
export function skillTagline(description: string | null | undefined): string {
  const first = (description ?? '').trim().split(/(?<=[.!?])\s/, 1)[0] ?? '';
  return first.length > 140 ? `${first.slice(0, 137)}…` : first;
}

/** True for the placeholder publisher of AIF skills that name no author. */
export function isAifCatalogPlaceholder(name: string | null | undefined): boolean {
  return name === AIF_CATALOG_PUBLISHER;
}

/** Who publishes a skill: its author, else the repository owner for community skills. */
export function skillDeveloper(item: CatalogSkillItem): string | null {
  const author = item.author || item.publisher;
  if (author) return author;
  if (item.source !== 'community') return null;
  const owner = item.item_id.split('@', 1)[0]?.split('/')[0]?.trim();
  return owner || null;
}

/** An http(s) link to where a skill comes from, if the catalog has one. */
export function skillSourceUrl(item: Pick<CatalogSkillItem, 'url' | 'installUrl'>): string | null {
  for (const value of [item.url, item.installUrl]) {
    if (!value) continue;
    try {
      const parsed = new URL(value);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
    } catch {
      // not a URL
    }
  }
  return null;
}

/** The installed items shown in the strip for the active category, narrowed by the search like the lists below it. */
export function installedForKind(
  installed: InstalledCatalogItem[],
  kind: CatalogKindFilter,
  query = '',
): InstalledCatalogItem[] {
  const kindOf = kind === 'skills' ? 'installed-skill' : kind === 'mcp' ? 'installed-mcp' : null;
  if (!kindOf) return [];
  return installed.filter((item) => item.kind === kindOf && matchesStoreQuery(item, query));
}

export function isSkillInstalled(item: CatalogSkillItem, installedSkillKeys: ReadonlySet<string>): boolean {
  return catalogSkillInstalledKeys(item).some((key) => installedSkillKeys.has(key));
}

/** The Store listing an installed chip opens, when the item came from the Store. */
export function catalogItemForInstalled(
  item: InstalledCatalogItem,
  skills: CatalogSkillItem[],
  mcpServers: CatalogMcpItem[],
): CatalogItem | null {
  if (item.kind === 'installed-skill') {
    const key = installedSkillKey(item.display_name);
    return skills.find((skill) => catalogSkillInstalledKeys(skill).includes(key)) ?? null;
  }
  const alias = item.display_name.toLowerCase();
  if (item.scope === 'runtime') {
    const serverId = item.id.replace(/^mcp:runtime:/, '');
    return mcpServers.find((server) => (server.server_id || server.id) === serverId) ?? null;
  }
  return mcpServers.find((server) => catalogMcpInstallKey(server) === alias) ?? null;
}

export type InstalledRevision = { skill_id: string; revision_id?: string; installed_at?: string };

/** `GET /api/skills/installed-revisions`: lock-file entries by folder name. */
export type InstalledRevisions = {
  global: Record<string, InstalledRevision>;
  workspace: Record<string, InstalledRevision>;
};

export type ReviewedInstallState =
  | { kind: 'installed'; scope: InstallScope }
  | { kind: 'update_available'; scope: InstallScope }
  | { kind: 'different_version'; scope: InstallScope }
  /** A same-named copy no skill owns in the lock file (installed before reviewed installs). */
  | { kind: 'unverified'; scope: InstallScope }
  /** The lock file gives this folder name to a different skill in ``scopes`` (and it isn't installed elsewhere). */
  | { kind: 'taken'; scopes: InstallScope[] };

type InstallScope = 'workspace' | 'global';

/** The folder an installed skill lives in, from its path. */
function installedFolderName(item: Pick<InstalledCatalogItem, 'source_path'>): string | undefined {
  const parts = (item.source_path ?? '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] === 'SKILL.md' ? parts[parts.length - 2] : parts[parts.length - 1];
}

function installedFolderNames(item: Pick<InstalledCatalogItem, 'display_name' | 'source_path'>): string[] {
  const names = [installedSkillKey(item.display_name)];
  const folder = installedFolderName(item);
  if (folder) names.push(folder);
  return names;
}

type ReviewedSkill = NonNullable<CatalogSkillItem['reviewed']>;

/** One lock entry of this skill against its current approved revision. */
function lockEntryState(
  entry: InstalledRevision,
  reviewed: ReviewedSkill,
): 'installed' | 'update_available' | 'different_version' {
  if (entry.revision_id === reviewed.revision_id) return 'installed';
  const installedAt = entry.installed_at ? Date.parse(entry.installed_at) : NaN;
  const approvedAt = reviewed.approved_at ? Date.parse(reviewed.approved_at) : NaN;
  const newer = Number.isNaN(installedAt) || Number.isNaN(approvedAt) || approvedAt >= installedAt;
  return newer ? 'update_available' : 'different_version';
}

/** A taken name blocks the install only when every location the picker offers is taken. */
export function takenInEveryLocation(state: ReviewedInstallState | null, hasWorkspace: boolean): boolean {
  if (state?.kind !== 'taken') return false;
  const selectable: InstallScope[] = hasWorkspace ? ['workspace', 'global'] : ['global'];
  return selectable.every((scope) => state.scopes.includes(scope));
}

/**
 * An installed skill row with a newer (or, after a rollback, different)
 * approved version: the reviewed catalog skill the lock file in the row's own
 * location gives its folder to, matched by skill_id and install name.
 */
export function installedSkillUpdate(
  item: Pick<InstalledCatalogItem, 'kind' | 'display_name' | 'source_path' | 'scope'>,
  skills: CatalogSkillItem[],
  revisions: InstalledRevisions | undefined,
): { item: CatalogSkillItem; kind: 'update_available' | 'different_version'; scope: InstallScope } | null {
  if (item.kind !== 'installed-skill' || !revisions) return null;
  const scope = item.scope;
  if (scope !== 'workspace' && scope !== 'global') return null;
  // The row's real folder, never its SKILL.md name: another folder's lock
  // entry must not lend this row its Update.
  const folder = installedFolderName(item);
  const entry = folder ? revisions[scope]?.[folder] : undefined;
  if (!folder || !entry) return null;
  const listing = skills.find(
    (skill) => skill.reviewed?.skill_id === entry.skill_id && skill.reviewed.install_name === folder,
  );
  if (!listing?.reviewed) return null;
  const kind = lockEntryState(entry, listing.reviewed);
  return kind === 'installed' ? null : { item: listing, kind, scope };
}

/**
 * A reviewed skill against the lock files and the installed skills:
 * - installed at the approved revision, or at another one (newer approval:
 *   update available; after a rollback: a different approved version);
 * - a same-named copy the lock file doesn't attribute to any skill
 *   ("unverified": it can be replaced with the approved version);
 * - a folder the lock gives to another skill ("taken");
 * - null: not installed, so it can be installed.
 * Non-reviewed items return null and keep the name-based check.
 */
export function reviewedInstallState(
  item: CatalogSkillItem,
  revisions: InstalledRevisions | undefined,
  installed: Pick<InstalledCatalogItem, 'kind' | 'display_name' | 'source_path' | 'scope'>[] = [],
): ReviewedInstallState | null {
  const reviewed = item.reviewed;
  if (!reviewed || !revisions) return null;
  const taken: InstallScope[] = [];
  for (const scope of ['workspace', 'global'] as const) {
    const entry = revisions[scope]?.[reviewed.install_name];
    if (!entry) continue;
    if (entry.skill_id !== reviewed.skill_id) {
      taken.push(scope);
      continue;
    }
    return { kind: lockEntryState(entry, reviewed), scope };
  }
  for (const scope of ['workspace', 'global'] as const) {
    if (revisions[scope]?.[reviewed.install_name]) continue;
    const present = installed.some(
      (skill) =>
        skill.kind === 'installed-skill' &&
        skill.scope === scope &&
        installedFolderNames(skill).includes(reviewed.install_name),
    );
    if (present) return { kind: 'unverified', scope };
  }
  return taken.length ? { kind: 'taken', scopes: taken } : null;
}
