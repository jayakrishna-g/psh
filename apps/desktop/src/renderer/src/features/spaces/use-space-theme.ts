import { useMemo } from 'react';
import { legacySpaceTheme } from '@/lib/theme/legacy-migration';
import type { SpaceThemeOverride } from '@/lib/theme/store';
import { useActiveSpace } from '@/providers/space-provider';

/**
 * The active Space's theme: the one it picked, or none (null) to wear the
 * app's. A Space saved before themes existed has no pick; its colours then
 * decide, as T3 Code's model reads them (lib/theme/legacy-migration.ts).
 */
export function useSpaceTheme(): SpaceThemeOverride {
  const { activeSpace, isReady } = useActiveSpace();
  const { id, name, themeId, color, surface, darkSurface, lightSurface } = activeSpace;
  return useMemo(() => {
    if (!isReady) return null;
    if (themeId !== undefined) return themeId;
    return legacySpaceTheme({ id, name, accent: color, surface, darkSurface, lightSurface });
  }, [isReady, id, name, themeId, color, surface, darkSurface, lightSurface]);
}
