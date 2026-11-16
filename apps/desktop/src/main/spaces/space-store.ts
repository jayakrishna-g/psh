import { randomUUID } from 'node:crypto';
import type Store from 'electron-store';
import {
  LEGACY_LOCAL_SPACE_NAMES,
  LOCAL_SPACE_DEFAULT_NAME,
  LOCAL_SPACE_ID,
  isSpaceColor,
  isSpaceThemeId,
  isSpaceIcon,
  DEFAULT_SPACE_THEME,
  SPACE_THEME_DEFAULT_VERSION,
  parseSpaceIdentity,
  type SpaceIdentity,
} from '../../shared/space-types.js';
import {
  isRemoteWorkspace,
  type DesktopStoreSchema,
  type StoredSpace,
  type StoredSshSpace,
  type StoredWorkspace,
} from '../config/store.js';
import {
  buildRemoteHostId,
  remoteHostLabel,
  type RemoteHostDescriptor,
} from '../ssh/host-connection.js';

/** Stored-Space fields the load pass drops (darkShell) or writes back itself (surfaces, theme). */
const REWRITTEN_SPACE_KEYS = new Set(['darkShell', 'darkSurface', 'lightSurface', 'themeId']);

type SpaceStore = Pick<Store<DesktopStoreSchema>, 'get' | 'set'>;

export type ReconcileSpacesOptions = {
  now?: string;
  createId?: () => string;
  localAccent?: string;
  localSurface?: string | null;
};

function createSpaceId(createId: () => string): string {
  return `space_${createId().replace(/-/g, '').slice(0, 12).toLowerCase()}`;
}

function sameConnection(space: StoredSshSpace, descriptor: RemoteHostDescriptor): boolean {
  return buildRemoteHostId(space) === buildRemoteHostId(descriptor);
}

function validLastWorkspaceId(
  workspaceId: string | null,
  spaceId: string,
  workspaces: readonly StoredWorkspace[],
): string | null {
  if (!workspaceId) return null;
  return workspaces.some((workspace) => workspace.id === workspaceId && workspace.spaceId === spaceId)
    ? workspaceId
    : null;
}

export function ensureSshSpace(
  store: SpaceStore,
  descriptor: RemoteHostDescriptor,
  options: ReconcileSpacesOptions & { preferences?: SpaceIdentity } = {},
): StoredSshSpace {
  const preferences = options.preferences === undefined ? undefined : parseSpaceIdentity(options.preferences);
  const now = options.now ?? new Date().toISOString();
  const createId = options.createId ?? randomUUID;
  const spaces = store.get('spaces') ?? [];
  const existing = spaces.find(
    (space): space is StoredSshSpace => space.kind === 'ssh' && sameConnection(space, descriptor),
  );
  if (existing) return existing;

  const usedIds = new Set(spaces.map((space) => space.id));
  let id = createSpaceId(createId);
  while (usedIds.has(id)) id = createSpaceId(createId);
  const space: StoredSshSpace = {
    id,
    kind: 'ssh',
    name: preferences?.name ?? remoteHostLabel(descriptor),
    icon: preferences?.icon ?? 'server',
    color: DEFAULT_SPACE_THEME.color,
    surface: DEFAULT_SPACE_THEME.surface,
    host: descriptor.host,
    user: descriptor.user,
    port: descriptor.port,
    identityFile: descriptor.identityFile,
    configAlias: descriptor.configAlias,
    lastActiveWorkspaceId: null,
    createdAt: now,
    updatedAt: now,
  };
  store.set('spaces', [...spaces, space]);
  return space;
}

/** The per-mode colors and theme a Space may store beside its two theme colors. */
const MODE_COLOR_KEYS = ['darkSurface', 'lightSurface', 'themeId'] as const;
type ModeColors = Partial<Record<typeof MODE_COLOR_KEYS[number], string | null>>;

/**
 * The per-mode colors where valid: a color (lowercased) or null for Auto. They
 * keep the order they were stored in, so a clean pass rewrites nothing.
 */
function validModeColors(space: ModeColors): ModeColors {
  const colors: ModeColors = {};
  for (const key of Object.keys(space)) {
    if (!(MODE_COLOR_KEYS as readonly string[]).includes(key)) continue;
    const value = space[key as keyof ModeColors];
    if (value === null) colors[key as keyof ModeColors] = null;
    else if (key === 'themeId') { if (isSpaceThemeId(value)) colors.themeId = value; }
    else if (isSpaceColor(value)) colors[key as keyof ModeColors] = value.toLowerCase();
  }
  return colors;
}

/**
 * Idempotent boot migration from path-owned SSH records to stable Spaces.
 * Legacy SSH fields stay on workspace records for downgrade compatibility;
 * `spaceId` becomes the canonical ownership relationship for new code.
 */
export function reconcileStoredSpaces(
  store: SpaceStore,
  options: ReconcileSpacesOptions = {},
): StoredSpace[] {
  const now = options.now ?? new Date().toISOString();
  const createId = options.createId ?? randomUUID;
  const originalSpaces = store.get('spaces') ?? [];
  const originalWorkspaces = store.get('workspaces') ?? [];
  const spaces: StoredSpace[] = [];

  const storedLocal = originalSpaces.find((space) => space.kind === 'local');
  // "This Mac" was every platform's default; one never renamed takes the neutral one.
  const storedLocalName = storedLocal?.name?.trim();
  spaces.push({
    id: LOCAL_SPACE_ID,
    kind: 'local',
    name: storedLocalName && !LEGACY_LOCAL_SPACE_NAMES.has(storedLocalName)
      ? storedLocalName
      : LOCAL_SPACE_DEFAULT_NAME,
    icon: storedLocal?.icon,
    color: storedLocal?.color,
    surface: storedLocal?.surface,
    accentMigrationPending: storedLocal?.accentMigrationPending ?? !isSpaceColor(storedLocal?.color),
    lastActiveWorkspaceId: storedLocal?.lastActiveWorkspaceId ?? null,
    createdAt: storedLocal?.createdAt ?? now,
    updatedAt: storedLocal?.updatedAt ?? now,
    ...validModeColors(storedLocal ?? {}),
  });

  const sshByHostId = new Map<string, StoredSshSpace>();
  for (const space of originalSpaces) {
    if (space.kind !== 'ssh') continue;
    const hostId = buildRemoteHostId(space);
    if (sshByHostId.has(hostId)) continue;
    const normalized: StoredSshSpace = {
      ...space,
      name: space.name.trim() || remoteHostLabel(space),
      lastActiveWorkspaceId: space.lastActiveWorkspaceId ?? null,
    };
    sshByHostId.set(hostId, normalized);
    spaces.push(normalized);
  }

  const usedIds = new Set(spaces.map((space) => space.id));
  const nextWorkspaces = originalWorkspaces.map((workspace): StoredWorkspace => {
    if (!isRemoteWorkspace(workspace)) {
      return workspace.spaceId === LOCAL_SPACE_ID
        ? workspace
        : { ...workspace, spaceId: LOCAL_SPACE_ID };
    }

    const hostId = buildRemoteHostId(workspace);
    let space = sshByHostId.get(hostId);
    if (!space) {
      let id = createSpaceId(createId);
      while (usedIds.has(id)) id = createSpaceId(createId);
      usedIds.add(id);
      space = {
        id,
        kind: 'ssh',
        name: remoteHostLabel(workspace),
        host: workspace.host,
        user: workspace.user,
        port: workspace.port,
        identityFile: workspace.identityFile,
        configAlias: workspace.configAlias,
        lastActiveWorkspaceId: null,
        createdAt: workspace.createdAt || now,
        updatedAt: workspace.updatedAt || now,
      };
      sshByHostId.set(hostId, space);
      spaces.push(space);
    }
    return workspace.spaceId === space.id ? workspace : { ...workspace, spaceId: space.id };
  });

  const lastActiveWorkspaceId = store.get('lastActiveWorkspaceId');
  const activeWorkspace = nextWorkspaces.find((workspace) => workspace.id === lastActiveWorkspaceId);
  const storedActiveSpaceId = store.get('lastActiveSpaceId');
  const migratingLegacyRecords = originalSpaces.length === 0;
  const activeSpaceId = migratingLegacyRecords && activeWorkspace?.spaceId
    ? activeWorkspace.spaceId
    : spaces.some((space) => space.id === storedActiveSpaceId)
      ? storedActiveSpaceId
      : LOCAL_SPACE_ID;

  // A machine not yet on the current default theme puts every Space on it,
  // once; afterwards each Space keeps the theme its user picks.
  const forceDefaultTheme = store.get('spaceThemeDefaultVersion') !== SPACE_THEME_DEFAULT_VERSION;
  const finalizedSpaces = spaces.map((space): StoredSpace => {
    const migrateAccent = !forceDefaultTheme && space.kind === 'local' && space.accentMigrationPending && isSpaceColor(options.localAccent);
    const color = forceDefaultTheme ? DEFAULT_SPACE_THEME.color
      : migrateAccent ? options.localAccent!.toLowerCase()
        : isSpaceColor(space.color) ? space.color.toLowerCase() : DEFAULT_SPACE_THEME.color;
    const surface = forceDefaultTheme ? DEFAULT_SPACE_THEME.surface
      : space.surface === null ? null
        : isSpaceColor(space.surface) ? space.surface.toLowerCase()
          : space.kind === 'ssh' ? null
            : options.localSurface === null ? null
              : isSpaceColor(options.localSurface) ? options.localSurface.toLowerCase() : undefined;
    const activeWorkspaceForSpace = activeWorkspace?.spaceId === space.id
      ? activeWorkspace.id
      : null;
    // Dark mode's own sidebar color (`darkShell`) was retired: the sidebar has
    // one color in both modes, so a stored one is dropped, as are the surface
    // and theme fields this function writes back below.
    const stored = Object.fromEntries(
      Object.entries(space).filter(([key]) => !REWRITTEN_SPACE_KEYS.has(key)),
    ) as StoredSpace;
    return {
      ...stored,
      icon: isSpaceIcon(space.icon) ? space.icon : space.kind === 'local' ? 'monitor' : 'server',
      color,
      surface,
      ...(space.kind === 'local' && (migrateAccent || (forceDefaultTheme && space.accentMigrationPending))
        ? { accentMigrationPending: false } : {}),
      lastActiveWorkspaceId: activeWorkspaceForSpace
        ?? validLastWorkspaceId(space.lastActiveWorkspaceId, space.id, nextWorkspaces),
      // Saving appends them, so they stay last and a clean pass rewrites nothing.
      // The default theme clears them, so the Space wears the pairing exactly.
      ...(forceDefaultTheme ? {} : validModeColors(space)),
    };
  });

  if (nextWorkspaces.some((workspace, index) => workspace !== originalWorkspaces[index])) {
    store.set('workspaces', nextWorkspaces);
  }
  if (JSON.stringify(finalizedSpaces) !== JSON.stringify(originalSpaces)) {
    store.set('spaces', finalizedSpaces);
  }
  if (storedActiveSpaceId !== activeSpaceId) {
    store.set('lastActiveSpaceId', activeSpaceId);
  }
  if (forceDefaultTheme) store.set('spaceThemeDefaultVersion', SPACE_THEME_DEFAULT_VERSION);
  return finalizedSpaces;
}

export function recordActiveWorkspaceSpace(
  store: SpaceStore,
  workspaceId: string | null,
): string {
  const spaces = reconcileStoredSpaces(store);
  if (!workspaceId) return store.get('lastActiveSpaceId') || LOCAL_SPACE_ID;
  const workspace = store.get('workspaces').find((candidate) => candidate.id === workspaceId);
  const spaceId = workspace?.spaceId ?? LOCAL_SPACE_ID;
  store.set('lastActiveSpaceId', spaceId);
  store.set('spaces', spaces.map((space) => (
    space.id === spaceId
      ? { ...space, lastActiveWorkspaceId: workspaceId, updatedAt: new Date().toISOString() }
      : space
  )));
  return spaceId;
}
