import { useEffect, useLayoutEffect } from 'react';
import { installAppearanceStorageSync } from '@/lib/appearance-sync';
import { applyAppearancePreference } from '@/lib/theme/appearance';
import { setSpaceThemeOverride } from '@/lib/theme/store';
import { useSpaceTheme } from '@/features/spaces/use-space-theme';
import { useRendererPreferencesStore } from '@/state/preferences-store';

/**
 * Hands the active Space's theme to the theme store and keeps the glass
 * opacity and chat width on the root, outside React context, so a switch
 * repaints without rebuilding the tree.
 */
export function AppChromeThemeBridge() {
  const spaceTheme = useSpaceTheme();
  const appearance = useRendererPreferencesStore((state) => state.appearance);

  useLayoutEffect(() => {
    setSpaceThemeOverride(spaceTheme);
  }, [spaceTheme]);

  useLayoutEffect(() => {
    applyAppearancePreference(document.documentElement, appearance);
  }, [appearance]);

  // The appearance arrives from other windows through the store's own sync; the
  // theme keys need this one.
  useEffect(() => installAppearanceStorageSync(window), []);

  return null;
}
