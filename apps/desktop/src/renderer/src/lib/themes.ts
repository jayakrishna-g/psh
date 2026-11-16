/**
 * The light/dark mode, for the menus and settings that only switch it.
 *
 * The theme itself (which palette, the light/dark mix, contrast, a Space's
 * own theme) is lib/theme/store.ts, T3 Code's model; this module keeps the
 * mode API the View menu, the chat webview and the Pet window already use,
 * and adds the crossfade a user-initiated switch gets.
 */
import {
  applyTheme,
  installThemeListeners,
  isThemeStorageKey,
  readAppearanceMode,
  setAppearanceMode,
  THEME_APPLIED_EVENT,
} from '@/lib/theme/store';
import { migrateLegacyTheme } from '@/lib/theme/legacy-migration';

export type Mode = 'light' | 'dark' | 'system';
export type ResolvedMode = 'light' | 'dark';
/** Fired after every theme apply, whatever changed. */
export const APP_COLOR_MODE_APPLIED_EVENT = THEME_APPLIED_EVENT;

export function getSavedMode(): Mode {
  return readAppearanceMode();
}

export function resolveMode(mode: Mode): ResolvedMode {
  if (mode !== 'system') return mode;
  if (typeof window === 'undefined' || !window.matchMedia) return 'dark';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/**
 * Switch the mode inside a View Transition so the whole app crossfades.
 * Falls back to an instant switch when the API is unavailable or the user
 * prefers reduced motion. Only for user-initiated changes: system and
 * other-window changes apply instantly.
 */
export function applyMode(mode: Mode): void {
  const start = (document as unknown as {
    startViewTransition?: (cb: () => void) => unknown;
  }).startViewTransition;
  const prefersReduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (prefersReduced || typeof start !== 'function') {
    setAppearanceMode(mode);
    return;
  }
  start.call(document, () => setAppearanceMode(mode));
}

/** Applies the saved theme and starts following the OS and other windows. */
export function initTheme(): void {
  migrateLegacyTheme();
  installThemeListeners();
  applyTheme();
}

/** True for any storage key the theme keeps, so other windows follow it. */
export function isModeStorageKey(key: string | null): boolean {
  return key !== null && isThemeStorageKey(key);
}

/** Apply the saved theme again, for a window whose theme changed elsewhere. */
export function reapplySavedMode(): void {
  applyTheme();
}
