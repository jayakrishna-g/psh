/**
 * The app-wide colour pair the preferences store held before T3 Code's theme
 * model, set aside when the store migrates past it so that
 * legacy-migration.ts can still read it. Kept free of the colour engine: the
 * store loads in every window, before anything else.
 */
export const LEGACY_APP_COLORS_STORAGE_KEY = 'cairnly:theme-legacy-app-colors';

/**
 * Records from before the main-area colour carried `accentSecondary`, the
 * second stop of the retired shell gradient. As the store read them then, a
 * genuinely different second colour is the main-area colour; an equal pair is
 * Auto. Only a record with no `surface` key at all falls back to it: `null` is
 * an explicit Auto.
 */
function legacySurface(accent: string, record: Record<string, unknown>): unknown {
  if (record.surface !== undefined) return record.surface;
  const second = record.accentSecondary;
  if (typeof second !== 'string' || !/^#[0-9a-f]{6}$/i.test(second)) return undefined;
  return second.toLowerCase() === accent.toLowerCase() ? null : second;
}

export function stashLegacyAppColors(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  const { accent, darkSurface, lightSurface } = record;
  if (typeof accent !== 'string') return;
  const surface = legacySurface(accent, record);
  try {
    if (localStorage.getItem(LEGACY_APP_COLORS_STORAGE_KEY) !== null) return;
    localStorage.setItem(LEGACY_APP_COLORS_STORAGE_KEY, JSON.stringify({ accent, surface, darkSurface, lightSurface }));
  } catch {
    // Storage is unavailable: the window opens on the default theme.
  }
}
