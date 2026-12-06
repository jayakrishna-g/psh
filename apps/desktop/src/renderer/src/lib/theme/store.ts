import { useSyncExternalStore } from 'react';
import type { ThemeAppearance, ThemeColors, ThemeDefinition } from './palettes';
import {
  canonicalThemePreference,
  CUSTOM_THEMES_STORAGE_KEY,
  getStandardThemeColors,
  getThemeColorsForMode,
  getThemeDefinition,
  invalidateCustomThemes,
  isKnownThemePreference,
  parseThemeHalves,
  resolveDesktopTheme,
  resolveThemeAppearance,
  resolveThemeHalf,
  subscribeToCustomThemes,
  opaqueThemeColorHex,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  THEME_STORAGE_KEY,
  type ThemeHalves,
  type ThemePreference,
  type ThemePreferenceMode,
} from './palette';
import {
  appearanceContrastVariables,
  clampAppearanceContrast,
  DEFAULT_APPEARANCE_CONTRAST,
  themeRoleVariables,
} from './project';

/**
 * Which theme the window wears, as T3 Code's useTheme.ts decides it: a theme
 * preference (`light`/`dark`/`system` for the unthemed T3 Code palette, or a
 * theme id), an appearance mode, and an optional light/dark mix. Cairnly adds two
 * things: a Space may set its own theme, and the contrast slider is applied
 * while projecting tokens rather than in CSS (see project.ts).
 *
 * Everything lives in its own localStorage key so the boot script in
 * index.html can read it before the bundle loads, and `storage` events carry
 * a change to every other window.
 */

export const APPEARANCE_CONTRAST_STORAGE_KEY = 'cairnly:appearance-contrast';
/** The last applied tokens, which the boot script paints before anything loads. */
export const THEME_BOOT_CACHE_STORAGE_KEY = 'cairnly:theme-boot:v1';
export const THEME_APPLIED_EVENT = 'cairnly:color-mode-applied';
export const THEME_PREVIEW_ID = '__preview';

const MEDIA_QUERY = '(prefers-color-scheme: dark)';

/** A Space's own theme: an installed theme's id, or colors made for it. */
export type SpaceThemeOverride = string | ThemeDefinition | null;

export type ThemeSnapshot = Readonly<{
  theme: ThemePreference;
  appearanceMode: ThemePreferenceMode;
  themeHalves: ThemeHalves | null;
  contrast: number;
  resolvedTheme: ThemeAppearance;
  /** The theme on screen: null for the unthemed palette. */
  activeThemeId: string | null;
  /** The theme the Space sets, when it sets one. */
  spaceTheme: SpaceThemeOverride;
}>;

export type ResolvedTheme = Readonly<{
  appearance: ThemeAppearance;
  themeId: string | null;
  colors: ThemeColors;
}>;

export type ThemeBootCache = Readonly<{
  key: string;
  dark: boolean;
  themeId: string | null;
  background: string;
  tokens: Readonly<Record<string, string>>;
}>;

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function storage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function read(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): boolean {
  try {
    const target = storage();
    if (!target) return false;
    if (value === null) target.removeItem(key);
    else target.setItem(key, value);
    return true;
  } catch (error) {
    console.error(`[theme] failed to write ${key}`, error);
    return false;
  }
}

function isMode(value: string | null): value is ThemePreferenceMode {
  return value === 'light' || value === 'dark' || value === 'system';
}

export function readThemePreference(): ThemePreference {
  const raw = read(THEME_STORAGE_KEY);
  return raw !== null && isKnownThemePreference(raw) ? canonicalThemePreference(raw) : 'system';
}

export function readAppearanceMode(): ThemePreferenceMode {
  const raw = read(THEME_APPEARANCE_MODE_STORAGE_KEY);
  return isMode(raw) ? raw : 'system';
}

export function readThemeHalves(): ThemeHalves | null {
  return parseThemeHalves(read(THEME_HALVES_STORAGE_KEY));
}

export function readAppearanceContrast(): number {
  const raw = read(APPEARANCE_CONTRAST_STORAGE_KEY);
  if (raw === null) {
    // No choice yet: an OS that asks for more contrast starts above 100.
    const more = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-contrast: more)').matches;
    return more ? 130 : DEFAULT_APPEARANCE_CONTRAST;
  }
  return clampAppearanceContrast(raw);
}

function systemDark(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia(MEDIA_QUERY).matches;
}

let spaceTheme: SpaceThemeOverride = null;

function spaceDefinition(): ThemeDefinition | null {
  if (spaceTheme === null) return null;
  return typeof spaceTheme === 'string' ? getThemeDefinition(spaceTheme) : spaceTheme;
}

/**
 * The theme on screen. A Space's theme replaces the app's choice (and its
 * mix); the light/dark mode stays the app's. Unknown ids fall back to the
 * unthemed palette, as T3's isKnownThemePreference does.
 */
export function resolveTheme(input: {
  theme: ThemePreference;
  appearanceMode: ThemePreferenceMode;
  halves: ThemeHalves | null;
  systemDark: boolean;
  space: ThemeDefinition | null;
}): ResolvedTheme {
  const wanted: ThemeAppearance = input.appearanceMode === 'system'
    ? input.systemDark ? 'dark' : 'light'
    : input.appearanceMode;
  if (input.space) {
    const appearance = getThemeColorsForMode(input.space, wanted) ? wanted : input.space.appearance;
    return {
      appearance,
      themeId: input.space.id,
      colors: getThemeColorsForMode(input.space, appearance) ?? input.space.colors,
    };
  }
  const appearance = resolveThemeAppearance(
    input.theme,
    input.systemDark,
    undefined,
    input.appearanceMode,
  );
  const definition = getThemeDefinition(resolveThemeHalf(input.theme, input.halves, appearance));
  const colors = definition ? getThemeColorsForMode(definition, appearance) : null;
  // No theme, or one without the mode on screen: T3 Code's palette for it.
  if (!definition || !colors) {
    return { appearance, themeId: null, colors: getStandardThemeColors(appearance) };
  }
  return { appearance, themeId: definition.id, colors };
}

function currentResolution(): ResolvedTheme {
  return resolveTheme({
    theme: readThemePreference(),
    appearanceMode: readAppearanceMode(),
    halves: readThemeHalves(),
    systemDark: systemDark(),
    space: spaceDefinition(),
  });
}

/* ------------------------------------------------------------------ */
/*  Applying                                                          */
/* ------------------------------------------------------------------ */

type ThemeRoot = {
  classList: Pick<DOMTokenList, 'toggle' | 'add' | 'remove'>;
  dataset: DOMStringMap;
  style: Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty'>;
};

const ROLE_VARIABLES = Object.keys(themeRoleVariables(getStandardThemeColors('light')));

/**
 * Writes a resolved theme onto a root element, as T3's applyThemePalette
 * does: a selected theme's roles under `data-theme-id`, or none at all, so
 * theme.css's T3 Code defaults apply. Returns what it set, for the boot
 * cache. Exported for tests.
 */
export function writeThemeTokens(
  root: ThemeRoot,
  resolved: ResolvedTheme,
  contrast: number,
): Record<string, string> {
  const tokens: Record<string, string> = {
    ...(resolved.themeId === null ? {} : themeRoleVariables(resolved.colors)),
    ...appearanceContrastVariables(contrast),
  };
  if (resolved.themeId === null) {
    for (const name of ROLE_VARIABLES) root.style.removeProperty(name);
    delete root.dataset.themeId;
  } else {
    root.dataset.themeId = resolved.themeId;
  }
  for (const [name, value] of Object.entries(tokens)) root.style.setProperty(name, value);
  root.classList.toggle('dark', resolved.appearance === 'dark');
  return tokens;
}

let appliedKey: string | null = null;
let appliedBackground = '';
let appliedCache: ThemeBootCache | null = null;
let previewing = false;
const appliedListeners = new Set<(resolved: ResolvedTheme) => void>();
let lastResolved: ResolvedTheme | null = null;

/**
 * Applies the stored selection. Identical palettes are skipped, so the
 * storage echo of this window's own write and a Space switch between two
 * Spaces on the same theme repaint nothing.
 */
export function applyTheme({ suppressTransitions = true, force = false } = {}): void {
  if (typeof document === 'undefined' || previewing) return;
  const resolved = currentResolution();
  const contrast = readAppearanceContrast();
  const key = JSON.stringify([resolved.appearance, resolved.themeId, contrast, resolved.colors]);
  if (!force && key === appliedKey) {
    // Same palette, but the mode may have moved between System and a forced
    // one (Dark -> System while the OS is dark): the native source and the
    // boot cache's key still have to follow, or Electron stays pinned and
    // the OS switching modes never reaches the window.
    syncNativeTheme(resolved, appliedBackground);
    if (appliedCache && appliedCache.key !== bootKey()) {
      appliedCache = { ...appliedCache, key: bootKey() };
      write(THEME_BOOT_CACHE_STORAGE_KEY, JSON.stringify(appliedCache));
    }
    return;
  }
  appliedKey = key;
  lastResolved = resolved;

  const root = document.documentElement;
  if (suppressTransitions) root.classList.add('no-transitions');
  const tokens = writeThemeTokens(root, resolved, contrast);
  // Opaque: the window's native background takes no alpha, and the IPC
  // rejects a translucent one along with the native theme source.
  const backdrop = resolved.appearance === 'dark' ? '#0a0a0a' : '#fafafa';
  const background = opaqueThemeColorHex(resolved.colors.sidebar, backdrop) ?? backdrop;
  // The Pet's window is see-through and its panels paint the theme; an
  // inline root colour would outrank the transparent rule in globals.css.
  if (isTransparentWindow()) root.style.removeProperty('background-color');
  else root.style.setProperty('background-color', background);
  const cache: ThemeBootCache = { key: bootKey(), dark: resolved.appearance === 'dark', themeId: resolved.themeId, background, tokens };
  write(THEME_BOOT_CACHE_STORAGE_KEY, JSON.stringify(cache));
  appliedBackground = background;
  appliedCache = cache;
  syncNativeTheme(resolved, background);
  if (suppressTransitions) {
    void (root as HTMLElement).offsetHeight;
    requestAnimationFrame(() => root.classList.remove('no-transitions'));
  }
  window.dispatchEvent(new Event(THEME_APPLIED_EVENT));
  for (const listener of appliedListeners) listener(resolved);
  emitChange();
}

/**
 * What the boot script compares before trusting its cache: the stored
 * selection, and the OS appearance while the mode follows it. The Space is not part of it: it is only
 * known once the app has loaded, and a window usually reopens on the Space it
 * closed on, so the cache paints what was last on screen. Kept in step with
 * the same expression in index.html.
 */
export function bootKey(): string {
  return [
    read(THEME_STORAGE_KEY) ?? '',
    read(THEME_APPEARANCE_MODE_STORAGE_KEY) ?? '',
    read(THEME_HALVES_STORAGE_KEY) ?? '',
    read(APPEARANCE_CONTRAST_STORAGE_KEY) ?? '',
    readAppearanceMode() === 'system' ? (systemDark() ? 'd' : 'l') : '',
  ].join('|');
}

let lastNative = '';

/**
 * The native theme while a Space wears its own: following the OS when the
 * mode does and the theme has both modes, as the app's own theme does. A
 * forced light or dark would also pin prefers-color-scheme, so the OS
 * switching modes would never reach the window again.
 */
export function spaceNativeSource(space: ThemeDefinition, resolved: Pick<ResolvedTheme, 'appearance'>): 'light' | 'dark' | 'system' {
  const followsSystem = readAppearanceMode() === 'system';
  const bothModes = getThemeColorsForMode(space, 'light') !== null && getThemeColorsForMode(space, 'dark') !== null;
  return followsSystem && bothModes ? 'system' : resolved.appearance;
}

/** The Pet window, which main keeps natively transparent too. */
function isTransparentWindow(): boolean {
  return (window as unknown as { electronAPI?: { windowKind?: string } }).electronAPI?.windowKind === 'pet';
}

function syncNativeTheme(resolved: ResolvedTheme, background: string): void {
  const api = (window as unknown as { electronAPI?: { setWindowTheme?: (state: unknown) => void } }).electronAPI;
  if (typeof api?.setWindowTheme !== 'function') return;
  const space = spaceDefinition();
  const source = space ? spaceNativeSource(space, resolved) : resolveDesktopTheme(readThemePreference(), undefined, readAppearanceMode());
  const state = { source, background };
  const signature = JSON.stringify(state);
  if (signature === lastNative) return;
  lastNative = signature;
  try {
    api.setWindowTheme(state);
  } catch (error) {
    console.error('[theme] failed to sync the window theme', error);
    lastNative = '';
  }
}

/** The theme on screen, for code that paints outside CSS (charts, embedded HTML). */
export function getActiveTheme(): ResolvedTheme {
  return lastResolved ?? currentResolution();
}

/** Called after every apply; returns an unsubscribe. */
export function subscribeToAppliedTheme(listener: (resolved: ResolvedTheme) => void): () => void {
  appliedListeners.add(listener);
  return () => appliedListeners.delete(listener);
}

/* ------------------------------------------------------------------ */
/*  Choosing                                                          */
/* ------------------------------------------------------------------ */

/** Choosing a whole theme replaces the mix, as T3's setTheme does. */
export function setTheme(next: ThemePreference): boolean {
  const previousHalves = read(THEME_HALVES_STORAGE_KEY);
  write(THEME_HALVES_STORAGE_KEY, null);
  if (!write(THEME_STORAGE_KEY, next)) {
    if (previousHalves !== null) write(THEME_HALVES_STORAGE_KEY, previousHalves);
    return false;
  }
  applyTheme();
  emitChange();
  return true;
}

export function setAppearanceMode(next: ThemePreferenceMode): boolean {
  if (!write(THEME_APPEARANCE_MODE_STORAGE_KEY, next)) return false;
  applyTheme();
  emitChange();
  return true;
}

export function setThemeHalf(appearance: ThemeAppearance, themeId: string | null): boolean {
  let current: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(read(THEME_HALVES_STORAGE_KEY) ?? 'null');
    if (parsed && typeof parsed === 'object') current = parsed as Record<string, unknown>;
  } catch {
    current = {};
  }
  const next: { light?: string; dark?: string } = {};
  for (const mode of ['light', 'dark'] as const) {
    if (typeof current[mode] === 'string') next[mode] = current[mode] as string;
  }
  if (themeId === null) delete next[appearance];
  else next[appearance] = themeId;
  const empty = next.light === undefined && next.dark === undefined;
  if (!write(THEME_HALVES_STORAGE_KEY, empty ? null : JSON.stringify(next))) return false;
  applyTheme();
  emitChange();
  return true;
}

export function clearThemeHalves(): boolean {
  if (!write(THEME_HALVES_STORAGE_KEY, null)) return false;
  applyTheme();
  emitChange();
  return true;
}

export function setAppearanceContrast(value: number): boolean {
  if (!write(APPEARANCE_CONTRAST_STORAGE_KEY, String(clampAppearanceContrast(value)))) return false;
  applyTheme({ suppressTransitions: false });
  emitChange();
  return true;
}

/** The active Space's theme; null follows the app's. */
export function setSpaceThemeOverride(next: SpaceThemeOverride): void {
  const same = typeof next === 'object' && next !== null && typeof spaceTheme === 'object' && spaceTheme !== null
    ? JSON.stringify(next) === JSON.stringify(spaceTheme)
    : next === spaceTheme;
  if (same) return;
  spaceTheme = next;
  applyTheme();
  emitChange();
}

/**
 * Paints a theme being edited without saving it. `endThemePreview` puts the
 * stored selection back.
 */
export function previewThemeColors(colors: ThemeColors, appearance: ThemeAppearance): void {
  if (typeof document === 'undefined') return;
  previewing = true;
  appliedKey = null;
  writeThemeTokens(document.documentElement, { appearance, themeId: THEME_PREVIEW_ID, colors }, readAppearanceContrast());
  window.dispatchEvent(new Event(THEME_APPLIED_EVENT));
  emitChange();
}

export function endThemePreview(): void {
  previewing = false;
  applyTheme({ force: true });
}

/* ------------------------------------------------------------------ */
/*  Subscription                                                      */
/* ------------------------------------------------------------------ */

const THEME_KEYS = new Set([
  THEME_STORAGE_KEY,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
  APPEARANCE_CONTRAST_STORAGE_KEY,
]);

/** Whether a `storage` event's key is one of the theme's. */
export function isThemeStorageKey(key: string | null): boolean {
  return key === null || key === CUSTOM_THEMES_STORAGE_KEY || THEME_KEYS.has(key);
}

const listeners = new Set<() => void>();
let snapshot: ThemeSnapshot | null = null;

function emitChange(): void {
  snapshot = null;
  for (const listener of listeners) listener();
}

function getSnapshot(): ThemeSnapshot {
  if (snapshot) return snapshot;
  const resolved = lastResolved ?? currentResolution();
  snapshot = {
    theme: readThemePreference(),
    appearanceMode: readAppearanceMode(),
    themeHalves: readThemeHalves(),
    contrast: readAppearanceContrast(),
    resolvedTheme: previewing ? (document.documentElement.classList.contains('dark') ? 'dark' : 'light') : resolved.appearance,
    activeThemeId: resolved.themeId,
    spaceTheme,
  };
  return snapshot;
}

let installed = false;

/**
 * Starts following the OS appearance, other windows' choices and edits to
 * the custom library. Safe to call more than once.
 */
export function installThemeListeners(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.matchMedia?.(MEDIA_QUERY).addEventListener('change', () => applyTheme());
  window.addEventListener('storage', (event) => {
    if (event.key === THEME_BOOT_CACHE_STORAGE_KEY || !isThemeStorageKey(event.key)) return;
    if (event.key === CUSTOM_THEMES_STORAGE_KEY || event.key === null) invalidateCustomThemes();
    applyTheme();
    emitChange();
  });
  // An edit to the library in this window repaints a theme edited in place.
  subscribeToCustomThemes(() => {
    applyTheme();
    emitChange();
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTheme() {
  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return {
    ...current,
    setTheme,
    setAppearanceMode,
    setThemeHalf,
    clearThemeHalves,
    setAppearanceContrast,
  } as const;
}
