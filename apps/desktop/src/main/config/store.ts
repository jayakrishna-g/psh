import type { LegacyWorktreeDescriptor } from 'cairnly-runtime-bindings/git';
import { basename, isAbsolute, resolve } from 'node:path';
import type { AppLifecycleNotification } from '../../shared/app-lifecycle-notifications.js';
import type { OnboardingState } from '../../shared/onboarding-types.js';
import type { ExplorationWorkspaceCategory } from '../../shared/workspace-types.js';
import type { ExperimentalFeaturesSnapshot } from '../../shared/experimental-features.js';
import type {
  GhostModeWindowBounds,
} from '../../shared/ghost-mode-types.js';
import type { TrayChatActivityItem } from '../../shared/runtime-host-types.js';
import {
  applyWorkspaceEditPatch,
  normalizeWorkspaceAppearance,
  type WorkspaceAppearance,
  type WorkspaceEditPatch,
} from '../../shared/workspace-appearance.js';
import type { BrowserLibrarySnapshot } from '../../shared/browser-library-types.js';
import type { SpaceIcon } from '../../shared/space-types.js';

export type WindowBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type WorkspaceKind = 'local' | 'ssh';

/** Runtime-assigned workspace id format: `ws_` + 12 lowercase hex chars. */
export const RUNTIME_WORKSPACE_ID_RE = /^ws_[0-9a-f]{12}$/;
/** Locally persisted SSH workspace id format: `ssh_` + 12 lowercase hex chars. */
export const LOCAL_REMOTE_WORKSPACE_ID_RE = /^ssh_[0-9a-f]{12}$/;
/** Keep the historical storage path so existing Pet conversations retain their identity. */
export const PROJECTLESS_WORKSPACE_FOLDER = 'ghost-workspace';

export function isRuntimeWorkspaceId(value: unknown): value is string {
  return typeof value === 'string' && RUNTIME_WORKSPACE_ID_RE.test(value);
}

export function isLocalRemoteWorkspaceId(value: unknown): value is string {
  return typeof value === 'string' && LOCAL_REMOTE_WORKSPACE_ID_RE.test(value);
}

export function isPersistedRemoteWorkspaceId(value: unknown): value is string {
  return isRuntimeWorkspaceId(value) || isLocalRemoteWorkspaceId(value);
}

type StoredWorkspaceBase = {
  /** Persisted workspace id. Local workspaces use `ws_<12 hex>`; SSH add flow may use `ssh_<12 hex>`. */
  id: string;
  kind: WorkspaceKind;
  label: string;
  workspaceRoot: string;
  workspaceKey: string;
  createdAt: string;
  updatedAt: string;
  /** User-chosen sidebar icon and color. Absent means the default folder. */
  appearance?: WorkspaceAppearance;
  /** Execution Space that owns this workspace. Missing only on pre-Space records. */
  spaceId?: string;
};


export type StoredLocalWorkspace = StoredWorkspaceBase & {
  /** Preserve a pre-existing CLI/Runtime registration instead of generating a new chat namespace. */
  runtimeWorkspaceKey?: string | null;
  /** One-shot archive revision verified when a chat link was opened. Cleared after registration. */
  registrationArchiveUpdatedAt?: string | null;
  isProjectless?: boolean;
  kind: 'local';
  explorationCategory?: ExplorationWorkspaceCategory;
  /** Legacy import or a Runtime recovery copy. Never expose this as current Git state. */
  worktree?: LegacyWorktreeDescriptor;
  /** Trusted Runtime navigation metadata retained for reversible project recovery. */
  worktreeMetadataSource?: 'runtime';
};

export type StoredRemoteWorkspace = StoredWorkspaceBase & {
  kind: 'ssh';
  host: string;
  user: string;
  port: number;
  remoteRoot: string;
  identityFile?: string;
  configAlias?: string;
  /** Import-only legacy value. Never expose this as current Git state. */
  worktree?: LegacyWorktreeDescriptor;
};

export type StoredWorkspace = StoredLocalWorkspace | StoredRemoteWorkspace;

/**
 * A local workspace the user deleted, kept whole for the recycle bin: restoring
 * puts it back as it was, and deleting it for good forgets it.
 */
export type RemovedLocalWorkspace = StoredLocalWorkspace & {
  /** When it was deleted (ISO). */
  removedAt: string;
};

export type StoredLocalSpace = {
  id: 'space_local';
  kind: 'local';
  name: string;
  icon?: SpaceIcon;
  color?: string;
  surface?: string | null;
  darkSurface?: string | null;
  lightSurface?: string | null;
  /** The Space's theme id; null wears the app's (shared/space-types.ts). */
  themeId?: string | null;
  /** One-time handoff from legacy renderer appearance preferences. */
  accentMigrationPending?: boolean;
  lastActiveWorkspaceId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type StoredSshSpace = {
  id: string;
  kind: 'ssh';
  name: string;
  icon?: SpaceIcon;
  color?: string;
  surface?: string | null;
  darkSurface?: string | null;
  lightSurface?: string | null;
  /** The Space's theme id; null wears the app's (shared/space-types.ts). */
  themeId?: string | null;
  host: string;
  user: string;
  port: number;
  identityFile?: string;
  configAlias?: string;
  lastActiveWorkspaceId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type StoredSpace = StoredLocalSpace | StoredSshSpace;

export type StoredPublicSecretsCache = {
  secretsUrl: string;
  fetchedAt: number;
  payload: {
    version?: number;
    algorithm: 'aes-256-gcm';
    iv: string;
    tag: string;
    ciphertext: string;
  };
};

export type DesktopStoreSchema = {
  /** Which SPACE_THEME_DEFAULT_VERSION this machine's Spaces were last put on. */
  spaceThemeDefaultVersion?: number;
  /** The theme's native appearance and window colour, as the renderer last reported them. */
  windowTheme?: import('../../shared/window-theme.js').WindowThemeState;
  windowBounds: WindowBounds | undefined;
  recentFolders: string[];
  currentFolder: string | null;
  pendingOpenWorkspacePath: string | null;
  lastActiveWorkspaceId: string | null;
  lastActiveSpaceId: string;
  /**
   * The local account id (the runtime's local profile id), set whenever the
   * runtime is ready. Kept under its historical name; it is not a Cairnly Cloud
   * identity and never changes when the cloud is connected or disconnected.
   */
  authenticatedUserId: string | null;
  clientProfileId: string;
  onboarding: OnboardingState | null;
  onboardingCompletedVersion: string | null;
  onboardingInstallFingerprint: string | null;
  onboardingInstallReplacementExpectedAt: string | null;
  pendingAppLifecycleNotification: AppLifecycleNotification | null;
  startAtLogin: boolean;
  startAtLoginInitialized: boolean;
  autostartRegisteredVersion: string | null;
  ghostModeShortcut: string;
  ghostModeWindowBounds: GhostModeWindowBounds | undefined;
  petWindowBounds: { x: number; y: number } | undefined;
  trayUnreadChats: TrayChatActivityItem[];
  /** The account whose rows trayUnreadChats holds. */
  trayUnreadOwner: string | null;
  chatIds: Record<string, string>;
  /**
   * Recent project id changes ({ from, to }, oldest first), replayed by each
   * renderer as it starts so state it keys by project id follows the project
   * even when no window was open to hear about the move.
   */
  workspaceIdMoves?: Array<{ from: string; to: string; at: string }>;
  workspaces: StoredWorkspace[];
  /** The recycle bin's deleted local workspaces. */
  removedWorkspaces: RemovedLocalWorkspace[];
  remoteWorkspaces: StoredRemoteWorkspace[];
  spaces: StoredSpace[];
  experimentalFeatures: ExperimentalFeaturesSnapshot;
  publicSecretsCache: StoredPublicSecretsCache | null;
  browserCookieImport: StoredBrowserCookieImport | null;
  browserLibrary: BrowserLibrarySnapshot | null;
};

/** Tracks the one-time "import your Chrome cookies" prompt in the browser. */
export type StoredBrowserCookieImport = {
  importedAt?: number;
  dismissedAt?: number;
};

function normalizeSlashes(value: string): string {
  return value.replace(/\/+/g, '/');
}

export function normalizeLocalWorkspaceRoot(path: string): string {
  return resolve(path);
}

export function normalizeRemoteWorkspaceRoot(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) {
    return '/';
  }
  if (trimmed === '~') {
    return '~';
  }
  const normalized = normalizeSlashes(trimmed);
  if (normalized === '/') {
    return normalized;
  }
  return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

export function buildLocalWorkspaceKey(path: string): string {
  return `local://${encodeURIComponent(normalizeLocalWorkspaceRoot(path))}`;
}

export function buildRemoteWorkspaceKey({
  host,
  user,
  port,
  remoteRoot,
  identityFile,
  configAlias,
}: {
  host: string;
  user: string;
  port: number;
  remoteRoot: string;
  identityFile?: string;
  configAlias?: string;
}): string {
  const normalizedHost = host.trim().toLowerCase();
  const normalizedUser = user.trim();
  const normalizedRoot = normalizeRemoteWorkspaceRoot(remoteRoot);
  const normalizedAlias = configAlias?.trim().toLowerCase();
  const endpoint = normalizedAlias
    ? `alias:${encodeURIComponent(normalizedUser)}@${encodeURIComponent(normalizedAlias)}:${port}`
    : `${encodeURIComponent(normalizedUser)}@${encodeURIComponent(normalizedHost)}:${port}`;
  const normalizedIdentity = identityFile?.trim();
  const identitySuffix = normalizedIdentity
    ? `?identity=${encodeURIComponent(normalizedIdentity)}`
    : '';
  return `ssh://${endpoint}/${encodeURIComponent(normalizedRoot)}${identitySuffix}`;
}

export function defaultWorkspaceLabel(path: string): string {
  if (path === '/' || path === '~') {
    return path;
  }
  const value = path.replace(/\/+$/, '');
  return basename(value) || value;
}

export const EXPLORATION_WORKSPACE_LABEL_PREFIX_BY_CATEGORY: Record<string, string> = {
  general: 'General',
  'academic-research': 'Research',
  presentation: 'Presentation',
  writing: 'Writing',
};

const LEGACY_EXPLORATION_WORKSPACE_LABEL = 'Exploration';
const GENERATED_EXPLORATION_WORKSPACE_LABEL_PREFIXES = [
  LEGACY_EXPLORATION_WORKSPACE_LABEL,
  ...Object.values(EXPLORATION_WORKSPACE_LABEL_PREFIX_BY_CATEGORY),
] as const;

function labelNumberForBase(label: string, base: string): number | null {
  const normalizedLabel = label.toLowerCase();
  const normalizedBase = base.toLowerCase();
  if (normalizedLabel === normalizedBase) return 1;

  const prefix = `${normalizedBase} `;
  if (!normalizedLabel.startsWith(prefix)) return null;

  const rawNumber = label.slice(prefix.length);
  if (!/^\d+$/.test(rawNumber)) return null;

  const labelNumber = Number(rawNumber);
  return Number.isSafeInteger(labelNumber) && labelNumber > 0 ? labelNumber : null;
}

export function nextExplorationWorkspaceLabel(
  workspaces: readonly Pick<StoredWorkspace, 'label'>[],
  category: ExplorationWorkspaceCategory = 'general',
): string {
  const generatedLabel = category
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(' ');
  const base = EXPLORATION_WORKSPACE_LABEL_PREFIX_BY_CATEGORY[category]
    ?? (generatedLabel || 'Exploration');
  const usedByLabel = new Map<string, Set<number>>();

  for (const workspace of workspaces) {
    const label = workspace.label.trim();

    for (const candidate of new Set([...GENERATED_EXPLORATION_WORKSPACE_LABEL_PREFIXES, base])) {
      const labelNumber = labelNumberForBase(label, candidate);
      if (labelNumber === null) continue;

      const used = usedByLabel.get(candidate) ?? new Set<number>();
      used.add(labelNumber);
      usedByLabel.set(candidate, used);
      break;
    }
  }

  const used = usedByLabel.get(base) ?? new Set<number>();

  let next = 1;
  while (used.has(next)) next += 1;
  return `${base} ${next}`;
}

export function isRemoteWorkspace(workspace: StoredWorkspace): workspace is StoredRemoteWorkspace {
  return workspace.kind === 'ssh';
}

export function isLocalWorkspace(workspace: StoredWorkspace): workspace is StoredLocalWorkspace {
  return workspace.kind === 'local';
}

export type StoreLike = {
  get<K extends keyof DesktopStoreSchema>(key: K): DesktopStoreSchema[K];
  set<K extends keyof DesktopStoreSchema>(key: K, value: DesktopStoreSchema[K]): void;
};

/** Migrate only our exact internal root, never a user's similarly named project. */
export function markProjectlessWorkspaceRecord(store: StoreLike, workspaceRoot: string): void {
  const root = normalizeLocalWorkspaceRoot(workspaceRoot);
  let changed = false;
  const workspaces = (store.get('workspaces') ?? []).map((workspace) => {
    if (workspace.kind !== 'local' || workspace.isProjectless
      || normalizeLocalWorkspaceRoot(workspace.workspaceRoot) !== root) return workspace;
    changed = true;
    return { ...workspace, isProjectless: true };
  });
  if (changed) store.set('workspaces', workspaces);
}

export function renameLocalWorkspaceRecord(
  store: StoreLike,
  workspaceId: string,
  label: string,
  now = new Date().toISOString(),
): StoredLocalWorkspace {
  if (!label.trim()) {
    throw new Error('Workspace name cannot be empty.');
  }
  return updateLocalWorkspaceRecord(store, workspaceId, { label }, now);
}

/** Applies a name and/or appearance edit to one local workspace record. */
export function updateLocalWorkspaceRecord(
  store: StoreLike,
  workspaceId: string,
  patch: WorkspaceEditPatch,
  now = new Date().toISOString(),
): StoredLocalWorkspace {
  let updated: StoredLocalWorkspace | null = null;
  const workspaces = store.get('workspaces') ?? [];
  const next = workspaces.map((workspace) => {
    if (workspace.kind !== 'local' || workspace.id !== workspaceId) return workspace;
    updated = applyWorkspaceEditPatch(workspace, patch, now);
    return updated;
  });

  if (!updated) {
    throw new Error(`Local workspace ${workspaceId} was not found.`);
  }

  store.set('workspaces', next);
  return updated;
}

export function deleteLocalWorkspaceRecord(
  store: StoreLike,
  workspaceId: string,
  removedAt = new Date().toISOString(),
): StoredLocalWorkspace {
  const workspaces = store.get('workspaces') ?? [];
  const target = workspaces.find((workspace): workspace is StoredLocalWorkspace =>
    workspace.kind === 'local' && workspace.id === workspaceId);
  if (!target) {
    throw new Error(`Local workspace ${workspaceId} was not found.`);
  }

  store.set('workspaces', workspaces.filter((workspace) => workspace.id !== workspaceId));
  // Into the recycle bin, whole, so restoring brings it back as it was.
  store.set('removedWorkspaces', [
    { ...target, removedAt },
    ...(store.get('removedWorkspaces') ?? []).filter((entry) => entry.id !== workspaceId),
  ]);

  if (store.get('lastActiveWorkspaceId') === workspaceId) {
    store.set('lastActiveWorkspaceId', null);
  }
  if (store.get('currentFolder') === target.workspaceRoot) {
    store.set('currentFolder', null);
  }

  const chatIds = store.get('chatIds') ?? {};
  if (Object.prototype.hasOwnProperty.call(chatIds, target.workspaceKey)) {
    const nextChatIds = { ...chatIds };
    delete nextChatIds[target.workspaceKey];
    store.set('chatIds', nextChatIds);
  }

  return target;
}

/** Keeps a Runtime project archived before Desktop ever attached its record. */
export function archiveUnlistedLocalWorkspaceRecord(
  store: StoreLike,
  input: { id: string; workspaceRoot: string; label: string; archivedAt: string;
    appearance?: WorkspaceAppearance | null; worktree?: LegacyWorktreeDescriptor | null },
): RemovedLocalWorkspace {
  if (!isRuntimeWorkspaceId(input.id) || !isAbsolute(input.workspaceRoot) || !Number.isFinite(Date.parse(input.archivedAt))) {
    throw new Error('Runtime returned an invalid archived workspace identity.');
  }
  const workspaceRoot = normalizeLocalWorkspaceRoot(input.workspaceRoot);
  const workspaceKey = buildLocalWorkspaceKey(workspaceRoot);
  const active = (store.get('workspaces') ?? []).find((row): row is StoredLocalWorkspace =>
    row.kind === 'local' && (row.id === input.id || row.workspaceKey === workspaceKey));
  const removed = (store.get('removedWorkspaces') ?? []).find(row => row.id === input.id || row.workspaceKey === workspaceKey);
  if ((active && active.id !== input.id) || (removed && removed.id !== input.id)) {
    throw new Error('Workspace identity changed before archival.');
  }
  if (active) {
    return { ...deleteLocalWorkspaceRecord(store, input.id, input.archivedAt), removedAt: input.archivedAt };
  }
  if (removed) return removed;
  const record: RemovedLocalWorkspace = {
    id: input.id, kind: 'local', workspaceRoot, workspaceKey,
    label: input.label.trim() || defaultWorkspaceLabel(workspaceRoot),
    createdAt: input.archivedAt, updatedAt: input.archivedAt, removedAt: input.archivedAt,
    ...(normalizeWorkspaceAppearance(input.appearance) ? { appearance: normalizeWorkspaceAppearance(input.appearance) } : {}),
    ...(input.worktree ? { worktree: { ...input.worktree }, worktreeMetadataSource: 'runtime' as const } : {}),
  };
  store.set('removedWorkspaces', [record, ...(store.get('removedWorkspaces') ?? [])]);
  return record;
}

/** The recycle bin's deleted local workspaces, the most recently deleted first. */
export function listRemovedLocalWorkspaceRecords(store: StoreLike): RemovedLocalWorkspace[] {
  return [...(store.get('removedWorkspaces') ?? [])]
    .sort((left, right) => right.removedAt.localeCompare(left.removedAt));
}

export function getRemovedLocalWorkspaceRecord(
  store: StoreLike,
  workspaceId: string,
): RemovedLocalWorkspace {
  const target = (store.get('removedWorkspaces') ?? []).find((entry) => entry.id === workspaceId);
  if (!target) {
    throw new Error(`Deleted workspace ${workspaceId} is not in the recycle bin.`);
  }
  return target;
}

/**
 * Takes deleted workspaces out of the recycle bin: once restored, deleted for
 * good, or added back by the user (same id, or same folder and key).
 */
export function forgetRemovedLocalWorkspaceRecords(
  store: StoreLike,
  match: { id: string; workspaceKey?: string },
): void {
  const removed = store.get('removedWorkspaces') ?? [];
  const kept = removed.filter((entry) => (
    entry.id !== match.id && (match.workspaceKey === undefined || entry.workspaceKey !== match.workspaceKey)
  ));
  if (kept.length !== removed.length) store.set('removedWorkspaces', kept);
}

/**
 * Drop any stored workspace record whose id isn't a known persisted id.
 * Called once at boot — any legacy locally-generated UUIDs get evicted.
 * Local workspaces must keep runtime ids because they are used in API paths;
 * SSH records added locally can keep their `ssh_<hex>` ids until they are
 * connected/registered by the SSH opening flow.
 *
 * Also prunes `lastActiveWorkspaceId` and `chatIds` keys that no longer
 * refer to a surviving workspace.
 */
export function flushLegacyWorkspaceRecords(store: StoreLike): void {
  const workspaces = store.get('workspaces') ?? [];
  const remoteEndpoints = store.get('remoteWorkspaces') ?? [];

  const validWorkspaces = workspaces.filter((w) =>
    isRemoteWorkspace(w) ? isPersistedRemoteWorkspaceId(w.id) : isRuntimeWorkspaceId(w.id),
  );
  const validRemote = remoteEndpoints.filter((w) => isPersistedRemoteWorkspaceId(w.id));

  if (validWorkspaces.length !== workspaces.length) {
    store.set('workspaces', validWorkspaces);
  }
  if (validRemote.length !== remoteEndpoints.length) {
    store.set('remoteWorkspaces', validRemote);
  }

  const lastActive = store.get('lastActiveWorkspaceId');
  if (lastActive && !validWorkspaces.some((w) => w.id === lastActive)) {
    store.set('lastActiveWorkspaceId', null);
  }

  // chatIds is keyed by workspaceKey (stable across runtime re-registrations),
  // so only prune keys whose workspace record was dropped above.
  const chatIds = store.get('chatIds') ?? {};
  const survivingKeys = new Set(validWorkspaces.map((w) => w.workspaceKey));
  const nextChatIds: Record<string, string> = {};
  let changed = false;
  for (const [key, value] of Object.entries(chatIds)) {
    if (survivingKeys.has(key)) {
      nextChatIds[key] = value;
    } else {
      changed = true;
    }
  }
  if (changed) {
    store.set('chatIds', nextChatIds);
  }
}
