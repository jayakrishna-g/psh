import 'culori/css';
import { converter, differenceEuclidean, formatHex, parse } from 'culori/fn';
import { BUILT_IN_THEMES, type ThemeDefinition } from './palettes';
import {
  createVividThemeColors,
  getCustomThemes,
  installCustomTheme,
  THEME_STORAGE_KEY,
} from './palette';
import { LEGACY_APP_COLORS_STORAGE_KEY } from './legacy-stash';

/**
 * Before T3 Code's model, a window's colours were a pair: a shell (sidebar)
 * colour and a main-area colour, each Space carrying its own, with T3's
 * themes approximated as pairs whose colours matched exactly. This reads
 * those pairs once:
 *
 * - T3 Code's pairing (every Space's default) → the unthemed T3 Code palette;
 * - a pairing of T3 Chat, Grove, Ocean, Ember or Iris → that theme;
 * - one of the retired curated pairings (Graphite, Nord, …) → the default;
 * - colours the user picked, or a preset pair with a main-area colour picked
 *   for one mode → a theme generated from them by T3's own two-colour
 *   generator, so the look survives in the new model.
 */

export const LEGACY_MIGRATION_STORAGE_KEY = 'cairnly:theme-migrated:v1';
const PREFERENCES_STORAGE_KEY = 'cairnly:renderer:preferences:v1';
const RETIRED_STORAGE_KEYS = ['cairnly-desktop-theme', 'cairnly-desktop-theme-default-version'];
export const MIGRATED_APP_THEME_ID = 'my-theme';

export type LegacyColors = Readonly<{
  accent: string;
  surface?: string | null;
  darkSurface?: string | null;
  lightSurface?: string | null;
}>;

/** T3 Code's pairing, and the dark main area choosing it stored. */
const DEFAULT_PAIR = { accent: '#1b4ed8', surface: '#fcfcfc', darkSurface: '#0a0a0a' } as const;

/** Graphite's choice stored a near-black dark main area; the other retired pairings stored none. */
const GRAPHITE_DARK_SURFACE = '#0a0a0a';

/** The curated pairings this port retires, as their shell and main-area colours. */
const RETIRED_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['#4b5058', '#eceef1'], ['#8a8378', '#efece6'], ['#5e81ac', '#d8dee9'],
  ['#2e3a52', '#f2ead9'], ['#268bd2', '#fdf6e3'], ['#8839ef', '#ccd0da'],
  ['#907aa9', '#f2e9e1'], ['#d27a95', '#f8eaee'], ['#bf6a4e', '#f6e6da'],
  ['#d79921', '#fbf1c7'], ['#a7c080', '#f4f0d9'], ['#3e6b4f', '#e6f0e8'],
  ['#7aa89f', '#dcd7ba'], ['#3f8f92', '#e2f0ef'],
];

const distance = differenceEuclidean('oklab');
const toOklch = converter('oklch');

/** Pairings were stored as rounded hex; T3's colours are OKLCH, so allow rounding. */
function same(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  const a = parse(left);
  const b = parse(right);
  return Boolean(a && b) && distance(a!, b!) < 0.01;
}

/**
 * Whether the colours are this pairing as choosing it stored them: its shell
 * and main area, no light main area of their own, and either no dark main
 * area or the one the pairing set. A colour the user picked for one mode on
 * the old Appearance page is anything else, and is kept rather than lost to
 * the preset.
 */
function isPair(colors: LegacyColors, accent: string, surface: string, pairDarkSurface: string | null): boolean {
  if (!same(colors.accent, accent) || !same(colors.surface ?? null, surface)) return false;
  if (colors.lightSurface && !same(colors.lightSurface, surface)) return false;
  return !colors.darkSurface || (pairDarkSurface !== null && same(colors.darkSurface, pairDarkSurface));
}

/** Where a legacy pair lands: the default (null), a built-in's id, or colours to generate from. */
export function classifyLegacyColors(
  colors: LegacyColors | null | undefined,
): { kind: 'default' } | { kind: 'built-in'; id: string } | { kind: 'custom'; colors: LegacyColors } {
  if (!colors || typeof colors.accent !== 'string') return { kind: 'default' };
  if (isPair(colors, DEFAULT_PAIR.accent, DEFAULT_PAIR.surface, DEFAULT_PAIR.darkSurface)) return { kind: 'default' };
  for (const theme of BUILT_IN_THEMES) {
    const dark = theme.variants?.dark?.canvas ?? null;
    if (isPair(colors, theme.colors.accent, theme.colors.canvas, dark)) return { kind: 'built-in', id: theme.id };
  }
  const retired = RETIRED_PAIRS.some(([accent, surface]) => (
    isPair(colors, accent, surface, accent === '#4b5058' ? GRAPHITE_DARK_SURFACE : null)
  ));
  if (retired) return { kind: 'default' };
  return { kind: 'custom', colors };
}

/**
 * Light mode's main area when none was picked for it. Picking only dark
 * mode's on the old Appearance page stored it as both `surface` and
 * `darkSurface`, and light mode then showed its Auto colour: a near-white in
 * the picked hue (#16212f gave #f5f9ff), not the dark colour itself.
 */
function lightFromSurface(colors: LegacyColors): string | null {
  const surface = colors.surface ?? null;
  if (!surface) return null;
  if (!colors.darkSurface || !same(surface, colors.darkSurface)) return surface;
  const picked = toOklch(parse(surface));
  if (!picked) return null;
  return formatHex({ mode: 'oklch', l: 0.98, c: Math.min((picked.c ?? 0) * 0.3, 0.012), h: picked.h }) ?? null;
}

/**
 * A theme made from picked colours: light from the main-area colour (or a
 * near-white tinted by the accent), dark from dark mode's own main-area
 * colour (or a near-black), the accent in both.
 */
export function themeFromLegacyColors(id: string, label: string, colors: LegacyColors): ThemeDefinition {
  const light = colors.lightSurface ?? lightFromSurface(colors) ?? '#fafafa';
  const dark = colors.darkSurface ?? '#141414';
  return {
    id,
    label,
    appearance: 'light',
    colors: createVividThemeColors('light', light, colors.accent),
    variants: { dark: createVividThemeColors('dark', dark, colors.accent) },
  };
}

/** A Space's legacy colours as its theme: an id, generated colours, or null to follow the app. */
export function legacySpaceTheme(
  space: Readonly<{ id: string; name: string } & LegacyColors>,
): string | ThemeDefinition | null {
  const kind = classifyLegacyColors(space);
  if (kind.kind === 'default') return null;
  if (kind.kind === 'built-in') return kind.id;
  const slug = space.id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'space';
  return themeFromLegacyColors(`space-${slug}`, space.name.trim().slice(0, 48) || 'Space', kind.colors);
}

function readLegacyAppColors(storage: Pick<Storage, 'getItem'>): LegacyColors | null {
  const parse = (raw: string | null): unknown => {
    try {
      return JSON.parse(raw ?? 'null');
    } catch {
      return null;
    }
  };
  // The store stashes them as it migrates; a store that has not migrated yet
  // still holds them itself.
  const stashed = parse(storage.getItem(LEGACY_APP_COLORS_STORAGE_KEY)) as Partial<LegacyColors> | null;
  const stored = (parse(storage.getItem(PREFERENCES_STORAGE_KEY)) as { state?: { appChromeTheme?: Partial<LegacyColors> } } | null)
    ?.state?.appChromeTheme;
  const colors = stashed ?? stored;
  return colors && typeof colors.accent === 'string' ? (colors as LegacyColors) : null;
}

/**
 * Runs once per profile, before the first apply. A theme already chosen in
 * the new model is never overwritten. The previous colours are only let go
 * once their theme is saved: if a write fails (storage full, say), nothing is
 * marked done, and the next launch tries again with the colours intact.
 */
export function migrateLegacyTheme(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null = typeof localStorage === 'undefined' ? null : localStorage,
): void {
  if (!storage) return;
  try {
    if (storage.getItem(LEGACY_MIGRATION_STORAGE_KEY) !== null) return;
    if (storage.getItem(THEME_STORAGE_KEY) === null) {
      const kind = classifyLegacyColors(readLegacyAppColors(storage));
      if (kind.kind === 'built-in') {
        storage.setItem(THEME_STORAGE_KEY, kind.id);
      } else if (kind.kind === 'custom') {
        // A retry after a half-finished run finds the theme already installed.
        if (!getCustomThemes().some((theme) => theme.id === MIGRATED_APP_THEME_ID)) {
          installCustomTheme(themeFromLegacyColors(MIGRATED_APP_THEME_ID, 'My theme', kind.colors));
        }
        storage.setItem(THEME_STORAGE_KEY, MIGRATED_APP_THEME_ID);
      }
    }
    storage.setItem(LEGACY_MIGRATION_STORAGE_KEY, '1');
    for (const key of RETIRED_STORAGE_KEYS) storage.removeItem(key);
    storage.removeItem(LEGACY_APP_COLORS_STORAGE_KEY);
  } catch (error) {
    console.warn('[theme] could not migrate the previous theme', error);
  }
}
