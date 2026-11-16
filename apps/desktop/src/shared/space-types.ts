export const LOCAL_SPACE_ID = 'space_local' as const;

/**
 * The local Space's name until the user renames it. Neutral, because the app
 * runs on Windows and Linux as well as macOS; the renderer shows it in the UI
 * language.
 */
export const LOCAL_SPACE_DEFAULT_NAME = 'This computer';

/** Earlier defaults, which a local Space that was never renamed still carries. */
export const LEGACY_LOCAL_SPACE_NAMES: ReadonlySet<string> = new Set(['This Mac']);

export type SpaceKind = 'local' | 'ssh';

/** The verified account and connection that authorized a Runtime mutation. */
export type SpaceRuntimeOwner = { accountId: string; runtimeUrl: string; generation: number };

export const SPACE_ICONS = ['monitor', 'server', 'terminal', 'code', 'globe', 'rocket', 'flask', 'briefcase'] as const;
export type SpaceIcon = typeof SPACE_ICONS[number];
export const SPACE_COLORS = ['#66c2e9', '#a78bfa', '#45c995', '#ed8051', '#d77a9f', '#e7bc4d', '#7b98ed', '#e35f69'] as const;
export type SpacePreferences = {
  name: string;
  icon: SpaceIcon;
  color: string;
  surface?: string | null;
  /** Dark mode's own main-area color; null means Auto, derived from the light colors. */
  darkSurface?: string | null;
  /** Light mode's own main-area color; null means Auto, tinted from `surface`. */
  lightSurface?: string | null;
  /**
   * The theme this Space wears (an id from Settings → Appearance); null wears
   * the app's theme. Absent on a Space saved before themes existed, whose
   * colors above then decide (lib/theme/legacy-migration.ts).
   */
  themeId?: string | null;
};
export type SpaceAppearanceMigration = { accountId: string; localAccent: string; localSurface?: string | null };
export type SpaceIdentity = Pick<SpacePreferences, 'name' | 'icon'>;
export type NewSpaceDraft = SpaceIdentity & { connectionType: 'ssh' };

/** A machine connection, independent of any project folder. */
export type CreateSshSpaceRequest = {
  host: string;
  user: string;
  port: number;
  identityFile?: string;
  configAlias?: string;
  preferences: SpaceIdentity;
};

export function isSpaceIcon(value: unknown): value is SpaceIcon {
  return typeof value === 'string' && (SPACE_ICONS as readonly string[]).includes(value);
}

export function isSpaceColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

/** A theme id as T3 Code's theme files take them. */
export function isSpaceThemeId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,47})$/.test(value);
}

/**
 * The default theme every Space starts on: the T3 Code pairing (its blue
 * shell over a near-white main area; its dark colors come with the pairing).
 */
export const DEFAULT_SPACE_THEME = { color: '#1b4ed8', surface: '#fcfcfc' } as const;

/**
 * Bumped to put every Space on DEFAULT_SPACE_THEME once more: a machine whose
 * store records an older version switches all its Spaces at the next start,
 * then keeps whatever the user picks after that.
 */
export const SPACE_THEME_DEFAULT_VERSION = 1;

export function parseSpaceIdentity(value: unknown): SpaceIdentity {
  if (!value || typeof value !== 'object') throw new Error('Space preferences are required.');
  const input = value as Partial<SpacePreferences>;
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 64) throw new Error('Space name must contain 1–64 characters.');
  if (!isSpaceIcon(input.icon)) throw new Error('Choose a valid Space icon.');
  return { name, icon: input.icon };
}

/** An optional color preference: absent stays absent, null means Auto. */
function parseOptionalSpaceColor(value: unknown, message: string): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (!isSpaceColor(value)) throw new Error(message);
  return value.toLowerCase();
}

export function parseSpacePreferences(value: unknown): SpacePreferences {
  const identity = parseSpaceIdentity(value);
  const input = value as Partial<SpacePreferences>;
  if (!isSpaceColor(input.color)) throw new Error('Choose a valid Space color.');
  const surface = parseOptionalSpaceColor(input.surface, 'Choose a valid main-area color.');
  const darkSurface = parseOptionalSpaceColor(input.darkSurface, 'Choose a valid dark main-area color.');
  const lightSurface = parseOptionalSpaceColor(input.lightSurface, 'Choose a valid light main-area color.');
  if (input.themeId !== undefined && input.themeId !== null && !isSpaceThemeId(input.themeId)) {
    throw new Error('Choose a valid theme.');
  }
  const themeId = input.themeId;
  return { ...identity, color: input.color.toLowerCase(),
    ...(themeId !== undefined ? { themeId } : {}),
    ...(surface !== undefined ? { surface } : {}),
    ...(darkSurface !== undefined ? { darkSurface } : {}),
    ...(lightSurface !== undefined ? { lightSurface } : {}) };
}

export type SpaceConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'unreachable'
  | 'runtime_failed';

export type SpaceFailure = {
  kind: string;
  code: string;
  phase: string;
  message: string;
  retryable: boolean;
  interactiveAuthRequired?: boolean;
  requestId?: string;
  canForceStop?: boolean;
  forceStopId?: string;
};

/** Confirmation applies only to this account's observed failed connection. */
export type ForceRestartSpaceRequest = { spaceId: string; accountId: string; generation: number; forceStopId: string };
/** Non-destructive connection/saved-registration changes use an observed owner. */
export type SpaceLifecycleRequest = { spaceId: string; accountId: string; generation: number };

/** Renderer-safe, live read model for one execution Space. */
export type SpaceSummary = {
  id: string;
  name: string;
  icon: SpaceIcon;
  color: string;
  /** Absent only during the legacy local-appearance handoff; null means Auto. */
  surface?: string | null;
  /** Dark mode's own main-area color: absent until first set (a curated pairing's apply), null means Auto. */
  darkSurface?: string | null;
  /** Light mode's own main-area color: absent or null tints it from `surface`. */
  lightSurface?: string | null;
  /** The theme the Space wears; null wears the app's; absent before themes existed. */
  themeId?: string | null;
  kind: SpaceKind;
  isActive: boolean;
  status: SpaceConnectionStatus;
  connected: boolean;
  runtimeUrl: string | null;
  runtimeTransportToken: string | null;
  generation: number;
  hostId: string | null;
  workspaceIds: string[];
  lastActiveWorkspaceId: string | null;
  error: string | null;
  failure: SpaceFailure | null;
  connection: {
    host: string;
    user: string;
    port: number;
    identityFile?: string;
    configAlias?: string;
  } | null;
};

export type SpacesSnapshot = {
  activeSpaceId: string;
  spaces: SpaceSummary[];
};

/** Never carry focused-project history across execution environments. */
export function resolveSpaceWorkspaceId(
  space: Pick<SpaceSummary, 'workspaceIds' | 'lastActiveWorkspaceId'>,
  ...preferred: Array<string | null | undefined>
): string | null {
  return [...preferred, space.lastActiveWorkspaceId, space.workspaceIds[0]]
    .find((id): id is string => typeof id === 'string' && space.workspaceIds.includes(id)) ?? null;
}

export type SpaceActivationResult = {
  /** False when a newer selection superseded this connection attempt. */
  activated: boolean;
  snapshot: SpacesSnapshot;
  endpoint: {
    hostId: string;
    runtimeUrl: string;
    runtimeTransportToken: string;
    generation: number;
    workspaceIds: string[];
  } | null;
};
